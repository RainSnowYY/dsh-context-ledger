/**
 * 客户端冒烟：node test/client.smoke.mjs
 * 没有真 React、没有 DOM，但能挡下"点开就白屏""显示了 NaN""读不到当成 0"这类错。
 */
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const file = path.join(here, '..', 'client.js')
const code = fs.readFileSync(file, 'utf8')

let factory = null
let loadedId = ''
const comps = {}
const registered = []

let queue = []
const ReactStub = {
  createElement: (type, props, ...kids) => ({ type, props: props || {}, kids }),
  useState: (v) => [queue.length ? queue.shift() : v, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  Component: class Component {
    constructor(props) { this.props = props || {}; this.state = {} }
  },
}
const sandbox = {
  window: { __ModuleLoader__: { load: (o) => ((loadedId = o.id), (factory = o.factory)) } },
  console, setTimeout, clearTimeout,
  fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) }),
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: file })
if (!factory) throw new Error('没拿到 factory（__ModuleLoader__.load 没被调用）')

const slots = {
  inject: (n, cb) => { registered.push(n); cb() },
  register: (meta, comp) => {
    if (!meta || !meta.id) throw new Error('插槽没给 id：' + JSON.stringify(meta))
    registered.push(meta.name + '#' + meta.id)
    if (comp) comps[meta.name] = comp
  },
}
factory((n) => {
  if (n === 'react') return ReactStub
  throw new Error('意外的 require：' + n)
}).apply({ get: (k) => (k === 'slots' ? slots : null) })

const assert = (c, m) => { if (!c) throw new Error(m) }
const tail = comps['conversation.chat.turnTail']
const tab = comps['plugins.tab']
assert(tail, 'turnTail 没注册上')
assert(tab, 'plugins.tab 没注册上')
console.log('注册：', registered.join('  '))
assert(loadedId === 'dsh-context-ledger', 'loader id 不对：' + loadedId)

function walk(el, out = []) {
  if (!el || typeof el !== 'object') return out
  // Spark / Stat 是纯函数组件（不带 hook），展开它们才查得到里面的 polyline
  // 类组件（错误边界）：实例化后调 render
  if (typeof el.type === 'function' && el.type.prototype && el.type.prototype.render) {
    const inst = new el.type(el.props)
    inst.props = el.props
    if (!inst.state) inst.state = {}
    return walk(inst.render(), out)
  }
  const FLAT = ['Spark', 'Stat', 'ConfigPage']
  if (typeof el.type === 'function' && FLAT.indexOf(el.type.name) >= 0) {
    return walk(el.type(el.props), out)
  }
  out.push(el)
  ;(el.kids || []).forEach((k) => {
    if (Array.isArray(k)) k.forEach((x) => walk(x, out))
    else walk(k, out)
  })
  return out
}
function allText(el) {
  const parts = []
  const visit = (n) => {
    if (typeof n === 'string' || typeof n === 'number') { parts.push(String(n)); return }
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (typeof n.type === 'function' && n.type.prototype && n.type.prototype.render) {
      const inst = new n.type(n.props)
      inst.props = n.props
      if (!inst.state) inst.state = {}
      visit(inst.render())
      return
    }
    const FLAT = ['Spark', 'Stat', 'ConfigPage']
    if (typeof n.type === 'function' && FLAT.indexOf(n.type.name) >= 0) { visit(n.type(n.props)); return }
    ;(n.kids || []).forEach(visit)
  }
  visit(el)
  return parts.join(' · ')
}

/* 真实形状的数据（来自本机实测口径） */
const steps = []
for (let i = 1; i <= 40; i++) {
  const input = 6000 + i * 400
  const output = 150 + i
  const cacheRead = 12000 + i * 3000
  steps.push({
    seq: i * 2,
    turn: i,
    model: 'deepseek-flash',
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    total: input + output + cacheRead,
    tier: 'peak',
    cost: (input * 2 + cacheRead * 0.04 + output * 8) / 1e6,
  })
}

/* ---------- 1. 折叠态 ---------- */
const PRICE = {
  input: 2, cacheRead: 0.04, output: 8, tier: 'peak',
  peak: { input: 2, cacheRead: 0.04, output: 8 },
  offpeak: { input: 1, cacheRead: 0.02, output: 4 },
  unit: 1e6, currency: 'CNY', source: '官方两档',
}
const TALLY = { peak: 32, offpeak: 8, unknown: 0 }
const DATA = { ok: true, steps, price: PRICE, tally: TALLY, model: { provider: 'deepseek', model: 'deepseek-flash' }, modelsUsed: ['deepseek-flash'] }

queue = [DATA, false, { showBar: true }]
let el = tail({ sessionId: 'S1', seq: 80, turn: 40 })
let t = allText(el)
console.log('\n[折叠]', t.slice(0, 90))
assert(t.indexOf('账单') >= 0, '没有"账单"字样')
assert(t.indexOf('本步') >= 0 && t.indexOf('本场') >= 0, '缺本步/本场')
assert(!/NaN|undefined|null/.test(t), '出现 NaN/undefined/null：' + t)
assert(t.indexOf('▼') >= 0, '没有展开箭头')
assert(t.indexOf('¥') >= 0, '折叠行里也该有钱')
assert(t.indexOf('¥') < t.indexOf('本步'), '钱要排在"本步"前面，不许藏后面')
console.log('  折叠行带金额：', (t.match(/¥[\d.]+/) || [])[0])

/* ---------- 2. 展开态 + 填了单价 ---------- */
queue = [DATA, true, { showBar: true }]
el = tail({ sessionId: 'S1', seq: 80, turn: 40 })
t = allText(el)
console.log('[展开]', t.slice(0, 200))
assert(t.indexOf('这一步') >= 0, '缺"这一步"')
assert(t.indexOf('这一场') >= 0, '缺"这一场"')
assert(t.indexOf('干活占比') >= 0, '缺"干活占比"')
assert(t.indexOf('缓存重发') >= 0, '缺缓存说明')
assert(t.indexOf('峰 ¥2.00') >= 0, '缺峰时价')
assert(t.indexOf('谷 ¥1.00') >= 0, '缺谷时价')
assert(t.indexOf('峰时 32 步') >= 0, '缺峰谷步数统计')
assert(t.indexOf('¥') >= 0, '填了单价却没显示钱')
assert(!/NaN|undefined/.test(t), '出现 NaN/undefined：' + t)
const poly = walk(el).find((n) => n.type === 'polyline')
assert(poly, '没画曲线')
assert(poly.props.points.split(' ').length === 40, '曲线点数不对')
console.log('  曲线点数：', poly.props.points.split(' ').length, '｜金额出现：', t.match(/¥[\d.]+/g))

/* ---------- 3. 没填单价 ---------- */
// 真实形状：认不出模型时宿主给的 cost 全是 null
const noPriceSteps = steps.map((s) => ({ ...s, cost: null }))
// 内存日志里 message 被摘掉时，每一步的 model 会是空串
const noModelSteps = steps.map((s) => ({ ...s, cost: null, model: '' }))
queue = [{ ok: true, steps: noPriceSteps, price: null, tally: null, model: null }, true, { showBar: true }]
t = allText(tail({ sessionId: 'S1', seq: 80, turn: 40 }))
assert(t.indexOf('没价') >= 0, '认不出模型时该明说，实际：' + t.slice(0, 200))
assert(t.indexOf('¥') < 0, '没价却出现了钱')
console.log('[没价] 认不出模型就只给 token，不硬套一个价')

/* ---------- 4. 读不到（会话没 usage）---------- */
queue = [{ ok: true, steps: [], missing: true }, false, { showBar: true }]
t = allText(tail({ sessionId: 'NOPE', seq: 2, turn: 1 }))
console.log('[读不到]', t)
assert(t.indexOf('读不到') >= 0, '读不到时该明说')
assert(t.indexOf('0') < 0 || t.indexOf('本步 0') < 0, '读不到却显示 0')

/* ---------- 5. 关掉显示 ---------- */
queue = [{ ok: true, steps }, false, { showBar: false }]
assert(tail({ sessionId: 'S1', seq: 80, turn: 40 }) === null, 'showBar=false 时应当不渲染')

/* ---------- 6. 设置页 ---------- */
queue = [
  {
    config: { showBar: true, priceMode: 'auto', manual: { input: 0, cacheRead: 0, output: 0 } },
    pricing: { source: '账单折算', derivedAt: '2026-11-13', totalCost: 79.8338, models: { 'deepseek-flash': { input: 1.03537, cacheRead: 0.0205337, output: 4.18018 } } },
    file: 'C:/x/config.json',
    pricingFile: 'C:/x/pricing.json',
  },
  '', false, '',
]
const page = tab({})
// tab 返回 [错误边界(设置页)]，直接渲染里面的设置页，绕开边界这一层
const inner = (page.kids || []).find((k) => k && typeof k.type === 'function')
assert(inner, '设置页组件没挂上')
const pageEl = inner.type(inner.props)
const pt = allText(pageEl)
console.log('\n[设置页]', pt.slice(0, 140))
assert(pt.indexOf('账单 · 设置') >= 0, '设置页没画出来')
assert(pt.indexOf('价目表') >= 0, '缺价目表')
assert(pt.indexOf('deepseek-flash') >= 0, '价目表里没列出模型')
assert(pt.indexOf('从账单重新读') >= 0, '缺"从账单重新读"')
assert(pt.indexOf('自动') >= 0 && pt.indexOf('手动') >= 0, '缺计费模式选择')
assert(walk(pageEl).filter((n) => n.type === 'input').length >= 1, '缺路径输入框')

/* ---------- 7. 没价的三种情形，提示要分清 ---------- */
queue = [{ ok: true, steps: noModelSteps, price: null, tally: null, model: null, modelSource: 'none' }, true, { showBar: true }]
let t7 = allText(tail({ sessionId: 'S1', seq: 80, turn: 40 }))
assert(t7.indexOf('没读到模型名') >= 0, '应说明是日志里没有模型名：' + t7.slice(0, 200))
console.log('[没价·日志无模型] ok')

queue = [{ ok: true, steps: noModelSteps, price: null, tally: null, model: null, modelSource: 'log', fallbackModel: 'kimi-k2' }, true, { showBar: true }]
t7 = allText(tail({ sessionId: 'S1', seq: 80, turn: 40 }))
assert(t7.indexOf('价目表里没有它') >= 0, '应说明模型不在表里：' + t7.slice(0, 200))
assert(t7.indexOf('kimi-k2') >= 0, '应写出是哪个模型')
console.log('[没价·模型不在表] ok')

queue = [Object.assign({}, DATA, { modelSource: 'assumed', fallbackModel: 'deepseek-flash' }), true, { showBar: true }]
t7 = allText(tail({ sessionId: 'S1', seq: 80, turn: 40 }))
assert(t7.indexOf('唯一那个模型') >= 0, '猜的时候必须明说', { cause: null })
console.log('[按唯一模型算] 明确标注 ok')

console.log('\n✅ 前端冒烟全过：折叠/展开/无单价/读不到/关闭/设置页 六种状态都正常\n')
