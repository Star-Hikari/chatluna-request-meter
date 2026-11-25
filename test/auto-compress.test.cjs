// 自动压缩调度测试：阈值 / warn / 锁 / 冷却 / 失败隔离 / 会话 ID 提取
// 运行：node test/auto-compress.test.cjs
const assert = require('node:assert')
const {
  AUTO_COMPRESS_COOLDOWN_MS,
  AUTO_COMPRESS_RATIO,
  AutoCompressor,
  autoCompressThresholdBytes,
  conversationIdFromBody,
  conversationIdFromOptions,
} = require('../lib/index.js')

const MiB = 1024 * 1024

function makeLogger(logs) {
  const push = (level) => (...args) => logs.push([level, args.map(String).join(' ')])
  return { info: push('info'), warn: push('warn') }
}

function makeHarness(over = {}) {
  const logs = []
  const tasks = []
  const calls = []
  let now = 1_000_000
  const conversation = over.conversation === undefined
    ? { id: 'conv-1', title: '测试会话', bindingKey: 'binding-1' }
    : over.conversation

  const compressor = new AutoCompressor(
    {
      logger: makeLogger(logs),
      getConversation: async (id) => (conversation?.id === id ? conversation : null),
      isLocked: async () => over.locked === true,
      compress: async (target) => {
        calls.push(target)
        if (over.compressError) throw over.compressError
        return over.compressResult ?? {
          compressed: true,
          inputTokens: 1000,
          outputTokens: 200,
          reducedTokens: 800,
          reducedPercent: 80,
        }
      },
    },
    {
      abortMiB: 1,
      cooldownMs: over.cooldownMs ?? 1000,
      now: () => now,
      schedule: (task) => tasks.push(task),
    },
  )

  return {
    compressor,
    logs,
    tasks,
    calls,
    advance(ms) {
      now += ms
    },
    async run(index = 0) {
      await tasks[index]()
    },
  }
}

;(async () => {
  // 阈值 = abortMiB × 80%
  assert.strictEqual(AUTO_COMPRESS_RATIO, 0.8)
  assert.strictEqual(autoCompressThresholdBytes(1), Math.floor(MiB * 0.8))
  assert.strictEqual(autoCompressThresholdBytes(45), 37_748_736)
  assert.strictEqual(autoCompressThresholdBytes(0), 0)
  assert.strictEqual(autoCompressThresholdBytes(Number.NaN), 0)
  console.log('threshold OK')

  // 会话 ID 提取：优先 id，其次 variables_hide / variables
  assert.strictEqual(conversationIdFromOptions({ id: 'a' }), 'a')
  assert.strictEqual(
    conversationIdFromOptions({ variables_hide: { built: { conversationId: 'b' } } }),
    'b',
  )
  assert.strictEqual(
    conversationIdFromOptions({ variables: { built: { conversationId: ' c ' } } }),
    'c',
  )
  assert.strictEqual(conversationIdFromOptions({}), undefined)
  assert.strictEqual(conversationIdFromBody({ prompt_cache_key: 'd' }), 'd')
  assert.strictEqual(conversationIdFromBody({ metadata: { conversationId: 'e' } }), undefined)
  assert.strictEqual(conversationIdFromBody({ conversation_id: 'f' }), undefined)
  assert.strictEqual(conversationIdFromBody({}), undefined)
  console.log('conversation id extraction OK')

  // 达标触发：一条 warn，并排程
  {
    const h = makeHarness()
    const threshold = autoCompressThresholdBytes(1)
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', threshold - 1), false)
    assert.strictEqual(h.tasks.length, 0)

    assert.strictEqual(h.compressor.maybeTrigger('conv-1', threshold), true)
    assert.strictEqual(h.tasks.length, 1)
    assert.strictEqual(h.logs.filter(([level]) => level === 'warn').length, 1)
    assert.ok(h.logs[0][1].includes('自动压缩线'), h.logs[0][1])

    // 正在跑时不重复排程
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', threshold), false)
    assert.strictEqual(h.tasks.length, 1)

    await h.run()
    assert.strictEqual(h.calls.length, 1)
    assert.ok(h.logs.some(([level, text]) => level === 'info' && text.includes('自动压缩完成')))

    // 冷却期内不再触发
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', threshold), false)
    h.advance(1001)
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', threshold), true)
    console.log('trigger/warn/cooldown OK')
  }

  // 锁定会话：跳过，不调用压缩
  {
    const h = makeHarness({ locked: true })
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', autoCompressThresholdBytes(1)), true)
    await h.run()
    assert.strictEqual(h.calls.length, 0)
    assert.ok(h.logs.some(([level, text]) => level === 'warn' && text.includes('已锁定')))
    console.log('locked conversation OK')
  }

  // 找不到会话：告警并跳过
  {
    const h = makeHarness()
    assert.strictEqual(h.compressor.maybeTrigger('missing', autoCompressThresholdBytes(1)), true)
    await h.run()
    assert.strictEqual(h.calls.length, 0)
    assert.ok(h.logs.some(([level, text]) => level === 'warn' && text.includes('找不到会话')))
    console.log('missing conversation OK')
  }

  // 压缩失败：warn 且释放 running（冷却后可再试）
  {
    const h = makeHarness({ compressError: new Error('boom') })
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', autoCompressThresholdBytes(1)), true)
    await h.run()
    assert.ok(h.logs.some(([level, text]) => level === 'warn' && text.includes('自动压缩失败')))
    h.advance(1001)
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', autoCompressThresholdBytes(1)), true)
    console.log('failure isolation OK')
  }

  // dispose 后不再执行
  {
    const h = makeHarness()
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', autoCompressThresholdBytes(1)), true)
    h.compressor.dispose()
    await h.run()
    assert.strictEqual(h.calls.length, 0)
    assert.strictEqual(h.compressor.maybeTrigger('conv-1', autoCompressThresholdBytes(1)), false)
    console.log('dispose OK')
  }

  // 配置默认关闭
  {
    const { Schema } = require('koishi')
    const plugin = require('../lib/index.js')
    const resolve = (value) => Schema.resolve(value, plugin.Config, { path: [] }, false)[0]
    assert.strictEqual(resolve({}).autoCompress, false)
    assert.strictEqual(resolve({ autoCompress: true }).autoCompress, true)
    console.log('config default OK')
  }

  assert.ok(AUTO_COMPRESS_COOLDOWN_MS > 0)
  console.log('OK: 自动压缩测试全部通过')
})().catch((error) => {
  console.error('FAILED:', error)
  process.exit(1)
})