import type { Context } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionRecord } from '@deepseek-ai/dsh-session-query';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { isTopLevel, resolveTitles } from './listSessions.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agent-message': {
      readonly kind: 'agent-message'
      readonly form: 'relay'
      readonly senderSessionId: string
    }
  }
}

const MAX_TITLE_CANDIDATES = 100;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface SendArgs {
  sessionId?: string;
  title?: string;
  message: string;
}

function parseArgs(raw: unknown): SendArgs {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid arguments: expected an object.');
  }
  if (typeof raw.message !== 'string' || raw.message.trim() === '') {
    throw new Error('message must be a non-empty string.');
  }
  const message = raw.message.trim();
  const readTarget = (field: 'session_id' | 'title'): string | undefined => {
    const value = raw[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      throw new Error(`${field} must be a string when provided.`);
    }
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const sessionId = readTarget('session_id');
  const title = readTarget('title');
  if (sessionId !== undefined && title !== undefined) {
    throw new Error('Both session_id and title are non-blank. Choose only one; when using session_id, omit title or leave it blank.');
  }
  if (sessionId === undefined && title === undefined) {
    throw new Error('Provide a non-blank session_id or title.');
  }
  return { sessionId, title, message };
}

async function resolveTarget(
  ctx: Context,
  records: readonly SessionRecord[],
  args: SendArgs,
  cwd: string,
): Promise<string> {
  const candidates = records.filter(
    (record) => isTopLevel(record) && record.header.cwd === cwd,
  );
  if (args.sessionId !== undefined) {
    const id = args.sessionId;
    const hit = candidates.find((record) => String(record.header.id) === id);
    if (hit) return String(hit.header.id);
    const elsewhere = records.find((record) => String(record.header.id) === id);
    if (!elsewhere) {
      throw new Error(`session "${id}" does not exist.`);
    }
    if (elsewhere.header.cwd !== cwd) {
      throw new Error(
        `session "${id}" belongs to another workspace (${elsewhere.header.cwd ?? 'no cwd'}); cross-workspace sends are refused.`,
      );
    }
    throw new Error(`session "${id}" is a subagent child session; only top-level sessions accept messages.`);
  }

  const title = args.title as string;
  if (candidates.length > MAX_TITLE_CANDIDATES) {
    throw new Error(
      `this workspace has ${candidates.length} top-level sessions; title addressing is limited to 100 because each title costs one log replay. Send by session_id instead.`,
    );
  }
  const titles = await resolveTitles(ctx, candidates);
  const exact = candidates.filter((record) => titles.get(String(record.header.id)) === title);
  const pool =
    exact.length > 0
      ? exact
      : candidates.filter(
          (record) => titles.get(String(record.header.id))?.toLowerCase() === title.toLowerCase(),
        );
  if (pool.length === 0) {
    throw new Error(`no top-level session in ${cwd} is titled "${title}".`);
  }
  if (pool.length > 1) {
    const list = pool
      .map((record) => {
        const id = String(record.header.id);
        const candidateTitle = titles.get(id);
        return candidateTitle !== undefined ? `${id} ("${candidateTitle}")` : id;
      })
      .join(', ');
    throw new Error(`title "${title}" matches ${pool.length} sessions; send by session_id instead: ${list}`);
  }
  return String(pool[0].header.id);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error);
}

interface AgentLike {
  steer(message: unknown): void;
}

interface SessionControllerLike {
  resolveAgent(id: string): Promise<{ agent: AgentLike } | { error: unknown }>;
}

interface SendValue {
  accepted: true;
  sessionId: string;
  messageId: string;
  mode: 'steer';
}

export function registerSessionSendTool(ctx: Context): () => void {
  const definition: ToolDefinition = {
    name: 'session_send',
    description:
      "Send one message to another top-level DSH session in the caller's workspace. Delivery is steering input: an idle session starts a turn, and a running session consumes it at its next step. Address the target by `session_id` or by an exact `title` (case-insensitive fallback); an ambiguous title returns the candidate ids instead of sending. Messages are recorded with an agent-message source naming the caller session. The caller's own session, subagent child sessions, and sessions in another workspace are refused.",
    parameters: {
      type: 'object',
      required: ['message'],
      additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: 'Target top-level session id in the caller\'s workspace. Provide this or title, not both.' },
        title: { type: 'string', description: 'Target session by exact title (case-insensitive fallback). Provide this or session_id, not both.' },
        message: { type: 'string', description: 'Message text to deliver. Required, non-blank.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown) => {
        const sendValue = value as SendValue;
        return [{ type: 'text', text: `steered a message to session ${sendValue.sessionId} (${sendValue.messageId})` }];
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec) {
      const args = parseArgs(raw);
      if (!exec.agent) {
        throw new Error('session_send requires a live caller Agent.');
      }
      const callerId = String(exec.agent.id);
      const records = await ctx.sessionQuery.listSessions();
      if (exec.signal.aborted) {
        throw new Error('The send was cancelled.');
      }
      const callerRecord = records.find((record) => String(record.header.id) === callerId);
      const cwd = callerRecord?.header.cwd;
      if (cwd === undefined) {
        throw new Error('The caller session has no working directory, so cross-session sends are disabled.');
      }
      const targetId = await resolveTarget(ctx, records, args, cwd);
      if (exec.signal.aborted) {
        throw new Error('The send was cancelled.');
      }
      if (targetId === callerId) {
        throw new Error('session_send cannot message the caller session itself.');
      }
      const controller = (ctx as unknown as { get(name: string): unknown }).get(
        'sessionController',
      ) as SessionControllerLike | undefined;
      if (controller === undefined || controller === null) {
        throw new Error('This Host provides no sessionController service; cross-session delivery is unavailable.');
      }
      const found = await controller.resolveAgent(targetId);
      if (exec.signal.aborted) {
        throw new Error('The send was cancelled.');
      }
      if (found !== null && typeof found === 'object' && 'error' in found) {
        throw new Error(`cannot resume session "${targetId}": ${describeError((found as { error: unknown }).error)}`);
      }
      const agent = (found as { agent: AgentLike }).agent;
      const message = createUserMessage({
        content: [{ type: 'text', text: `Session ${callerId} sent a message: ${args.message}` }],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: callerId },
      });
      agent.steer(message);
      const value: SendValue = {
        accepted: true,
        sessionId: targetId,
        messageId: String(message.id),
        mode: 'steer',
      };
      return value;
    },
  };
  return ctx.tools.register(definition);
}
