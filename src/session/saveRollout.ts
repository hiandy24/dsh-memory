import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { SessionEvent } from '@deepseek-ai/dsh-session';

export const USER_MARKER = '<!-- dsh-memory:user -->';
export const NO_USER_MARKER = '<!-- dsh-memory:no-user -->';

export interface RolloutHeader {
  readonly id: string;
  readonly createdAt: number;
  readonly cwd?: string;
}

type Segment =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; hasToolCalls: boolean }
  | { kind: 'tool'; name: string; args: string; result?: { text: string; isError: boolean } };

export interface RenderedSession {
  title: string;
  sessionId: string;
  cwd: string;
  createdAt: number;
  turns: Segment[][];
  toolCalls: number;
  messages: number;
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

export function renderSessionFromEvents(
  events: readonly SessionEvent[],
  header: RolloutHeader,
): RenderedSession {
  if (typeof header.cwd !== 'string' || !isAbsolute(header.cwd)) {
    throw new Error('Rollout requires an absolute session cwd');
  }
  if (/[\r\n]/.test(header.cwd)) {
    throw new Error('Rollout requires a session cwd without CR/LF');
  }
  if (/[\r\n]/.test(header.id)) {
    throw new Error('Rollout requires a session id without CR/LF');
  }
  const cwd: string = header.cwd;
  let title = header.id;
  const turns: Segment[][] = [];
  let segments: Segment[] = [];
  const calls = new Map<string, Extract<Segment, { kind: 'tool' }>>();
  let toolCalls = 0;

  const flush = (): void => {
    if (segments.length > 0) {
      turns.push(segments);
    }
    segments = [];
    calls.clear();
  };

  for (const event of events) {
    const data = dataOf(event);
    if (event.type === 'session/title') {
      const rawTitle = typeof data.title === 'string' ? data.title : '';
      title = rawTitle.trim().replace(/[\r\n]+/g, ' ') || header.id;
    } else if (event.type === 'turn/start' || event.type === 'turn/end') {
      flush();
    } else if (event.type === 'user/message') {
      if (event.surfaceOp !== 'append') continue;
      if (data.source?.kind !== 'user') continue;
      const text = textOf(data.content);
      if (!text) continue;
      segments.push({ kind: 'user', text });
    } else if (event.type === 'assistant/message') {
      if (event.surfaceOp !== 'append') continue;
      const content = Array.isArray(data.message?.content) ? data.message.content : [];
      const text = textOf(content);
      if (!text) continue;
      segments.push({
        kind: 'assistant',
        text,
        hasToolCalls: content.some(
          (block: ContentBlockLike) => block !== null && typeof block === 'object' && block.type === 'tool-call',
        ),
      });
    } else if (event.type === 'tool/call') {
      const entry: Extract<Segment, { kind: 'tool' }> = {
        kind: 'tool',
        name: typeof data.name === 'string' ? data.name : String(data.name ?? ''),
        args: typeof data.arguments === 'string' ? data.arguments : String(data.arguments ?? ''),
      };
      segments.push(entry);
      calls.set(String(data.callId), entry);
      toolCalls++;
    } else if (event.type === 'tool/result') {
      if (event.surfaceOp !== 'append') continue;
      const callId = String(data.message?.toolCallId);
      let entry = calls.get(callId);
      if (!entry) {
        entry = { kind: 'tool', name: 'unknown', args: '' };
        segments.push(entry);
        calls.set(callId, entry);
      }
      entry.result = {
        text: textOf(data.message?.content),
        isError: data.message?.isError === true,
      };
    }
  }
  flush();

  let messages = 0;
  for (const turn of turns) messages += turn.length;

  return {
    title,
    sessionId: header.id,
    cwd,
    createdAt: header.createdAt,
    turns,
    toolCalls,
    messages,
  };
}

function fence(text: string, language = ''): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const marker = '`'.repeat(Math.max(3, longest + 1));
  return `${marker}${language}\n${text}\n${marker}`;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
const FOLD_OPEN_LINE = /^<details><summary>\d+ previous messages?<\/summary>$/;

function safeToolName(name: string): string {
  return name.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/`/g, "'");
}

function neutralizeStructuralLine(line: string): string {
  if (line === USER_MARKER || line === NO_USER_MARKER || line === '</details>' || FOLD_OPEN_LINE.test(line)) {
    return line.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  return line;
}

function neutralizeAssistantText(text: string): string {
  let fenceMarker: string | undefined;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (fenceMarker !== undefined) {
      lines.push(line);
      if (line.trimStart().startsWith(fenceMarker)) fenceMarker = undefined;
      continue;
    }
    const fenceMatch = FENCE_LINE.exec(line);
    if (fenceMatch) {
      fenceMarker = fenceMatch[1] as string;
      lines.push(line);
      continue;
    }
    lines.push(neutralizeStructuralLine(line));
  }
  // Unclosed model code fences would otherwise swallow hints/evidence from
  // following turns when the rollout is read back.
  if (fenceMarker !== undefined) {
    lines.push(fenceMarker);
  }
  return lines.join('\n');
}

type ToolSegment = Extract<Segment, { kind: 'tool' }>;

function toolSection(segment: ToolSegment): string {
  const parts: string[] = [`**Tool: \`${safeToolName(segment.name)}\`**`];
  if (segment.args.trim()) {
    let rendered = segment.args;
    try {
      rendered = JSON.stringify(JSON.parse(segment.args), null, 2);
    } catch {
      // keep the raw args text
    }
    parts.push(fence(rendered, 'json'));
  }
  if (segment.result) {
    parts.push(segment.result.isError ? '**Result (error)**' : '**Result**');
    parts.push(fence(segment.result.text));
  }
  return parts.join('\n\n');
}

export function renderMarkdown(session: RenderedSession): string {
  const sections: string[] = [
    `# ${session.title}`,
    `<!-- session: ${session.sessionId} · cwd: ${session.cwd} · tool calls: ${session.toolCalls} · exported by dsh-session-tools -->`,
  ];
  // A scheduled session can have assistant blockquotes but no human text.
  // Distinguish it from old exports where every blockquote meant a user.
  if (!session.turns.some(turn => turn.some(segment => segment.kind === 'user'))) {
    sections.push(NO_USER_MARKER);
  }
  for (const turnSegments of session.turns) {
    const turnSections: string[] = [];
    const folded: string[] = [];
    const flushFolded = (): void => {
      if (folded.length === 0) return;
      const n = folded.length;
      turnSections.push(
        `<details><summary>${n} previous message${n === 1 ? '' : 's'}</summary>\n\n${folded.join('\n\n')}\n\n</details>`,
      );
      folded.length = 0;
    };
    turnSegments.forEach((segment, index) => {
      const isLast = index === turnSegments.length - 1;
      if (segment.kind === 'user') {
        flushFolded();
        turnSections.push(
          `${USER_MARKER}\n${segment.text
            .split('\n')
            .map((line) => (line ? `> ${line}` : '>'))
            .join('\n')}`,
        );
      } else if (isLast && segment.kind === 'assistant' && !segment.hasToolCalls) {
        flushFolded();
        turnSections.push(neutralizeAssistantText(segment.text));
      } else if (segment.kind === 'tool') {
        folded.push(toolSection(segment));
      } else {
        folded.push(neutralizeAssistantText(segment.text));
      }
    });
    flushFolded();
    sections.push(...turnSections);
  }
  return sections.join('\n\n') + '\n';
}

export function rolloutFileName(createdAt: number, id: string): string {
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !id) {
    throw new Error('Invalid rollout header');
  }
  const stamp = new Date(createdAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const key = /^[A-Za-z0-9_-]{1,128}$/.test(id)
    ? id
    : `~${createHash('sha256').update(id).digest('hex')}`;
  return `${stamp}-${key}.md`;
}

async function selectTarget(
  dir: string,
  canonical: string,
  id: string,
): Promise<{ name: string; exists: boolean }> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  if (files.includes(canonical)) {
    return { name: canonical, exists: true };
  }
  if (/^session-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) {
    const suffix = `-${id}.md`;
    const prefix = `${canonical.slice(0, canonical.length - suffix.length)}-`;
    const slugPattern = /^[a-z0-9\u4e00-\u9fff-]{1,40}$/;
    const candidates = files
      .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
      .filter((name) => slugPattern.test(name.slice(prefix.length, name.length - suffix.length)))
      .sort();
    const readErrors: Error[] = [];
    for (const candidate of candidates) {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(join(dir, candidate), 'r');
        const buffer = Buffer.alloc(8192);
        const { bytesRead } = await handle.read(buffer, 0, 8192, 0);
        const text = buffer.subarray(0, bytesRead).toString('utf8');
        const line = text.split('\n')[2] ?? '';
        if (
          line.startsWith(`<!-- session: ${id} · cwd: `) &&
          line.endsWith(' · exported by dsh-session-tools -->')
        ) {
          return { name: candidate, exists: true };
        }
      } catch (error) {
        // A marker mismatch is a content verdict (fall through to the next
        // candidate / canonical name), but an open/read failure is not: if no
        // candidate could be inspected, abort instead of silently writing a
        // second rollout beside the existing legacy one.
        readErrors.push(error instanceof Error ? error : new Error(String(error)));
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    if (readErrors.length > 0) {
      throw new Error(
        `rollout: failed to inspect legacy rollout candidate(s) for ${id}: ${readErrors[0]?.message ?? String(readErrors[0])}`,
      );
    }
  }
  return { name: canonical, exists: false };
}

export async function writeRollout(
  session: RenderedSession,
): Promise<{ path: string; bytes: number; overwritten: boolean }> {
  if (typeof session.cwd !== 'string' || !isAbsolute(session.cwd)) {
    throw new Error('Rollout requires an absolute session cwd');
  }
  if (/[\r\n]/.test(session.cwd)) {
    throw new Error('Rollout requires a session cwd without CR/LF');
  }
  if (/[\r\n]/.test(session.sessionId)) {
    throw new Error('Rollout requires a session id without CR/LF');
  }
  const dir = join(session.cwd, '.dsh', 'rollouts');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const canonical = rolloutFileName(session.createdAt, session.sessionId);
  const target = await selectTarget(dir, canonical, session.sessionId);
  const path = join(dir, target.name);
  const tmp = join(dir, `.rollout-${randomUUID()}.tmp`);
  const text = renderMarkdown(session);
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
    } finally {
      await handle.close().catch(() => {});
    }
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  return { path, bytes: Buffer.byteLength(text), overwritten: target.exists };
}

/** Exclude an open turn, but keep title updates made between turns. */
export function committedRolloutEvents(events: readonly SessionEvent[]): readonly SessionEvent[] {
  let end = events.length;
  while (end > 0 && events[end - 1].type !== 'turn/end') end--;
  if (end === 0) return [];
  if (end === events.length) return events;
  const committed = events.slice(0, end);
  for (let i = end; i < events.length && events[i].type !== 'turn/start'; i++) {
    if (events[i].type === 'session/title') committed.push(events[i]);
  }
  return committed;
}
