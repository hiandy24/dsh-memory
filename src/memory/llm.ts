import type { FinishReason, GenerateOptions, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

export interface LlmRoute {
  readonly provider: string
  readonly model: string
}

export interface RequestTextInput {
  readonly route: LlmRoute
  readonly system: string
  readonly userText: string
  readonly sessionId: string | undefined
  readonly maxTokens: number
  readonly reasoningEffort?: string
  readonly signal: AbortSignal
}

export async function requestText(llm: LlmRuntime, input: RequestTextInput): Promise<string> {
  const options: GenerateOptions = {
    provider: input.route.provider,
    model: input.route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: input.userText }] }],
    system: input.system,
    maxTokens: input.maxTokens,
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort as ReasoningEffortId }),
    signal: input.signal,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId as SessionId }),
  }

  const blocks = new Map<number, string>()
  let finish: FinishReason | undefined
  let sawFinish = false
  for await (const chunk of llm.stream(options)) {
    switch (chunk.type) {
      case 'block-start':
        if (!blocks.has(chunk.index)) blocks.set(chunk.index, '')
        break
      case 'text-delta':
        blocks.set(chunk.index, (blocks.get(chunk.index) ?? '') + chunk.text)
        break
      case 'block-end':
        if (chunk.block.type === 'text') blocks.set(chunk.index, chunk.block.text)
        break
      case 'finish':
        finish = chunk.reason
        sawFinish = true
        break
      default:
        break
    }
  }

  if (!sawFinish) {
    throw new Error('dsh-memory: the model stream ended without a finish reason; nothing was written.')
  }
  const reason = finish as FinishReason
  switch (reason.kind) {
    case 'stop':
      break
    case 'error':
    case 'aborted': {
      const failure = (reason as { failure?: { message?: unknown; code?: unknown } }).failure
      const detail = typeof failure?.message === 'string' ? failure.message : String(reason.kind)
      const error = new Error(`dsh-memory: the distillation model call failed: ${detail}`) as Error & { code?: string }
      if (typeof failure?.code === 'string') error.code = failure.code
      throw error
    }
    case 'max-tokens':
      throw new Error('dsh-memory: distillation hit the output token limit; the previous memory was kept. Retry with a note asking to compact the memory.')
    case 'tool-calls':
      throw new Error('dsh-memory: the distillation model returned tool calls instead of memory text; nothing was written.')
    default:
      throw new Error(`dsh-memory: unsupported distillation finish reason ${String((reason as { kind?: unknown } | undefined)?.kind)}; nothing was written.`)
  }

  const text = [...blocks.values()].join('')
  if (text.trim() === '') {
    throw new Error('dsh-memory: the distillation model returned no text; nothing was written.')
  }
  return text
}
