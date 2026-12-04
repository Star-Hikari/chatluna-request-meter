// 链路测试：模拟 ModelRequester.post，验证告警/拦截
// 运行：node test/meter.test.cjs
const assert = require('node:assert')
const { apply, getLastEstimate, getStats } = require('../lib/index.js')
// 先加载根模块，解开 chatluna 内部的循环依赖（真实 Koishi 运行时已加载）
require('koishi-plugin-chatluna')
const { ModelRequester } = require('koishi-plugin-chatluna/llm-core/platform/api')
const { ChatLunaErrorCode } = require('koishi-plugin-chatluna/utils/error')

function makeCtx(logs, storage, chatluna) {
  const push = (level) => (...args) => logs.push([level, args.map(String).join(' ')])
  return {
    chatluna,
    logger: () => ({ debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }),
    on: () => {},
    inject: (names, callback) => {
      if (storage && names.includes('chatluna_storage')) callback({ chatluna_storage: storage })
    },
  }
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function makeRequester(calls, uploads) {
  const req = Object.create(ModelRequester.prototype)
  req._plugin = {
    fetch: async (url, init) => {
      if (uploads && String(url).includes('/files')) {
        uploads.push(String(url))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: `file-api-${uploads.length}`,
            bytes: 100,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          }),
        }
      }
      calls.push({ url, body: init?.body })
      return { ok: true, status: 200, text: async () => '' }
    },
  }
  req._configPool = { getConfig: () => ({ value: { apiKey: 'sk-test', apiEndpoint: 'https://example.invalid/v1' } }) }
  return req
}

function bodyWith(images, bytesEach) {
  const url = 'data:image/jpeg;base64,' + 'A'.repeat(Math.floor(bytesEach / 3) * 4)
  const messages = []
  for (let i = 0; i < images; i++) {
    messages.push({ role: 'user', content: [{ type: 'image_url', image_url: { url } }] })
    messages.push({ role: 'assistant', content: 'ok' })
  }
  return { model: 'deepseek-flash', messages }
}

const MiB = 1024 * 1024

;(async () => {
  const logs = []
  const calls = []
  const ctx = makeCtx(logs)
  apply(ctx, {
    enabled: true, warnMiB: 24, errorMiB: 38, abortMiB: 45,
    abortEnabled: false, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0,
  })

  const req = makeRequester(calls)

  // 1) 30MiB：应 warn，不拦截
  await req.post('chat/completions', bodyWith(2, 11 * MiB), {})
  assert.strictEqual(calls.length, 1, '应发出请求')
  assert.ok(logs.some(([l]) => l === 'warn'), '应产生 warn')
  assert.ok(!logs.some(([l]) => l === 'error'), '不应产生 error')
  console.log('case1 30MiB -> warn OK')

  // 2) 45MiB：应 error
  logs.length = 0
  await req.post('chat/completions', bodyWith(3, 12 * MiB), {})
  assert.ok(logs.some(([l]) => l === 'error'), '应产生 error')
  console.log('case2 48MiB -> error OK')

  // 3) 打开拦截后超限：应抛错且不调用 fetch
  logs.length = 0
  calls.length = 0
  apply(ctx, {
    enabled: true, warnMiB: 1, errorMiB: 2, abortMiB: 10,
    abortEnabled: true, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0,
  })
  let thrown
  try {
    await req.post('chat/completions', bodyWith(1, 12 * MiB), {})
  } catch (e) {
    thrown = e
  }
  assert.ok(thrown, '超限应抛错')
  assert.strictEqual(thrown.errorCode, ChatLunaErrorCode.ABORTED, '错误码应为 ABORTED')
  assert.strictEqual(calls.length, 0, '拦截后不应发送请求')
  console.log('case3 abort -> blocked OK, code =', thrown.errorCode)

  // 4) 非 chat 请求在 onlyChat 下应被忽略
  logs.length = 0
  await req.post('embeddings', bodyWith(1, 30 * MiB), {})
  assert.ok(!logs.some(([l]) => l === 'warn' || l === 'error'), 'embeddings 不应告警')
  console.log('case4 embeddings ignored OK')

  // 5) offload：post 发出的 body 里是公网 URL
  logs.length = 0
  calls.length = 0
  const storage = {
    createTempFile: async (buffer, filename) => ({ url: 'https://cdn.example.com/' + filename }),
  }
  apply(makeCtx(logs, storage), {
    enabled: true, warnMiB: 1024, errorMiB: 1024, abortMiB: 1024,
    abortEnabled: false, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0,
    imageMode: 'offload', offloadMinKb: 0, offloadMaxPerRequest: 8,
    offloadTtlHours: 720, offloadPlatforms: ['deepseek'], offloadAllowLoopback: false,
  })
  await req.post('chat/completions', bodyWith(1, 100 * 1024), {})
  const sent = JSON.parse(calls[0].body)
  const sentUrl = sent.messages[0].content[0].image_url.url
  assert.ok(sentUrl.startsWith('https://cdn.example.com/'), '应替换为公网 URL')
  assert.ok(!calls[0].body.includes('data:image'), 'body 不应再含 base64')
  console.log('case5 offload -> body has URL OK')

  // 6) files：post 发出的 body 里是 file_id，且第二轮复用映射
  logs.length = 0
  calls.length = 0
  const uploads = []
  const filesReq = makeRequester(calls, uploads)
  apply(makeCtx(logs), {
    enabled: true, warnMiB: 1024, errorMiB: 1024, abortMiB: 1024,
    abortEnabled: false, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0,
    imageMode: 'files', filesTtlDays: 30, filesMaxPerRequest: 8, filesMinKb: 0,
    filesRoles: ['user', 'tool'], filesPlatforms: ['deepseek'],
    filesAccountScoped: true, filesUploadConcurrency: 2,
  })
  await filesReq.post('chat/completions', bodyWith(1, 100 * 1024), {})
  const first = JSON.parse(calls[0].body)
  assert.strictEqual(first.messages[0].content[0].type, 'file')
  assert.ok(String(first.messages[0].content[0].file_id).startsWith('file-api-'))
  assert.ok(!calls[0].body.includes('data:image'), 'files 模式 body 不应含 base64')
  assert.strictEqual(uploads.length, 1, '首轮应上传一次')

  await filesReq.post('chat/completions', bodyWith(1, 100 * 1024), {})
  assert.strictEqual(uploads.length, 1, '第二轮应复用映射，不重复上传')
  console.log('case6 files -> file_id + reuse OK')

  // 7) autoCompress：超过 abortMiB 的 80% 后 warn，并在本次响应后排程压缩
  logs.length = 0
  calls.length = 0
  const compressCalls = []
  const autoConversation = {
    id: 'conv-auto',
    title: '自动压缩会话',
    bindingKey: 'binding-auto',
    status: 'active',
  }
  const autoChatluna = {
    conversation: {
      getConversation: async (id) => (id === autoConversation.id ? autoConversation : null),
      getManagedConstraintByBindingKey: async () => ({ lockConversation: false }),
    },
    conversationRuntime: {
      compressConversation: async (conversation, force) => {
        compressCalls.push({ conversation, force })
        return { compressed: true, inputTokens: 1000, outputTokens: 200, reducedTokens: 800, reducedPercent: 80 }
      },
    },
  }
  apply(makeCtx(logs, undefined, autoChatluna), {
    enabled: true, warnMiB: 1024, errorMiB: 1024, abortMiB: 1,
    abortEnabled: false, autoCompress: true, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0, imageMode: 'inline', imageFormatMode: 'off',
  })
  const autoBody = bodyWith(1, 1 * MiB)
  autoBody.prompt_cache_key = autoConversation.id
  await req.post('chat/completions', autoBody, {})
  await wait()
  assert.strictEqual(calls.length, 1, '原请求仍应发出')
  assert.strictEqual(compressCalls.length, 1, '应触发一次自动压缩')
  assert.strictEqual(compressCalls[0].conversation.id, autoConversation.id)
  assert.strictEqual(compressCalls[0].force, true, '应与 chatluna.compress 一样强制压缩')
  assert.ok(
    logs.some(([level, text]) => level === 'warn' && text.includes('自动压缩线')),
    '应打印自动压缩 warn',
  )
  assert.ok(
    logs.some(([level, text]) => level === 'info' && text.includes('自动压缩完成')),
    '压缩完成应有 info',
  )
  console.log('case7 autoCompress -> warn + background compress OK')

  // 冷却期内同一会话不再重复压缩
  logs.length = 0
  await req.post('chat/completions', autoBody, {})
  await wait()
  assert.strictEqual(compressCalls.length, 1, '冷却期内不应再次压缩')
  console.log('case8 autoCompress cooldown OK')

  // 默认关闭：同样体积不压缩
  logs.length = 0
  calls.length = 0
  const offCalls = []
  const offChatluna = {
    conversation: autoChatluna.conversation,
    conversationRuntime: {
      compressConversation: async (conversation, force) => {
        offCalls.push({ conversation, force })
        return { compressed: true }
      },
    },
  }
  apply(makeCtx(logs, undefined, offChatluna), {
    enabled: true, warnMiB: 1024, errorMiB: 1024, abortMiB: 1,
    abortEnabled: false, autoCompress: false, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0, imageMode: 'inline', imageFormatMode: 'off',
  })
  await req.post('chat/completions', autoBody, {})
  await wait()
  assert.strictEqual(offCalls.length, 0, '默认关闭时不应压缩')
  console.log('case9 autoCompress off by default OK')

  // 无法识别会话 ID 时只告警一次，不猜会话
  logs.length = 0
  apply(makeCtx(logs, undefined, offChatluna), {
    enabled: true, warnMiB: 1024, errorMiB: 1024, abortMiB: 1,
    abortEnabled: false, autoCompress: true, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0, imageMode: 'inline', imageFormatMode: 'off',
  })
  await req.post('chat/completions', bodyWith(1, 1 * MiB), {})
  await wait()
  assert.ok(
    logs.some(([level, text]) => level === 'warn' && text.includes('无法识别当前会话 ID')),
    '缺少会话 ID 时应告警',
  )
  assert.strictEqual(offCalls.length, 0, '不应猜测会话')
  console.log('case10 autoCompress without conversation id OK')

  // onlyChat=false 时，自动压缩仍只对对话请求生效
  logs.length = 0
  const beforeNonChat = offCalls.length
  apply(makeCtx(logs, undefined, offChatluna), {
    enabled: true, warnMiB: 1024, errorMiB: 1024, abortMiB: 1,
    abortEnabled: false, autoCompress: true, logEveryRequest: false, onlyChat: false,
    breakdownTop: 3, cooldownSeconds: 0, imageMode: 'inline', imageFormatMode: 'off',
  })
  await req.post('embeddings', autoBody, {})
  await wait()
  assert.strictEqual(offCalls.length, beforeNonChat, '非对话请求不应触发自动压缩')
  console.log('case11 autoCompress chat-only guard OK')

  // Claude：/v1/messages 在 onlyChat=true 下也应观测
  apply(makeCtx(logs, undefined, offChatluna), {
    enabled: true, warnMiB: 1, errorMiB: 1024, abortMiB: 1024,
    abortEnabled: false, autoCompress: false, logEveryRequest: false, onlyChat: true,
    breakdownTop: 3, cooldownSeconds: 0, imageMode: 'inline', imageFormatMode: 'off',
  })
  logs.length = 0
  calls.length = 0
  const claudeBody = {
    model: 'claude-3',
    max_tokens: 100,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'C'.repeat(2 * MiB) }] }],
  }
  await req.post('messages', claudeBody, {})
  assert.strictEqual(calls.length, 1, 'Claude 请求应发出')
  assert.ok(
    logs.some(([level, text]) => level === 'warn' && text.includes('model claude-3')),
    'Claude URL 应被 onlyChat 匹配',
  )
  console.log('case12 Claude /messages URL OK')

  // Ollama：/api/chat 在 onlyChat=true 下也应观测
  logs.length = 0
  calls.length = 0
  const ollamaBody = {
    model: 'llama3',
    messages: [
      { role: 'user', content: 'O'.repeat(2 * MiB), images: ['A'.repeat(100 * 1024)] },
    ],
  }
  await req.post('http://127.0.0.1:11434/api/chat', ollamaBody, {})
  assert.strictEqual(calls.length, 1, 'Ollama 请求应发出')
  assert.ok(
    logs.some(([level, text]) => level === 'warn' && text.includes('model llama3')),
    'Ollama URL 应被 onlyChat 匹配',
  )
  assert.strictEqual(getLastEstimate().inlineImages, 1, 'Ollama images 应被统计')
  console.log('case13 Ollama /api/chat URL OK')

  const last = getLastEstimate()
  const stats = getStats()
  assert.ok(last && last.bytes > 0)
  assert.ok(stats.requests >= 3)
  console.log('stats:', JSON.stringify(stats))
  console.log('OK: 链路测试全部通过')
})().catch((e) => {
  console.error('FAILED:', e)
  process.exit(1)
})