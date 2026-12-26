import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
// Pulls the `compaction/end` (and related) SessionEventMap augmentation into scope.
import type {} from '@deepseek-ai/dsh-compaction/types';
import { untilAborted } from './abort.ts';

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 80;
const OUTLINE_DEFAULT_LIMIT = 200;
const OUTLINE_MAX_LIMIT = 500;
const DEFAULT_CONTEXT = 1;
const MAX_CONTEXT = 10;
const MAX_TOTAL_CHARS = 24_000;
const MAX_MESSAGE_CHARS = 2_000;
const MAX_TOOL_CHARS = 600;
const MAX_TOOL_NAME_CHARS = 80;
const MAX_WEB_SEARCH_SOURCES = 5;
const MAX_WEB_HEADLINE_CHARS = 200;
const MAX_SUBAGENT_RESULT_CHARS = 500;
const ALLOWED_ARGUMENTS = new Set([
  'session_id',
  'mode',
  'query',
  'context',
  'after_seq',
  'before_seq',
  'limit',
  'include_tools',
]);

function truncateCodePoints(normalized: string, max: number): string {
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

function clip(text: string, max: number): string {
  return truncateCodePoints(text.replace(/\r\n/g, '\n').trim(), max);
}

function outlineClip(text: string, max: number): string {
  return truncateCodePoints(text.replace(/\s+/g, ' ').trim(), max);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchSpan(text: string, normalizedQuery: string): { start: number; text: string } | undefined {
  if (normalizedQuery.length === 0) return undefined;
  const pattern = normalizedQuery.split(' ').map(escapeRegExp).join('\\s+');
  const match = new RegExp(pattern, 'i').exec(text);
  if (match === null) return undefined;
  return { start: match.index, text: match[0] };
}

function clipWithMatch(text: string, max: number, normalizedQuery: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= max) return normalized;
  const characters = Array.from(normalized);
  if (characters.length <= max) return normalized;
  const match = matchSpan(normalized, normalizedQuery);
  if (match === undefined) return truncateCodePoints(normalized, max);
  const start = Array.from(normalized.slice(0, match.start)).length;
  const matchLength = Array.from(match.text).length;
  const length = characters.length;
  if (matchLength >= max) {
    if (matchLength === max) return characters.slice(start, start + max).join('');
    return characters.slice(start, start + max - 1).join('') + '…';
  }
  let leftPad = start > 0 ? 1 : 0;
  let rightPad = start + matchLength < length ? 1 : 0;
  if (matchLength + leftPad + rightPad > max) rightPad = 0;
  if (matchLength + leftPad > max) leftPad = 0;
  const available = max - leftPad - rightPad;
  const extra = available - matchLength;
  let windowStart = Math.max(0, start - Math.floor(extra / 2));
  let windowEnd = Math.min(length, windowStart + available);
  if (windowEnd - windowStart < available) {
    windowStart = Math.max(0, windowEnd - available);
  }
  const prefix = windowStart > 0 && leftPad === 1 ? '…' : '';
  const suffix = windowEnd < length && rightPad === 1 ? '…' : '';
  return prefix + characters.slice(windowStart, windowEnd).join('') + suffix;
}

interface ContentBlockLike {
  type?: unknown;
  text?: unknown;
}

function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const block of blocks as ContentBlockLike[]) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function dataOf(event: SessionEvent): Record<string, any> {
  return (event.data ?? {}) as Record<string, any>;
}

function isReplacementSurfaceEvent(event: SessionEvent): boolean {
  const surfaceOp = (event as { surfaceOp?: unknown }).surfaceOp;
  return surfaceOp !== undefined && surfaceOp !== 'append';
}

type Role = 'user' | 'assistant' | 'tool' | 'subagent';

interface ProjectedMessage {
  seq: number;
  role: Role;
  text: string;
  name?: string;
  callSeq?: number;
  isError?: boolean;
  matched?: boolean;
}

function summarizeWebResult(name: string, text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (name === 'web_search') {
    const sources = lines
      .filter((line) => line.startsWith('- ['))
      .slice(0, MAX_WEB_SEARCH_SOURCES)
      .map((line) => {
        const separator = line.indexOf(' — ');
        return separator >= 0 ? line.slice(0, separator) : line;
      });
    if (sources.length > 0) {
      return `Sources (${sources.length}):\n${sources.join('\n')}`;
    }
  }
  return clip(lines[0] ?? text, MAX_WEB_HEADLINE_CHARS);
}

function projectEvents(events: readonly SessionEvent[], includeTools: boolean): ProjectedMessage[] {
  const messages: ProjectedMessage[] = [];
  const toolCalls = new Map<string, { name: string; seq: number }>();
  for (const event of events) {
    if (isReplacementSurfaceEvent(event)) continue;
    const data = dataOf(event);
    if (event.type === 'user/message') {
      const kind = data.source?.kind;
      if (kind !== 'user' && kind !== 'subagent-settled') continue;
      const text = textOf(data.content);
      if (!text) continue;
      messages.push({ seq: event.seq, role: kind === 'user' ? 'user' : 'subagent', text });
    } else if (event.type === 'assistant/message') {
      const text = textOf(data.message?.content);
      if (!text) continue;
      messages.push({ seq: event.seq, role: 'assistant', text });
    } else if (event.type === 'tool/call') {
      const rawName = typeof data.name === 'string' ? data.name : String(data.name ?? '');
      toolCalls.set(String(data.callId), { name: rawName, seq: event.seq });
      if (!includeTools) continue;
      const name = clip(rawName, MAX_TOOL_NAME_CHARS);
      const args = clip(typeof data.arguments === 'string' ? data.arguments : String(data.arguments ?? ''), MAX_TOOL_CHARS);
      messages.push({
        seq: event.seq,
        role: 'tool',
        name,
        text: args ? `调用 ${name}：${args}` : `调用 ${name}`,
      });
    } else if (event.type === 'tool/result') {
      if (!includeTools) continue;
      const call = toolCalls.get(String(data.message?.toolCallId));
      const name = clip(call?.name ?? 'tool', MAX_TOOL_NAME_CHARS);
      const resultText = textOf(data.message?.content);
      const callName = call?.name;
      const text =
        callName === 'web_search' || callName === 'web_fetch'
          ? summarizeWebResult(callName, resultText)
          : resultText;
      const message: ProjectedMessage = {
        seq: event.seq,
        role: 'tool',
        name,
        text,
        isError: data.message?.isError === true,
      };
      if (call?.seq !== undefined) message.callSeq = call.seq;
      messages.push(message);
    }
  }
  return messages;
}

function inSeqRange(seq: number, afterSeq: number | undefined, beforeSeq: number | undefined): boolean {
  if (afterSeq !== undefined && seq <= afterSeq) return false;
  if (beforeSeq !== undefined && seq >= beforeSeq) return false;
  return true;
}

function normalizeForMatch(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim().toLowerCase();
}

interface BudgetResult {
  messages: ProjectedMessage[];
  truncated: boolean;
  messagesOmitted: boolean;
  clippedContent: boolean;
}

function applyBudget(
  messages: ProjectedMessage[],
  initiallyTruncated: boolean,
  normalizedQuery?: string,
): BudgetResult {
  let messagesOmitted = initiallyTruncated;
  let clippedContent = false;
  let used = 0;
  const keptReversed: ProjectedMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const max =
      message.role === 'tool' ? MAX_TOOL_CHARS : message.role === 'subagent' ? MAX_SUBAGENT_RESULT_CHARS : MAX_MESSAGE_CHARS;
    const text = normalizedQuery !== undefined && message.matched === true
      ? clipWithMatch(message.text, max, normalizedQuery)
      : clip(message.text, max);
    if (text.length !== message.text.length) clippedContent = true;
    if (keptReversed.length > 0 && used + text.length > MAX_TOTAL_CHARS) {
      messagesOmitted = true;
      break;
    }
    keptReversed.push({ ...message, text });
    used += text.length;
  }
  keptReversed.reverse();
  return {
    messages: keptReversed,
    truncated: messagesOmitted || clippedContent,
    messagesOmitted,
    clippedContent,
  };
}

interface TranscriptValue {
  mode: 'transcript';
  sessionId: string;
  cwd: string;
  fromSeq: number;
  throughSeq: number;
  truncated: boolean;
  messagesOmitted: boolean;
  clippedContent: boolean;
  messages: ProjectedMessage[];
  inheritedEventCount: number;
  query?: string;
  matchedCount?: number;
  scannedMessages?: number;
}

interface OutlineTurn {
  turn: number;
  status: string;
  startSeq: number;
  endSeq: number;
  inherited: boolean;
  steps: number;
  userText?: string;
  userMessageCount: number;
  assistantText?: string;
  toolCalls: number;
  hasCompaction: boolean;
}

interface OutlineProjection {
  turns: OutlineTurn[];
  totalSteps: number;
  totalToolCalls: number;
  inheritedTurns: number;
  outsideTurnEvents: number;
  compactionCount: number;
  failedCompactionCount: number;
  standaloneCompactionCount: number;
}

function projectOutline(events: readonly SessionEvent[], inheritedEventCount: number): OutlineProjection {
  const turns: OutlineTurn[] = [];
  let current: OutlineTurn | undefined;
  let outsideTurnEvents = 0;
  let compactionCount = 0;
  let failedCompactionCount = 0;
  let standaloneCompactionCount = 0;

  for (const event of events) {
    const replacement = isReplacementSurfaceEvent(event);
    const data = dataOf(event);
    if (current === undefined && event.type !== 'turn/start' && event.type !== 'turn/end') {
      outsideTurnEvents++;
    }
    if (event.type === 'turn/start') {
      if (current !== undefined) {
        current.status = 'interrupted';
        turns.push(current);
      }
      current = {
        turn: data.turn,
        status: 'active',
        startSeq: event.seq,
        endSeq: event.seq,
        inherited: event.seq < inheritedEventCount,
        steps: 0,
        userMessageCount: 0,
        toolCalls: 0,
        hasCompaction: false,
      };
      continue;
    }
    if (current !== undefined) {
      current.endSeq = event.seq;
    }
    if (event.type === 'turn/end') {
      if (current === undefined || data.turn !== current.turn) continue;
      current.status = String(data.reason?.kind ?? '');
      turns.push(current);
      current = undefined;
    } else if (current !== undefined) {
      if (event.type === 'step/start') {
        current.steps++;
      } else if (event.type === 'user/message') {
        if (!replacement && data.source?.kind === 'user') {
          const text = textOf(data.content);
          if (text) {
            current.userMessageCount++;
            if (current.userText === undefined) {
              current.userText = outlineClip(text, 120);
            }
          }
        }
      } else if (event.type === 'assistant/message') {
        if (!replacement) {
          const text = textOf(data.message?.content);
          if (text) {
            current.assistantText = outlineClip(text, 120);
          }
        }
      } else if (event.type === 'tool/call') {
        current.toolCalls++;
      } else if (event.type === 'compaction/end') {
        if (data.error !== undefined) {
          failedCompactionCount++;
        } else {
          compactionCount++;
          if (data.turn === null) standaloneCompactionCount++;
          if (data.turn === current.turn) current.hasCompaction = true;
        }
      }
    } else if (event.type === 'compaction/end') {
      if (data.error !== undefined) {
        failedCompactionCount++;
      } else {
        compactionCount++;
        if (data.turn === null) standaloneCompactionCount++;
      }
    }
  }
  if (current !== undefined) {
    turns.push(current);
  }

  let totalSteps = 0;
  let totalToolCalls = 0;
  let inheritedTurns = 0;
  for (const turn of turns) {
    totalSteps += turn.steps;
    totalToolCalls += turn.toolCalls;
    if (turn.inherited) inheritedTurns++;
  }
  return {
    turns,
    totalSteps,
    totalToolCalls,
    inheritedTurns,
    outsideTurnEvents,
    compactionCount,
    failedCompactionCount,
    standaloneCompactionCount,
  };
}

interface OutlineValue {
  mode: 'outline';
  sessionId: string;
  cwd: string;
  turns: OutlineTurn[];
  totalTurns: number;
  totalSteps: number;
  totalToolCalls: number;
  statusCounts: Record<string, number>;
  inheritedTurns: number;
  outsideTurnEvents: number;
  compactionCount: number;
  failedCompactionCount: number;
  standaloneCompactionCount: number;
  truncated: boolean;
  fromTurn?: number;
  toTurn?: number;
}

type ReadValue = TranscriptValue | OutlineValue;

function renderTranscript(value: TranscriptValue): string {
  const windowLine =
    value.messages.length === 0
      ? '(empty)'
      : `${value.fromSeq}..${value.throughSeq}${value.truncated ? ' (truncated)' : ''}`;
  const header: string[] = [
    `session: ${value.sessionId}`,
    `cwd: ${value.cwd || '(none)'}`,
  ];
  if (value.inheritedEventCount > 0) {
    header.push(`inherited events: ${value.inheritedEventCount}`);
  }
  const isSearch = value.query !== undefined;
  let returnedMatches = 0;
  if (isSearch) {
    returnedMatches = value.messages.filter((message) => message.matched === true).length;
    header.push(`search: ${JSON.stringify(value.query)}`);
    header.push(
      `matches: ${value.matchedCount ?? 0} in ${value.scannedMessages ?? 0} messages (${returnedMatches} returned, marked *)`,
    );
  }
  header.push(`window: ${windowLine}`);
  const hasOlderMatches = !isSearch || returnedMatches < (value.matchedCount ?? 0);
  if (value.messagesOmitted && value.messages.length > 0 && hasOlderMatches) {
    header.push(`next page: older before_seq=${value.fromSeq}`);
  }
  if (value.messages.length === 0) {
    return `${header.join('\n')}\n\n${isSearch ? '(no matches)' : '(no messages)'}`;
  }
  const blocks = value.messages.map((message) => {
    let label: string;
    if (message.role === 'tool') {
      label = `tool ${message.name ?? 'tool'}${message.isError ? ' (error)' : ''}`;
    } else {
      label = message.role;
    }
    const call = message.role === 'tool' && message.callSeq !== undefined ? ` ← call #${message.callSeq}` : '';
    const marker = message.matched === true ? ' *' : '';
    return `[${label} #${message.seq}${call}${marker}]\n${message.text}`;
  });
  return `${header.join('\n')}\n\n${blocks.join('\n\n')}`;
}

function renderOutline(value: OutlineValue): string {
  const statuses = Object.entries(value.statusCounts)
    .filter(([status]) => status !== 'completed')
    .map(([status, count]) => `${count} ${status}`)
    .join(', ');
  const range =
    value.turns.length === 0 ? '0 shown' : `${value.turns.length} shown: T${value.fromTurn}..T${value.toTurn}`;
  const header: string[] = [
    `session: ${value.sessionId}`,
    `cwd: ${value.cwd || '(none)'}`,
    `session turns: ${value.totalTurns} (${range}${statuses ? `; ${statuses}` : ''}; inherited: ${value.inheritedTurns})`,
    `session steps: ${value.totalSteps} | tool calls: ${value.totalToolCalls} | compactions: ${value.compactionCount} successful, ${value.failedCompactionCount} failed (${value.standaloneCompactionCount} standalone)`,
  ];
  if (value.outsideTurnEvents > 0) {
    header.push(`events outside turns: ${value.outsideTurnEvents}`);
  }
  if (value.truncated) {
    header.push(`outline truncated: showing the latest ${value.turns.length} turns; increase limit to see more`);
  }
  if (value.turns.length === 0) {
    return `${header.join('\n')}\n\n(no turns)`;
  }
  const lines = value.turns.map((turn) => {
    const statusSuffix = turn.status === 'completed' ? '' : turn.status === 'active' ? ' ▶' : ` [${turn.status}]`;
    const compaction = turn.hasCompaction ? ' ⊘' : '';
    const inherited = turn.inherited ? ' [inherited]' : '';
    const parts = [
      `T${turn.turn} #${turn.startSeq}..${turn.endSeq}${statusSuffix}${compaction}${inherited} (${turn.steps} steps, ${turn.toolCalls} tools)`,
    ];
    if (turn.userText !== undefined) {
      parts.push(`  user: ${turn.userText}${turn.userMessageCount > 1 ? ` (+${turn.userMessageCount - 1} more)` : ''}`);
    }
    if (turn.assistantText !== undefined) {
      parts.push(`  asst: ${turn.assistantText}`);
    }
    return parts.join('\n');
  });
  return `${header.join('\n')}\n\n${lines.join('\n')}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ReadArgs {
  sessionId: string;
  mode: 'transcript' | 'outline';
  query?: string;
  context: number;
  afterSeq?: number;
  beforeSeq?: number;
  limit: number;
  includeTools: boolean;
}

function parseArgs(raw: unknown, currentSessionId: string | undefined): ReadArgs {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid arguments: expected an object.');
  }
  const unknown = Object.keys(raw).filter((key) => !ALLOWED_ARGUMENTS.has(key)).sort();
  if (unknown.length > 0) {
    throw new Error(`session_transcript_read: unknown argument(s): ${unknown.join(', ')}`);
  }
  if (typeof raw.session_id !== 'string' || raw.session_id.trim() === '') {
    throw new Error('session_id must be a non-empty string.');
  }
  let sessionId = raw.session_id.trim();
  if (sessionId === 'current') {
    sessionId = currentSessionId ?? '';
  }
  if (!sessionId) {
    throw new Error('No calling agent session is available; provide an explicit session_id.');
  }
  let mode: 'transcript' | 'outline' = 'transcript';
  if (raw.mode !== undefined) {
    if (raw.mode !== 'transcript' && raw.mode !== 'outline') {
      throw new Error("mode must be 'transcript' or 'outline'.");
    }
    mode = raw.mode;
  }

  let query = raw.query;
  let context = raw.context;
  let afterSeq = raw.after_seq;
  let beforeSeq = raw.before_seq;
  let includeTools = raw.include_tools;

  if (mode === 'outline') {
    if (typeof query === 'string' && query.trim() === '') query = undefined;
    if (context === 0) context = undefined;
    if (includeTools === false) includeTools = undefined;
    if (afterSeq === 0 && beforeSeq === 0) {
      afterSeq = undefined;
      beforeSeq = undefined;
    }
    const present: Array<[string, unknown]> = [
      ['query', query],
      ['context', context],
      ['after_seq', afterSeq],
      ['before_seq', beforeSeq],
      ['include_tools', includeTools],
    ];
    for (const [name, fieldValue] of present) {
      if (fieldValue !== undefined) {
        throw new Error(
          `${name} is only supported in transcript mode. Omit transcript fields for outline (pass only session_id, mode, and optionally limit), or use mode='transcript'.`,
        );
      }
    }
  }

  let afterSeqValue: number | undefined;
  if (afterSeq !== undefined) {
    if (typeof afterSeq !== 'number' || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new Error('after_seq must be a non-negative safe integer.');
    }
    afterSeqValue = afterSeq;
  }
  let beforeSeqValue: number | undefined;
  if (beforeSeq !== undefined) {
    if (typeof beforeSeq !== 'number' || !Number.isSafeInteger(beforeSeq) || beforeSeq < 0) {
      throw new Error('before_seq must be a non-negative safe integer.');
    }
    beforeSeqValue = beforeSeq;
  }
  if (afterSeqValue !== undefined && beforeSeqValue !== undefined && afterSeqValue >= beforeSeqValue) {
    throw new Error(
      'after_seq must be less than before_seq when combined; omit both cursor fields for an unbounded read. Do not use 0 as a placeholder.',
    );
  }

  let queryValue: string | undefined;
  if (query !== undefined) {
    if (typeof query !== 'string' || query.trim() === '') {
      throw new Error('query must be a non-empty string when provided.');
    }
    queryValue = query.trim();
  }

  let contextValue = DEFAULT_CONTEXT;
  if (context !== undefined) {
    if (typeof context !== 'number' || !Number.isSafeInteger(context) || context < 0 || context > MAX_CONTEXT) {
      throw new Error('context must be an integer from 0 to 10.');
    }
    contextValue = context;
  }

  const maxLimit = mode === 'outline' ? OUTLINE_MAX_LIMIT : MAX_LIMIT;
  let limit = mode === 'outline' ? OUTLINE_DEFAULT_LIMIT : DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > maxLimit) {
      throw new Error(`limit must be an integer from 1 to ${maxLimit} in ${mode} mode.`);
    }
    limit = raw.limit;
  }

  let includeToolsValue = false;
  if (includeTools !== undefined) {
    if (typeof includeTools !== 'boolean') {
      throw new Error('include_tools must be a boolean.');
    }
    includeToolsValue = includeTools;
  }

  return {
    sessionId: sessionId.trim(),
    mode,
    query: queryValue,
    context: contextValue,
    afterSeq: afterSeqValue,
    beforeSeq: beforeSeqValue,
    limit,
    includeTools: includeToolsValue,
  };
}

function createReadSessionTool(ctx: Context): ToolDefinition {
  return {
    name: 'session_transcript_read',
    description:
      "Read a bounded transcript, keyword search, or turn outline from a DSH session's raw log, including fork and pre-compaction history. Windows always keep the newest messages inside the requested seq range; paginate toward older events with before_seq=<fromSeq>. For 'earlier in this conversation', use session_id='current' directly; do not discover it by cwd. Minimal read: {session_id:'current'}. Minimal outline: {session_id:'current', mode:'outline'}. Omit unused optional fields; do not fill them with empty values.",
    parameters: {
      type: 'object',
      required: ['session_id'],
      additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: 'Session id to read, or \'current\' for the calling session. Required.' },
        mode: { type: 'string', enum: ['transcript', 'outline'], description: '\'transcript\' (default) reads or searches messages; \'outline\' lists per-turn index entries (seq anchors, status, counts).' },
        query: { type: 'string', description: 'Transcript mode only: literal substring to search for (case/whitespace-insensitive; matches Chinese fragments). Omit for a plain window read.' },
        context: { type: 'integer', minimum: 0, maximum: 10, description: 'Transcript search only: messages of context around each hit, 0 to 10. Default 1.' },
        after_seq: { type: 'integer', minimum: 0, description: 'Transcript mode only: read the open seq range starting after this seq. Omit for an unbounded read; do not use 0 as a placeholder.' },
        before_seq: { type: 'integer', minimum: 0, description: 'Transcript mode only: read the open seq range ending before this seq. Paginate toward older events with before_seq=<fromSeq> from the previous result.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Messages to return in transcript mode (1-80, default 40) or turns in outline mode (1-500, default 200). Windows always keep the newest entries.' },
        include_tools: { type: 'boolean', description: 'Include tool calls/results in the projection and search scope. Default false.' },
      },
    },
    host: 'independent',
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown) => {
        const readValue = value as ReadValue;
        return [
          {
            type: 'text',
            text: readValue.mode === 'outline' ? renderOutline(readValue) : renderTranscript(readValue),
          },
        ];
      },
    },
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec) {
      const currentSessionId = exec.agent ? String(exec.agent.id) : undefined;
      const args = parseArgs(raw, currentSessionId);
      if (exec.signal.aborted) {
        throw new Error('The read was cancelled.');
      }
      const snapshot = await untilAborted(
        ctx.sessionQuery.readSession(args.sessionId as SessionId),
        exec.signal,
        'The read was cancelled.',
      );
      if (exec.signal.aborted) {
        throw new Error('The read was cancelled.');
      }
      const cwd = snapshot.session.cwd ?? '';
      const sessionId = String(snapshot.session.id);

      if (args.mode === 'outline') {
        const projection = projectOutline(snapshot.events, snapshot.inheritedEventCount);
        const turns = projection.turns.slice(-args.limit);
        const statusCounts: Record<string, number> = {};
        for (const turn of projection.turns) {
          statusCounts[turn.status] = (statusCounts[turn.status] ?? 0) + 1;
        }
        const value: OutlineValue = {
          mode: 'outline',
          sessionId,
          cwd,
          turns,
          totalTurns: projection.turns.length,
          totalSteps: projection.totalSteps,
          totalToolCalls: projection.totalToolCalls,
          statusCounts,
          inheritedTurns: projection.inheritedTurns,
          outsideTurnEvents: projection.outsideTurnEvents,
          compactionCount: projection.compactionCount,
          failedCompactionCount: projection.failedCompactionCount,
          standaloneCompactionCount: projection.standaloneCompactionCount,
          truncated: projection.turns.length > turns.length,
        };
        if (turns.length > 0) {
          value.fromTurn = turns[0].turn;
          value.toTurn = turns[turns.length - 1].turn;
        }
        return value;
      }

      const projected = projectEvents(snapshot.events, args.includeTools);
      const eligible = projected.filter((message) => inSeqRange(message.seq, args.afterSeq, args.beforeSeq));

      let selected: ProjectedMessage[];
      let windowTruncated = false;
      let matchedCount: number | undefined;
      let scannedMessages: number | undefined;
      let normalizedQuery: string | undefined;
      if (args.query !== undefined) {
        const normalized = normalizeForMatch(args.query);
        normalizedQuery = normalized;
        const hitSet = new Set<number>();
        const hits: number[] = [];
        eligible.forEach((message, index) => {
          if (normalizeForMatch(message.text).includes(normalized)) {
            hits.push(index);
            hitSet.add(index);
          }
        });
        matchedCount = hits.length;
        scannedMessages = eligible.length;
        const offsets: number[] = [0];
        for (let d = 1; d <= args.context; d++) {
          offsets.push(d, -d);
        }
        const picked = new Set<number>();
        let truncated = false;
        outer: for (let h = hits.length - 1; h >= 0; h--) {
          for (const offset of offsets) {
            const index = hits[h] + offset;
            if (index < 0 || index >= eligible.length) continue;
            if (picked.has(index)) continue;
            if (picked.size >= args.limit) {
              truncated = true;
              break outer;
            }
            picked.add(index);
          }
        }
        selected = [...picked]
          .sort((a, b) => a - b)
          .map((index) => ({ ...eligible[index], matched: hitSet.has(index) }));
        windowTruncated = truncated;
      } else {
        selected = eligible.slice(-args.limit);
        windowTruncated = eligible.length > selected.length;
      }

      const budget = applyBudget(selected, windowTruncated, normalizedQuery);
      const fromSeq = budget.messages[0]?.seq ?? args.afterSeq ?? 0;
      const throughSeq = budget.messages[budget.messages.length - 1]?.seq ?? fromSeq;
      const value: TranscriptValue = {
        mode: 'transcript',
        sessionId,
        cwd,
        fromSeq,
        throughSeq,
        truncated: budget.truncated,
        messagesOmitted: budget.messagesOmitted,
        clippedContent: budget.clippedContent,
        messages: budget.messages,
        inheritedEventCount: snapshot.inheritedEventCount,
      };
      if (args.query !== undefined) {
        value.query = args.query;
        value.matchedCount = matchedCount ?? 0;
        value.scannedMessages = scannedMessages ?? 0;
      }
      return value;
    },
  };
}

export function registerSessionTranscriptReadTool(ctx: Context): () => void {
  return ctx.tools.register(createReadSessionTool(ctx));
}
