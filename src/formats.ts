import { createHash } from 'node:crypto'

/**
 * 发送前的图片格式兼容层。
 *
 * 背景：不同供应商接受的图片格式并不一致。实测 DeepSeek 收到 GIF 会整条请求
 * `400 The image or video format is not supported`——一张动图就能让整个会话失败。
 * 这个模块在**请求出站前**把不被允许的格式转成 JPEG，属于最后一道兜底：
 * 它能看到所有插件产生的图片，也能看到当前请求用的是哪个模型。
 *
 * 原则：
 * - 只处理 data URL（ChatLuna 在请求层之前已把 http 图片下载成 base64）；
 * - 允许集之外的格式才转，已允许的原样不动；
 * - 转不动（没装 jimp / 解码失败 / 超过体积上限）时按配置**原样保留**，绝不静默丢内容；
 * - 结果按内容 hash 缓存，历史里重复出现的图不会反复转码。
 */

export type UnsupportedPolicy = 'keep' | 'placeholder'

export interface FormatOptions {
  /** 允许的子类型，如 ['jpeg', 'png', 'webp'] */
  allow: string[]
  /** 转 JPEG 的质量（1-100） */
  quality: number
  /** 单张转码的体积上限（字节），超过就不转 */
  maxBytes: number
  /** 转不动时的处理：keep = 原样保留；placeholder = 换成文字占位 */
  unsupported: UnsupportedPolicy
  /** 限定消息角色；空数组 = 全部 */
  roles: string[]
  logger?: any
}

export interface FormatResult {
  /** 实际转码的图片数 */
  converted: number
  /** 允许集外但按 keep 保留的图片数 */
  kept: number
  /** 换成文字占位的图片数 */
  placeholder: number
  /** 非 data URL / 非图片 / 已在允许集内的图片数 */
  skipped: number
  /** 转换后的体积变化（正数 = 变小） */
  savedBytes: number
}

const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i

/** 缓存：同一张图（按内容 hash + 质量）只转一次 */
const CACHE_MAX_ENTRIES = 32
const CACHE_MAX_BYTES = 64 * 1024 * 1024
const CACHE_TTL = 10 * 60 * 1000
const cache = new Map<string, { dataUrl: string; at: number }>()
let cacheBytes = 0

function cacheGet(key: string): string | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > CACHE_TTL) {
    cache.delete(key)
    cacheBytes -= hit.dataUrl.length
    return undefined
  }
  hit.at = Date.now()
  return hit.dataUrl
}

function cacheSet(key: string, dataUrl: string): void {
  if (dataUrl.length > CACHE_MAX_BYTES) return
  const existed = cache.get(key)
  if (existed) cacheBytes -= existed.dataUrl.length
  cache.set(key, { dataUrl, at: Date.now() })
  cacheBytes += dataUrl.length
  while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    const entry = cache.get(oldest.value)
    if (entry) cacheBytes -= entry.dataUrl.length
    cache.delete(oldest.value)
  }
}

/** 供测试/排查：当前缓存占用 */
export function formatCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: cacheBytes }
}

export function clearFormatCache(): void {
  cache.clear()
  cacheBytes = 0
}

function isImagePart(part: any): boolean {
  return part != null && typeof part === 'object' && part.type === 'image_url'
}

function readUrl(part: any): string | undefined {
  const raw = part?.image_url
  const url = typeof raw === 'string' ? raw : raw?.url
  return typeof url === 'string' ? url : undefined
}

function writeUrl(part: any, url: string): void {
  if (typeof part.image_url === 'string') part.image_url = url
  else part.image_url = { ...(part.image_url ?? {}), url }
}

/** 'image/jpg' / 'jpg' / 'IMAGE/JPEG' → 'jpeg' */
export function normalizeSubtype(value: string): string {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^image\//, '')
  if (raw === 'jpg') return 'jpeg'
  return raw
}

function normalizeAllow(list: string[]): Set<string> {
  const out = new Set<string>()
  for (const item of list ?? []) {
    const subtype = normalizeSubtype(item)
    if (subtype) out.add(subtype)
  }
  return out
}

let jimpModule: any | null | undefined

function loadJimp(): any | null {
  if (jimpModule !== undefined) return jimpModule
  try {
    // 可选依赖：没装时格式层只能放行/保留，不能转码
    jimpModule = require('jimp')
  } catch {
    jimpModule = null
  }
  return jimpModule
}

/** 任意可解码图片 → JPEG（GIF 取第一帧，透明铺白底）。失败返回 null。 */
async function toJpeg(bytes: Buffer, quality: number): Promise<Buffer | null> {
  const mod = loadJimp()
  const Jimp = mod?.Jimp ?? mod?.default ?? mod
  if (typeof Jimp?.read !== 'function') return null
  try {
    const image = await Jimp.read(bytes)
    const work = typeof image.clone === 'function' ? image.clone() : image
    // PNG/GIF 的透明通道转 JPEG 会变黑底，先铺白
    if (typeof work.background === 'function') {
      try {
        work.background(0xffffffff)
      } catch {}
    }
    const out = Buffer.from(await work.getBuffer('image/jpeg', { quality }))
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

/**
 * 把请求体里不被允许的图片格式统一转成 JPEG。
 * 直接在 `data.messages` 上原地改写，返回值只用于日志。
 */
export async function normalizeImageFormats(
  data: any,
  options: FormatOptions,
): Promise<FormatResult> {
  const result: FormatResult = { converted: 0, kept: 0, placeholder: 0, skipped: 0, savedBytes: 0 }
  const messages = Array.isArray(data?.messages) ? data.messages : []
  if (messages.length === 0) return result

  const allow = normalizeAllow(options.allow)
  if (allow.size === 0) return result

  const roles = options.roles && options.roles.length > 0 ? new Set(options.roles.map(String)) : null

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (roles && !roles.has(String(message.role))) continue
    if (!Array.isArray(message.content)) continue

    for (let index = 0; index < message.content.length; index++) {
      const part = message.content[index]
      if (!isImagePart(part)) continue

      const url = readUrl(part)
      if (!url) {
        result.skipped++
        continue
      }
      const match = DATA_URL.exec(url)
      if (!match) {
        // 已经是 http(s) 地址：不下载、不转换
        result.skipped++
        continue
      }

      const mime = match[1].toLowerCase()
      const subtype = normalizeSubtype(mime)
      if (!subtype) {
        result.skipped++
        continue
      }
      if (allow.has(subtype)) {
        result.skipped++
        continue
      }

      const base64 = match[2].replace(/\s+/g, '')
      const rawBytes = Math.floor((base64.length * 3) / 4)
      if (rawBytes > options.maxBytes) {
        result.kept++
        continue
      }

      const key = `${options.quality}|${createHash('sha256').update(base64).digest('hex')}`
      let dataUrl = cacheGet(key)
      if (!dataUrl) {
        const converted = await toJpeg(Buffer.from(base64, 'base64'), options.quality)
        if (converted) {
          dataUrl = `data:image/jpeg;base64,${converted.toString('base64')}`
          cacheSet(key, dataUrl)
        }
      }

      if (dataUrl) {
        writeUrl(part, dataUrl)
        result.converted++
        result.savedBytes += url.length - dataUrl.length
        continue
      }

      if (options.unsupported === 'placeholder') {
        message.content[index] = {
          type: 'text',
          text: `（这里原本有一张 ${mime} 图片，当前模型不支持该格式，已省略）`,
        }
        result.placeholder++
      } else {
        result.kept++
      }
    }
  }

  return result
}
