// 图片格式兼容层测试：允许集 / 转码 / 体积上限 / 保留 vs 占位 / 角色 / 缓存
const assert = require('node:assert')
const { Jimp } = require('jimp')
const {
  normalizeImageFormats,
  normalizeSubtype,
  clearFormatCache,
  formatCacheStats,
} = require('../lib/index.js')

const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
// 只有 ftyp avif 头、没有可解码的像素：jimp 必然失败，用来测「转不动」分支
const FAKE_AVIF = Buffer.from('0000002066747970617669660000000061766966', 'hex')

function dataUrl(mime, bytes) {
  return `data:${mime};base64,${bytes.toString('base64')}`
}

function body(parts, role = 'user') {
  return { model: 'deepseek-flash', messages: [{ role, content: parts }] }
}

const BASE = {
  allow: ['jpeg', 'png', 'webp'],
  quality: 85,
  maxBytes: 16 * 1024 * 1024,
  unsupported: 'keep',
  roles: [],
}

async function makeImage(fmt) {
  const img = new Jimp({ width: 8, height: 8, color: 0x336699ff })
  return Buffer.from(await img.getBuffer(fmt))
}

;(async () => {
  // 1) 子类型归一化
  {
    assert.strictEqual(normalizeSubtype('IMAGE/JPG'), 'jpeg')
    assert.strictEqual(normalizeSubtype('image/jpeg'), 'jpeg')
    assert.strictEqual(normalizeSubtype(' png '), 'png')
    console.log('case1 subtype normalize OK')
  }

  // 2) 已允许的 JPEG / PNG / WebP 原样不动
  {
    const jpeg = await makeImage('image/jpeg')
    const png = await makeImage('image/png')
    const data = body([
      { type: 'image_url', image_url: { url: dataUrl('image/jpeg', jpeg) } },
      { type: 'image_url', image_url: { url: dataUrl('image/png', png) } },
      { type: 'image_url', image_url: { url: dataUrl('image/webp', Buffer.from('RIFF0000WEBP')) } },
    ])
    const result = await normalizeImageFormats(data, BASE)
    assert.strictEqual(result.converted, 0)
    assert.strictEqual(result.skipped, 3)
    assert.ok(data.messages[0].content[0].image_url.url.startsWith('data:image/jpeg'))
    console.log('case2 allowed formats untouched OK')
  }

  // 3) GIF 转成 JPEG（首帧）
  {
    clearFormatCache()
    const data = body([{ type: 'image_url', image_url: { url: dataUrl('image/gif', GIF_1PX) } }])
    const result = await normalizeImageFormats(data, BASE)
    assert.strictEqual(result.converted, 1)
    assert.ok(data.messages[0].content[0].image_url.url.startsWith('data:image/jpeg;base64,'))
    console.log('case3 gif converted to jpeg OK')
  }

  // 4) BMP 也能转
  {
    const bmp = await makeImage('image/bmp')
    const data = body([{ type: 'image_url', image_url: { url: dataUrl('image/bmp', bmp) } }])
    const result = await normalizeImageFormats(data, BASE)
    if (result.converted === 1) {
      assert.ok(data.messages[0].content[0].image_url.url.startsWith('data:image/jpeg;base64,'))
      console.log('case4 bmp converted to jpeg OK')
    } else {
      // 某些构建里 jimp 不带 bmp 解码器：应退化为「保留」
      assert.strictEqual(result.kept, 1)
      console.log('case4 bmp decode unavailable -> kept OK')
    }
  }

  // 5) 超过体积上限：不转，原样保留
  {
    const data = body([{ type: 'image_url', image_url: { url: dataUrl('image/gif', GIF_1PX) } }])
    const before = data.messages[0].content[0].image_url.url
    const result = await normalizeImageFormats(data, { ...BASE, maxBytes: 10 })
    assert.strictEqual(result.converted, 0)
    assert.strictEqual(result.kept, 1)
    assert.strictEqual(data.messages[0].content[0].image_url.url, before)
    console.log('case5 over-size kept OK')
  }

  // 6) 转不动 + keep：原样保留
  {
    const data = body([{ type: 'image_url', image_url: { url: dataUrl('image/avif', FAKE_AVIF) } }])
    const before = data.messages[0].content[0].image_url.url
    const result = await normalizeImageFormats(data, BASE)
    assert.strictEqual(result.kept, 1)
    assert.strictEqual(data.messages[0].content[0].image_url.url, before)
    console.log('case6 undecodable + keep OK')
  }

  // 7) 转不动 + placeholder：换成文字
  {
    const data = body([{ type: 'image_url', image_url: { url: dataUrl('image/avif', FAKE_AVIF) } }])
    const result = await normalizeImageFormats(data, { ...BASE, unsupported: 'placeholder' })
    assert.strictEqual(result.placeholder, 1)
    assert.strictEqual(data.messages[0].content[0].type, 'text')
    assert.ok(data.messages[0].content[0].text.includes('image/avif'))
    console.log('case7 undecodable + placeholder OK')
  }

  // 8) 角色过滤：未列出的角色不处理
  {
    const data = body([{ type: 'image_url', image_url: { url: dataUrl('image/gif', GIF_1PX) } }], 'assistant')
    const result = await normalizeImageFormats(data, { ...BASE, roles: ['user', 'tool'] })
    assert.strictEqual(result.converted, 0)
    assert.ok(data.messages[0].content[0].image_url.url.startsWith('data:image/gif'))
    console.log('case8 role filter OK')
  }

  // 9) 非 data URL 不动
  {
    const data = body([{ type: 'image_url', image_url: { url: 'https://example.com/a.gif' } }])
    const result = await normalizeImageFormats(data, BASE)
    assert.strictEqual(result.converted, 0)
    assert.strictEqual(result.skipped, 1)
    console.log('case9 remote url untouched OK')
  }

  // 10) 缓存：同一张图第二次直接命中
  {
    clearFormatCache()
    const makeData = () => body([{ type: 'image_url', image_url: { url: dataUrl('image/gif', GIF_1PX) } }])
    const first = await normalizeImageFormats(makeData(), BASE)
    const afterFirst = formatCacheStats()
    const second = await normalizeImageFormats(makeData(), BASE)
    const afterSecond = formatCacheStats()
    assert.strictEqual(first.converted, 1)
    assert.strictEqual(second.converted, 1)
    assert.strictEqual(afterFirst.entries, 1)
    assert.strictEqual(afterSecond.entries, 1)
    assert.ok(afterSecond.bytes > 0)
    clearFormatCache()
    assert.strictEqual(formatCacheStats().entries, 0)
    console.log('case10 cache hit + clear OK')
  }

  // 11) image_url 为字符串形式也能改写
  {
    clearFormatCache()
    const data = body([{ type: 'image_url', image_url: dataUrl('image/gif', GIF_1PX) }])
    const result = await normalizeImageFormats(data, BASE)
    assert.strictEqual(result.converted, 1)
    assert.strictEqual(typeof data.messages[0].content[0].image_url, 'string')
    assert.ok(data.messages[0].content[0].image_url.startsWith('data:image/jpeg;base64,'))
    console.log('case11 string image_url OK')
  }

  console.log('OK: 图片格式兼容层测试全部通过')
})().catch((e) => {
  console.error('FAILED:', e)
  process.exit(1)
})
