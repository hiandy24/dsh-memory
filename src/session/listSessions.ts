import type { Context } from '@deepseek-ai/cordis';
import type { SessionRecord } from '@deepseek-ai/dsh-session-query';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { untilAborted } from './abort.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_TITLE_CHARS = 120;
const ALLOWED_ARGUMENTS = new Set(['cwd', 'include_subagents', 'include_titles', 'limit', 'offset']);

export function isTopLevel(record: SessionRecord): boolean {
  return record.header.origin !== 'subagent' && (record.header.delegationDepth ?? 0) === 0;
}

function clip(text: string, max: number): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= max) return normalized;
  let kept = '';
  let previous = '';
  let count = 0;
  for (const character of normalized) {
    count++;
    if (count > max) return previous + '…';
    previous = kept;
    kept += character;
  }
  return normalized;
}

export async function resolveTitles(
  ctx: Context,
  records: readonly SessionRecord[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (records.length === 0) return titles;
  const observations = await ctx.sessionQuery.readTitleSnapshots(records.map((record) => record.header.id), signal);
  for (const observation of observations) {
    if (observation.status !== 'fulfilled') continue;
    const title = observation.value.title?.title;
    if (title === undefined || title.length === 0) continue;
    titles.set(String(observation.sessionId), clip(title, MAX_TITLE_CHARS));
  }
  return titles;
}

interface SessionListArgs {
  cwd?: string;
  includeSubagents: boolean;
  includeTitles: boolean;
  limit: number;
  offset: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(raw: unknown): SessionListArgs {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid arguments: expected an object.');
  }
  const unknown = Object.keys(raw).filter((key) => !ALLOWED_ARGUMENTS.has(key)).sort();
  if (unknown.length > 0) {
    throw new Error(`session_list: unknown argument(s): ${unknown.join(', ')}`);
  }
  let cwd: string | undefined;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || raw.cwd.trim() === '') {
      throw new Error('cwd must be a non-empty string when provided.');
    }
    cwd = raw.cwd.trim();
  }
  let includeSubagents = false;
  if (raw.include_subagents !== undefined) {
    if (typeof raw.include_subagents !== 'boolean') {
      throw new Error('include_subagents must be a boolean.');
    }
    includeSubagents = raw.include_subagents;
  }
  let includeTitles = true;
  if (raw.include_titles !== undefined) {
    if (typeof raw.include_titles !== 'boolean') {
      throw new Error('include_titles must be a boolean.');
    }
    includeTitles = raw.include_titles;
  }
  let limit = DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > MAX_LIMIT) {
      throw new Error('limit must be an integer from 1 to 100.');
    }
    limit = raw.limit;
  }
  let offset = 0;
  if (raw.offset !== undefined) {
    if (typeof raw.offset !== 'number' || !Number.isSafeInteger(raw.offset) || raw.offset < 0) {
      throw new Error('offset must be a non-negative safe integer.');
    }
    offset = raw.offset;
  }
  return { cwd, includeSubagents, includeTitles, limit, offset };
}

interface SessionListEntry {
  sessionId: string;
  createdAt: string;
  cwd: string | null;
  live: boolean;
  persisted: boolean;
  isTopLevel: boolean;
  isSeeded: boolean;
  parentSession?: string;
  delegationDepth?: number;
  agentPreset?: string;
  title?: string;
}

interface SessionListValue {
  total: number;
  offset: number;
  limit: number;
  includeSubagents: boolean;
  includeTitles: boolean;
  titlesResolved: number;
  titlesUnavailable: number;
  sessions: SessionListEntry[];
}

function renderSessionList(value: SessionListValue): string {
  const sessions = value.sessions;
  const shownFrom = sessions.length === 0 ? 0 : value.offset + 1;
  const shownTo = value.offset + sessions.length;
  const header = [
    `sessions: ${value.total} total${value.includeSubagents ? '' : ' (top-level only)'}`,
    `showing: ${shownFrom}..${shownTo}${sessions.length === 0 ? ' (none)' : ''}`,
    value.includeTitles
      ? `titles: ${value.titlesResolved} resolved, ${value.titlesUnavailable} unavailable`
      : 'titles: omitted',
  ].join('\n');
  if (sessions.length === 0) {
    return `${header}\n\n(none)`;
  }
  const lines = sessions.map((session, index) => {
    const parts = [
      `${value.offset + index + 1}. ${session.sessionId}`,
      session.createdAt,
      `${session.live ? 'live' : 'cold'}/${session.persisted ? 'persisted' : 'memory-only'}`,
      `cwd=${session.cwd ?? '(none)'}`,
    ];
    if (session.agentPreset !== undefined) parts.push(`preset=${session.agentPreset}`);
    if (!session.isTopLevel) parts.push(`subagent depth=${session.delegationDepth ?? '?'}`);
    if (session.isSeeded) parts.push('forked');
    if (session.title !== undefined) parts.push(`title="${session.title}"`);
    return parts.join(' | ');
  });
  return `${header}\n\n${lines.join('\n')}`;
}

export function registerSessionListTool(ctx: Context): () => void {
  const definition: ToolDefinition = {
    name: 'session_list',
    description:
      'List logical DSH sessions (live + persisted), newest first. Use it to discover a session id before reading it with session_transcript_read. Metadata (id, cwd, created time, availability, preset) is cheap; titles require one log replay per session on the page, so set include_titles=false for a fast metadata-only listing. Filter by exact cwd with `cwd`, paginate with offset/limit, and set include_subagents=true to include subagent child sessions (excluded by default).',
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Only sessions whose cwd exactly equals this value. Default: all workspaces.' },
        include_subagents: { type: 'boolean', description: 'Include subagent child sessions. Default false (top-level only).' },
        include_titles: { type: 'boolean', description: 'Resolve each listed session\'s title (one log replay per session on the page). Default true; set false for a fast metadata-only listing.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size, 1 to 100. Default 20.' },
        offset: { type: 'integer', minimum: 0, description: 'Zero-based page offset into the newest-first list. Default 0.' },
      },
      additionalProperties: false,
    },
    host: 'independent',
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: renderSessionList(value as SessionListValue) }],
    },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec) {
      const args = parseArgs(raw);
      if (exec.signal.aborted) {
        throw new Error('The listing was cancelled.');
      }
      const records = await untilAborted(ctx.sessionQuery.listSessions(exec.signal), exec.signal, 'The listing was cancelled.');
      if (exec.signal.aborted) {
        throw new Error('The listing was cancelled.');
      }
      const filtered = records.filter((record) => {
        if (args.cwd !== undefined && record.header.cwd !== args.cwd) return false;
        if (!args.includeSubagents && !isTopLevel(record)) return false;
        return true;
      });
      filtered.sort((left, right) => {
        const byTime = right.header.createdAt - left.header.createdAt;
        if (byTime !== 0) return byTime;
        return String(left.header.id).localeCompare(String(right.header.id));
      });
      const page = filtered.slice(args.offset, args.offset + args.limit);
      const titles = args.includeTitles
        ? await untilAborted(resolveTitles(ctx, page, exec.signal), exec.signal, 'The listing was cancelled.')
        : new Map<string, string>();
      const sessions: SessionListEntry[] = page.map((record) => {
        const entry: SessionListEntry = {
          sessionId: String(record.header.id),
          createdAt: new Date(record.header.createdAt).toISOString(),
          cwd: record.header.cwd ?? null,
          live: record.live,
          persisted: record.persisted,
          isTopLevel: isTopLevel(record),
          isSeeded: record.header.isSeeded,
        };
        if (record.header.parentSession !== undefined) entry.parentSession = String(record.header.parentSession);
        if (record.header.delegationDepth !== undefined) entry.delegationDepth = record.header.delegationDepth;
        if (record.header.agentPreset !== undefined) entry.agentPreset = record.header.agentPreset;
        const title = titles.get(String(record.header.id));
        if (title !== undefined) entry.title = title;
        return entry;
      });
      const value: SessionListValue = {
        total: filtered.length,
        offset: args.offset,
        limit: args.limit,
        includeSubagents: args.includeSubagents,
        includeTitles: args.includeTitles,
        titlesResolved: titles.size,
        titlesUnavailable: args.includeTitles ? page.length - titles.size : 0,
        sessions,
      };
      return value;
    },
  };
  return ctx.tools.register(definition);
}
