import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * 请求级会话上下文。
 *
 * ChatLuna 调模型时会把 conversationId 放进 ModelRequestParams.id，
 * 但适配器最终只把请求体传给 ModelRequester.post，id 本身不会进 body
 * （部分适配器会写到 prompt_cache_key，部分会删掉）。
 * 因此这里在 ChatLunaChatModel._generateWithRetry 外面套一层 ALS，
 * 让 ModelRequester.post 在异步链路里仍能拿到当前会话。
 */
export interface MeterRequestContext {
  conversationId?: string
}

export const requestContext = new AsyncLocalStorage<MeterRequestContext>()

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 从 LangChain 调用参数（ModelRequestParams）里取会话 ID */
export function conversationIdFromOptions(options: any): string | undefined {
  return (
    nonEmpty(options?.id) ??
    nonEmpty(options?.variables_hide?.['built']?.conversationId) ??
    nonEmpty(options?.variables?.['built']?.conversationId)
  )
}

/**
 * 从请求体里取会话 ID。
 * 只认 ChatLuna shared-adapter 自己写的 prompt_cache_key，避免把用户提供的
 * metadata/conversation_id 当成会话 ID 而压错会话。
 */
export function conversationIdFromBody(data: any): string | undefined {
  return nonEmpty(data?.prompt_cache_key)
}

/** 优先取 ALS 上下文，其次回退到请求体里的线索 */
export function currentConversationId(data: any): string | undefined {
  return requestContext.getStore()?.conversationId ?? conversationIdFromBody(data)
}