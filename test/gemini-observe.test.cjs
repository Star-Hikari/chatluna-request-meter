// Gemini 观测链路测试：GeminiRequester._post -> ChatLunaPlugin.fetch
// 不联网：把 ChatLunaPlugin.prototype.fetch 换成 stub，验证包装层解析 body 并复用现有告警。
const assert = require('node:assert')
require('koishi-plugin-chatluna')
const { ChatLunaPlugin } = require('koishi-plugin-chatluna/services/chat')
const { ChatLunaErrorCode } = require('koishi-plugin-chatluna/utils/error')
const { apply, getLastEstimate, getStats } = require('../lib/index.js')

const MiB = 1024 * 1024
const GEMINI_URL = 'https://moyuu.cc/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse'

function makeCtx(logs) {
  const push = (level) => (...args) => logs.push([level, args.map(String).join(' ')])
  return {
    chatluna: {},
    logger: () => ({ debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }),
    on: () => {},
    inject: () => {},
  }
}

function geminiBody(bytes) {
  return {
    contents: [
      {
        role: 'user',
        parts: [
          { text: '描述这张图' },
          { inline_data: { mime_type: 'image/jpeg', data: 'A'.repeat(bytes) } },
        ],
      },
    ],
    generationConfig: { temperature: 0.2 },
  }
}

const baseConfig = {
  enabled: true,
  warnMiB: 1,
  errorMiB: 1024,
  abortMiB: 1024,
  abortEnabled: false,
  autoCompress: false,
  logEveryRequest: false,
  onlyChat: true,
  breakdownTop: 3,
  cooldownSeconds: 0,
  imageMode: 'inline',
  imageFormatMode: 'off',
}

;(async () => {
  // 先替换成不联网的 fetch，再 apply，让观测包装层捕获这个 stub
  const calls = []
  const originalFetch = ChatLunaPlugin.prototype.fetch
  ChatLunaPlugin.prototype.fetch = async function (info, init) {
    calls.push({ url: String(info), body: init?.body })
    return { ok: true, status: 200, text: async () => '' }
  }

  try {
    const logs = []
    apply(makeCtx(logs), baseConfig)
    const patchedFetch = ChatLunaPlugin.prototype.fetch
    const body = geminiBody(2 * MiB)
    const serialized = JSON.stringify(body)

    const before = getStats().requests
    await patchedFetch.call({}, GEMINI_URL, { body: serialized })

    assert.strictEqual(calls.length, 1, '原 fetch 仍应被调用')
    assert.strictEqual(calls[0].body, serialized, '请求体不应被改写')
    assert.strictEqual(getStats().requests, before + 1, '应记录一次请求')
    const estimate = getLastEstimate()
    assert.ok(estimate && estimate.bytes > 2 * MiB, '应测到 Gemini 请求体')
    assert.strictEqual(estimate.inlineImages, 1, '应识别 Gemini inline_data')
    assert.ok(
      logs.some(([level, text]) => level === 'warn' && text.includes('请求体超过 1MiB')),
      '应触发原有 warning',
    )
    assert.ok(
      logs.some(([level, text]) => level === 'warn' && text.includes('model gemini-3.8-flash')),
      '日志应带上 URL 中的模型名',
    )
    console.log('gemini fetch observe OK')

    // 非自定义出口请求不应被这个探测点重复计数
    const beforeChat = getStats().requests
    await patchedFetch.call({}, 'https://moyuu.cc/v1beta/chat/completions', { body: serialized })
    assert.strictEqual(getStats().requests, beforeChat, 'chat/completions 不应由 fetch 探测点计数')
    assert.strictEqual(calls.length, 2, '非自定义出口请求仍应放行')
    console.log('non-bypass passthrough OK')

    // Dify：_post -> ChatLunaPlugin.fetch('/chat-messages')
    const beforeDify = getStats().requests
    const difyBody = {
      query: 'D'.repeat(2 * MiB),
      response_mode: 'streaming',
      inputs: {},
      user: 'user-1',
    }
    await patchedFetch.call({}, 'https://api.dify.ai/v1/chat-messages', {
      body: JSON.stringify(difyBody),
    })
    assert.strictEqual(getStats().requests, beforeDify + 1, 'Dify 请求应被记录')
    assert.ok(
      logs.some(([level, text]) => level === 'warn' && text.includes('请求体超过 1MiB')),
      'Dify 请求应触发原 warning',
    )
    assert.strictEqual(calls.length, 3, 'Dify 请求应放行')
    console.log('dify fetch observe OK')

    // Spark：_post -> ChatLunaPlugin.fetch(spark-api-open...)
    const beforeSpark = getStats().requests
    const sparkBody = {
      model: 'spark-lite',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + 'A'.repeat(2 * MiB) } },
          ],
        },
      ],
    }
    await patchedFetch.call({}, 'https://spark-api-open.xf-yun.com/v1/chat/completions', {
      body: JSON.stringify(sparkBody),
    })
    assert.strictEqual(getStats().requests, beforeSpark + 1, 'Spark 请求应被记录')
    assert.strictEqual(getLastEstimate().inlineImages, 1, 'Spark 图片应被识别')
    assert.ok(
      logs.some(([level, text]) => level === 'warn' && text.includes('model spark-lite')),
      'Spark 日志应带上模型名',
    )
    assert.strictEqual(calls.length, 4, 'Spark 请求应放行')
    console.log('spark fetch observe OK')

    // 阻塞开关：超限时应在真正 fetch 前抛出 ChatLunaError
    apply(makeCtx(logs), {
      ...baseConfig,
      warnMiB: 1024,
      errorMiB: 1024,
      abortMiB: 1,
      abortEnabled: true,
    })
    const beforeAbort = calls.length
    let thrown
    try {
      await patchedFetch.call({}, GEMINI_URL, { body: serialized })
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown, '超限应抛错')
    assert.strictEqual(thrown.errorCode, ChatLunaErrorCode.ABORTED, '错误码应为 ABORTED')
    assert.strictEqual(calls.length, beforeAbort, '拦截后不应调用原 fetch')
    console.log('gemini abort before fetch OK')

    console.log('OK: fetch 出口观测测试全部通过')
  } finally {
    ChatLunaPlugin.prototype.fetch = originalFetch
  }
})().catch((error) => {
  console.error('FAILED:', error)
  process.exit(1)
})