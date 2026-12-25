/**
 * 核心逻辑测试 —— 直接跑，不要用 node --test <目录>（沙箱会 spawn EPERM）
 *   node test/core.test.mjs
 */

import assert from 'node:assert/strict'
import { stepsOf, usageOf, sumUntil, avgOfLast, costOf, readConfig, normalizeModel, priceFor, tierAt, derivePricesFromAmountCsv, readPricing, BUILTIN_PRICING, logModel } from '../index.js'

let pass = 0
let fail = 0
const ok = (name, fn) => {
  try {
    fn()
    pass++
    console.log('  ✓ ' + name)
  } catch (e) {
    fail++
    console.log('  ✗ ' + name + '\n      ' + String((e && e.message) || e))
  }
}

/* 造一个跟宿主同形状的 session.log */
function fakeSession(rows) {
  const log = {}
  let seq = 1
  for (const r of rows) {
    log[seq] = {
      seq,
      type: 'assistant/message',
      data: {
        turn: r.turn === undefined ? 1 : r.turn,
        usage: r.usage,
      },
    }
    seq++
  }
  return { log }
}

console.log('\n[usageOf]')
ok('正常五个字段', () => {
  const u = usageOf({
    inputTokens: 11894,
    outputTokens: 166,
    cacheReadTokens: 512,
    cacheWriteTokens: 0,
    totalTokens: 12572,
  })
  assert.equal(u.input, 11894)
  assert.equal(u.output, 166)
  assert.equal(u.cacheRead, 512)
  assert.equal(u.total, 12572)
})
ok('没有 total 时用三项相加', () => {
  const u = usageOf({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 })
  assert.equal(u.total, 15)
})
ok('全空 → null，不编 0', () => {
  assert.equal(usageOf({}), null)
  assert.equal(usageOf(null), null)
  assert.equal(usageOf({ inputTokens: 0, outputTokens: 0 }), null)
})
ok('snake_case 也认', () => {
  const u = usageOf({ input_tokens: 5, output_tokens: 1, cache_read_tokens: 2 })
  assert.equal(u.total, 8)
})
ok('cacheWrite 非零：算进总 Token（四个桶不重叠）', () => {
  // 2026-11-14 第二轮评审要求把这条口径钉住：inputTokens 是"没命中缓存"的那部分，
  // cacheRead / cacheWrite 是另外两个桶（见 dsh-token-meter 的 usageTokens()）。
  const u = usageOf({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 25 })
  assert.equal(u.cacheWrite, 25)
  assert.equal(u.total, 175)
})

console.log('\n[stepsOf]')
ok('只收 assistant/message，按 seq 升序', () => {
  const s = {
    log: {
      3: { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 30, totalTokens: 30 } } },
      1: { seq: 1, type: 'user/message', data: {} },
      2: { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 20, totalTokens: 20 } } },
    },
  }
  const rows = stepsOf(s)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].seq, 2)
  assert.equal(rows[1].seq, 3)
})
ok('没有 usage 的消息跳过', () => {
  const s = {
    log: {
      1: { seq: 1, type: 'assistant/message', data: {} },
      2: { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 9, totalTokens: 9 } } },
    },
  }
  assert.equal(stepsOf(s).length, 1)
})
ok('读到这一步是谁答的（message.source）', () => {
  const s2 = {
    log: {
      1: {
        seq: 1,
        type: 'assistant/message',
        data: {
          usage: { inputTokens: 10, totalTokens: 10 },
          message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } },
        },
      },
    },
  }
  const rows = stepsOf(s2)
  assert.equal(rows[0].model, 'deepseek-flash')
  assert.equal(rows[0].provider, 'deepseek-account')
})
ok('没有 source 就是空字符串，不编模型名', () => {
  const s2 = { log: { 1: { seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 10, totalTokens: 10 } } } } }
  assert.equal(stepsOf(s2)[0].model, '')
})
ok('空 session / 坏 log → 空数组，不抛', () => {
  assert.deepEqual(stepsOf(null), [])
  assert.deepEqual(stepsOf({}), [])
  assert.deepEqual(stepsOf({ log: null }), [])
})

console.log('\n[logModel]')
ok('每条消息带 source 时直接认', () => {
  const s2 = { log: { 1: { data: { message: { source: { model: 'deepseek-flash' } } } } } }
  assert.equal(logModel(s2), 'deepseek-flash')
})
ok('message 被摘掉时，退到 request/header 的 config（内存日志就是这样）', () => {
  const s2 = {
    log: {
      1: { data: { usage: { inputTokens: 10 } } },
      2: { data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash' } }, reason: 'x' } },
    },
  }
  assert.equal(logModel(s2), 'deepseek-flash')
})
ok('什么都没有 → null，不编', () => {
  assert.equal(logModel({ log: { 1: { data: {} } } }), null)
  assert.equal(logModel(null), null)
})

console.log('\n[sumUntil]')
const session = fakeSession([
  { usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, totalTokens: 1100 } },
  { usage: { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 8000, totalTokens: 10100 } },
  { usage: { inputTokens: 3000, outputTokens: 100, cacheReadTokens: 18000, totalTokens: 21100 } },
])
const steps = stepsOf(session)

ok('累计三项', () => {
  const s = sumUntil(steps, 999)
  assert.equal(s.steps, 3)
  assert.equal(s.input, 6000)
  assert.equal(s.output, 300)
  assert.equal(s.cacheRead, 26000)
  assert.equal(s.total, 32300)
})
ok('只算到指定 seq', () => {
  const s = sumUntil(steps, 2)
  assert.equal(s.steps, 2)
  assert.equal(s.total, 1100 + 10100)
  assert.equal(s.last.seq, 2)
})
ok('缓存占比 = 缓存读 / (输入+缓存读)', () => {
  const s = sumUntil(steps, 3)
  assert.equal(s.cacheRatio, 26000 / 32000)
})
ok('干活占比 = 输出 / 总量；税 = 1 - 干活', () => {
  const s = sumUntil(steps, 3)
  assert.equal(s.workRatio, 300 / 32300)
  assert.ok(Math.abs(s.taxRatio + s.workRatio - 1) < 1e-12)
})
ok('空 → 全 0 且 last 为 null，不抛', () => {
  const s = sumUntil([], 5)
  assert.equal(s.steps, 0)
  assert.equal(s.total, 0)
  assert.equal(s.last, null)
  assert.equal(s.cacheRatio, 0)
})

console.log('\n[avgOfLast]')
ok('取最后 2 步平均', () => {
  assert.equal(avgOfLast(steps, 2), Math.round((10100 + 21100) / 2))
})
ok('n 大于总步数 → 全平均', () => {
  assert.equal(avgOfLast(steps, 50), Math.round(32300 / 3))
})
ok('空 → 0', () => {
  assert.equal(avgOfLast([], 10), 0)
})

console.log('\n[costOf]')
const sum = sumUntil(steps, 3)
const PRICE = { input: 1.03537, cacheRead: 0.0205337, output: 4.18018, unit: 1000000 }
ok('按三项单价算', () => {
  const expect = (6000 * 1.03537 + 26000 * 0.0205337 + 300 * 4.18018) / 1e6
  // costOf 保留 6 位小数（¥0.000001 粒度），所以按 1e-6 比
  assert.ok(Math.abs(costOf(sum, PRICE) - expect) < 1e-6, '得到 ' + costOf(sum, PRICE) + ' 期望 ' + expect)
})
ok('没有价 → null（不猜钱）', () => {
  assert.equal(costOf(sum, null), null)
  assert.equal(costOf(sum, { input: 0, cacheRead: 0, output: 0 }), null)
})
ok('cacheWrite 没单独报价 → 按输入价算（写缓存＝没命中）', () => {
  const s = { input: 100, output: 10, cacheRead: 40, cacheWrite: 25, total: 175 }
  const price = { unit: 1000000, input: 1, cacheRead: 0.1, output: 2 }
  const expect = (100 * 1 + 40 * 0.1 + 10 * 2 + 25 * 1) / 1e6
  assert.ok(Math.abs(costOf(s, price) - expect) < 1e-6, '得到 ' + costOf(s, price) + ' 期望 ' + expect)
})
ok('cacheWrite 有单独报价 → 用它（有些供应商写缓存更贵）', () => {
  const s = { input: 100, output: 10, cacheRead: 40, cacheWrite: 25, total: 175 }
  const price = { unit: 1000000, input: 1, cacheRead: 0.1, output: 2, cacheWrite: 1.25 }
  const expect = (100 * 1 + 40 * 0.1 + 10 * 2 + 25 * 1.25) / 1e6
  assert.ok(Math.abs(costOf(s, price) - expect) < 1e-6, '得到 ' + costOf(s, price) + ' 期望 ' + expect)
})

console.log('\n[normalizeModel / priceFor]')
ok('内置表里是官方两档，默认取峰时', () => {
  const p = priceFor('deepseek-flash', BUILTIN_PRICING)
  assert.ok(p, '应当能查到')
  assert.equal(p.tier, 'peak')
  assert.equal(p.input, 2)
  assert.equal(p.cacheRead, 0.04)
  assert.equal(p.output, 8)
})
ok('要谷时给谷时（正好一半）', () => {
  const p = priceFor('deepseek-flash', BUILTIN_PRICING, 'offpeak')
  assert.equal(p.tier, 'offpeak')
  assert.equal(p.input, 1)
  assert.equal(p.cacheRead, 0.02)
  assert.equal(p.output, 4)
  const peak = priceFor('deepseek-flash', BUILTIN_PRICING, 'peak')
  assert.equal(p.input, peak.input / 2)
})
ok('两档都带出来，卡片能同时显示', () => {
  const p = priceFor('deepseek-flash', BUILTIN_PRICING)
  assert.ok(p.peak && p.offpeak)
  assert.equal(p.peak.output, 8)
  assert.equal(p.offpeak.output, 4)
})
ok('大小写／版本后缀都认', () => {
  assert.ok(priceFor('DeepSeek-Flash', BUILTIN_PRICING))
  assert.ok(priceFor('deepseek-flash-1017', BUILTIN_PRICING))
})
ok('查不到的模型 → null，不硬套一个价', () => {
  assert.equal(priceFor('kimi-k2', BUILTIN_PRICING), null)
  assert.equal(priceFor('', BUILTIN_PRICING), null)
  assert.equal(priceFor(null, BUILTIN_PRICING), null)
})

console.log('\n[tierAt]')
ok('工作日峰时窗口算峰', () => {
  // 2026-11-02 是周一
  assert.equal(tierAt(Date.UTC(2026, 10, 2, 2, 0)), 'peak')   // 01-04 内
  assert.equal(tierAt(Date.UTC(2026, 10, 2, 7, 0)), 'peak')   // 06-10 内
})
ok('工作日非窗口算谷', () => {
  assert.equal(tierAt(Date.UTC(2026, 10, 2, 0, 30)), 'offpeak')
  assert.equal(tierAt(Date.UTC(2026, 10, 2, 5, 0)), 'offpeak')
  assert.equal(tierAt(Date.UTC(2026, 10, 2, 12, 0)), 'offpeak')
  assert.equal(tierAt(Date.UTC(2026, 10, 2, 23, 0)), 'offpeak')
})
ok('周末全天算谷', () => {
  assert.equal(tierAt(Date.UTC(2026, 10, 1, 2, 0)), 'offpeak') // 周日
  assert.equal(tierAt(Date.UTC(2026, 10, 7, 7, 0)), 'offpeak') // 周六
})
ok('没有时间戳 → 峰时（宁高不低）', () => {
  assert.equal(tierAt(null), 'peak')
  assert.equal(tierAt(undefined), 'peak')
  assert.equal(tierAt(0), 'peak')
})

console.log('\n[derivePricesFromAmountCsv]')
const HDR = 'user_id,start_time_iso,end_time_iso,model,name,api_key_name,api_key,type,price,amount'
const R = (type, price, amount) =>
  'u,2026-11-01T00:00:00+08:00,2026-11-02T00:00:00+08:00,deepseek-flash,deepseek-flash,k,,' + type + ',' + price + ',' + amount
const CSV = [
  HDR,
  R('request_count', '', 10),
  R('input_cache_hit_tokens', '0.00000004', 500000),   // 峰
  R('input_cache_hit_tokens', '0.00000002', 1000000),  // 谷
  R('input_cache_miss_tokens', '0.000002', 1000000),   // 峰
  R('input_cache_miss_tokens', '0.000001', 2000000),   // 谷
  R('output_tokens', '0.000008', 200000),              // 峰
  R('output_tokens', '0.000004', 500000),              // 谷
].join('\n')
ok('折出两档，不取均价', () => {
  const d = derivePricesFromAmountCsv(CSV)
  const m = d.models['deepseek-flash']
  assert.ok(m, '应当认得出来模型')
  assert.deepEqual(m.peak, { input: 2, cacheRead: 0.04, output: 8 })
  assert.deepEqual(m.offpeak, { input: 1, cacheRead: 0.02, output: 4 })
  assert.equal(d.tiersUsed, 2)
})
ok('只出现一个价时两档相同（不编一个谷价）', () => {
  const one = [HDR, R('output_tokens', '0.000004', 100)].join('\n')
  const m = derivePricesFromAmountCsv(one).models['deepseek-flash']
  assert.equal(m.peak.output, m.offpeak.output)
})
ok('合计花费对得上 price×amount', () => {
  const d = derivePricesFromAmountCsv(CSV)
  const expect =
    0.00000004 * 500000 + 0.00000002 * 1000000 +
    0.000002 * 1000000 + 0.000001 * 2000000 +
    0.000008 * 200000 + 0.000004 * 500000
  assert.ok(Math.abs(d.totalCost - expect) < 1e-6, '得到 ' + d.totalCost + ' 期望 ' + expect)
})
ok('空 CSV / 缺列 → 空模型表，不抛', () => {
  assert.deepEqual(derivePricesFromAmountCsv('').models, {})
  assert.deepEqual(derivePricesFromAmountCsv('a,b\n1,2').models, {})
})

console.log('\n[readConfig]')
ok('没配置文件也能返回完整默认值', () => {
  const c = readConfig()
  assert.equal(typeof c.showBar, 'boolean')
  assert.ok(['auto', 'manual', 'off'].includes(c.priceMode))
  assert.equal(typeof c.manual.input, 'number')
})
ok('默认是自动算钱', () => {
  assert.equal(readConfig().priceMode, 'auto')
})

console.log('\n[readPricing]')
ok('没存过价目表就用内置的', () => {
  const p = readPricing()
  assert.ok(p.models && Object.keys(p.models).length)
})

console.log('\n' + (fail ? '❌ ' : '✅ ') + 'pass ' + pass + ' / fail ' + fail + '\n')
process.exit(fail ? 1 : 0)
