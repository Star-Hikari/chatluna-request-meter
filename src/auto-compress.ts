/**
 * 请求体达到阈值后自动压缩当前会话。
 *
 * 为什么不直接在 post 里 await 压缩：
 * ChatLuna 的一次聊天全程持有 conversation + platform 锁，而
 * conversationRuntime.compressConversation() 也要拿同一把锁。
 * 在请求内部同步调用会死锁，所以这里只负责“排程”：
 * - 触发时立即打一条 warn；
 * - 压缩任务在本次响应结束后由队列自然获得锁并执行；
 * - 同一会话在冷却期内只触发一次，压缩请求本身不会再次触发。
 */

import { formatBytes } from './measure'

/** 触发线 = abortMiB 的 80% */
export const AUTO_COMPRESS_RATIO = 0.8
/** 同一会话两次自动压缩的最小间隔 */
export const AUTO_COMPRESS_COOLDOWN_MS = 5 * 60_000

export interface AutoCompressConversationLike {
  id: string
  title?: string | null
  bindingKey?: string | null
  status?: string | null
}

export interface AutoCompressResultLike {
  compressed?: boolean
  inputTokens?: number
  outputTokens?: number
  reducedTokens?: number
  reducedPercent?: number
}

export interface AutoCompressLogger {
  info(...args: any[]): void
  warn(...args: any[]): void
}

export interface AutoCompressDeps {
  getConversation(id: string): Promise<AutoCompressConversationLike | null | undefined>
  isLocked(conversation: AutoCompressConversationLike): Promise<boolean>
  compress(conversation: AutoCompressConversationLike): Promise<AutoCompressResultLike>
  logger: AutoCompressLogger
}

export interface AutoCompressOptions {
  abortMiB: number
  cooldownMs?: number
  now?: () => number
  schedule?: (task: () => void | Promise<void>) => void
}

export function autoCompressThresholdBytes(abortMiB: number): number {
  const value = Number(abortMiB)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value * 1024 * 1024 * AUTO_COMPRESS_RATIO)
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
}

function titleOf(conversation: AutoCompressConversationLike): string {
  const title = (conversation.title ?? '').trim()
  return title.length > 0 ? title : shortId(conversation.id)
}

function num(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function formatNumber(value: number): string {
  return Math.round(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export class AutoCompressor {
  private readonly running = new Set<string>()
  private readonly lastAttempt = new Map<string, number>()
  private readonly cooldownMs: number
  private readonly now: () => number
  private readonly schedule: (task: () => void | Promise<void>) => void
  private disposed = false

  constructor(
    private readonly deps: AutoCompressDeps,
    private readonly options: AutoCompressOptions,
  ) {
    this.cooldownMs = Math.max(0, options.cooldownMs ?? AUTO_COMPRESS_COOLDOWN_MS)
    this.now = options.now ?? Date.now
    this.schedule =
      options.schedule ??
      ((task) => {
        const timer = setTimeout(() => {
          void task()
        }, 0)
        ;(timer as any).unref?.()
      })
  }

  thresholdBytes(): number {
    return autoCompressThresholdBytes(this.options.abortMiB)
  }

  /**
   * 观测到体积后调用。返回 true 表示本次已排程（并已打 warn）。
   * 低于阈值、同一会话正在压缩/处于冷却期时返回 false。
   */
  maybeTrigger(conversationId: string | undefined, bytes: number): boolean {
    if (this.disposed || !conversationId) return false
    const threshold = this.thresholdBytes()
    if (threshold <= 0 || !Number.isFinite(bytes) || bytes < threshold) return false
    if (this.running.has(conversationId)) return false

    const now = this.now()
    const last = this.lastAttempt.get(conversationId) ?? 0
    if (now - last < this.cooldownMs) return false

    this.lastAttempt.set(conversationId, now)
    this.running.add(conversationId)
    this.deps.logger.warn(
      `[request-meter] 请求体 ${formatBytes(bytes)} 达到自动压缩线 ${formatBytes(threshold)}` +
        `（abortMiB ${this.options.abortMiB} 的 ${Math.round(AUTO_COMPRESS_RATIO * 100)}%），` +
        `将在本次响应结束后压缩会话 ${shortId(conversationId)}。`,
    )
    this.schedule(() => this.run(conversationId))
    return true
  }

  dispose() {
    this.disposed = true
    this.running.clear()
    this.lastAttempt.clear()
  }

  private async run(conversationId: string): Promise<void> {
    if (this.disposed) {
      this.running.delete(conversationId)
      return
    }

    try {
      const conversation = await this.deps.getConversation(conversationId)
      if (this.disposed) return
      if (!conversation) {
        this.deps.logger.warn(`[request-meter] 自动压缩跳过：找不到会话 ${conversationId}`)
        return
      }
      if (await this.deps.isLocked(conversation)) {
        this.deps.logger.warn(
          `[request-meter] 自动压缩跳过：会话「${titleOf(conversation)}」已锁定`,
        )
        return
      }

      const result = await this.deps.compress(conversation)
      if (this.disposed) return

      const inputTokens = num(result?.inputTokens)
      const outputTokens = num(result?.outputTokens)
      const reducedTokens = num(result?.reducedTokens)
      const reducedPercent = num(result?.reducedPercent)
      if (result?.compressed) {
        this.deps.logger.info(
          `[request-meter] 自动压缩完成：${titleOf(conversation)} (${shortId(conversation.id)}) ` +
            `${formatNumber(inputTokens)} -> ${formatNumber(outputTokens)} tokens` +
            `（-${formatNumber(reducedTokens)}，${reducedPercent.toFixed(2)}%）`,
        )
      } else {
        this.deps.logger.info(
          `[request-meter] 自动压缩未产生变化：${titleOf(conversation)} (${shortId(conversation.id)})`,
        )
      }
    } catch (error: any) {
      this.deps.logger.warn(
        `[request-meter] 自动压缩失败：${conversationId} ${String(error?.message ?? error).slice(0, 160)}`,
      )
    } finally {
      this.running.delete(conversationId)
    }
  }
}