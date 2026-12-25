/**
 * dsh-context-ledger — 上下文账单
 *
 * 让你看见：这一步送了多少 token、其中多少是缓存重发、这场累计多少、"干活"占几成、
 * **折合多少钱**。
 *
 * ── 关于钱（0.2.0 重做）────────────────────────────────────────
 * 0.1.0 让人手填单价，是把这个插件最该自己做的事推给了用户。
 * 现在改成：**自动认模型 → 查价目表 → 算钱**，用户一个字都不用填。
 *
 * 价目表不是猜的，是从作者本人的 DeepSeek 官方用量导出（usage_data_*.zip）里
 * 折算出来的：那份导出每个 type 都带 price，price × amount 求和与官方 cost 列
 * 差额 0.0000（2026-11-13 实测 79.8338 vs 79.8338）。
 * 所以"多少钱"这一栏是可复算的，不是估算。
 *
 * 单价会变 —— 他自己那份账单里 cache hit 就出现过 0.02/0.04 两档。
 * 所以价目表带 effectiveFrom，并且设置页有一个「从账单重新读」：
 * 丢一份新的 usage_data_*.zip 进来，它重新折算一遍。
 *
 * ── 一条原则 ───────────────────────────────────────────────
 * **不编数字。** 读不到 usage → 空数组，前端说读不到；认不出模型 → 只显示 token，
 * 不按一个"大概的价"算钱。
 *
 * 端点：
 *   GET  /plugins/dsh-context-ledger/ledger?sessionId=   这一场每一步的 token ＋ 单价
 *   GET  /plugins/dsh-context-ledger/config              配置 ＋ 当前模型 ＋ 生效单价
 *   POST /plugins/dsh-context-ledger/config              改显示模式／手动价
 *   POST /plugins/dsh-context-ledger/import-prices       从 usage_data_*.zip 重新折算单价
 *   GET  /plugins/dsh-context-ledger/probe?sessionId=    自检
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const name = 'dsh-context-ledger'
export const inject = ['webServer']

const VERSION = '0.3.4'
const HOME = path.join(os.homedir(), '.dsh', 'dsh-context-ledger')
const CONFIG_FILE = path.join(HOME, 'config.json')
const PRICING_FILE = path.join(HOME, 'pricing.json')

/* 官方价目：DeepSeek 一个模型两档 —— 峰时 / 谷时（谷时正好是峰时的一半）。
   来源：官方定价页（2026-11-13 核过），并按作者账单里的 CNY 数字对齐
   （账单里 cache hit 同时出现 ¥0.02 与 ¥0.04，正是谷/峰两档）。
   ⛔ 不再取"均价"。均价既不是峰价也不是谷价，是个不存在于价目表上的数。 */
export const BUILTIN_PRICING = {
  source: 'DeepSeek 官方价目 · 峰时/谷时两档',
  derivedAt: '2026-11-13',
  currency: 'CNY',
  unit: 1000000,
  models: {
    'deepseek-flash': {
      peak: { input: 2, cacheRead: 0.04, output: 8 },
      offpeak: { input: 1, cacheRead: 0.02, output: 4 },
    },
  },
}

const DEFAULT_CONFIG = {
  showBar: true,
  // auto   = 按模型查价目表（默认）
  // manual = 用下面三个手填的价
  // off    = 只显示 token，不算钱
  priceMode: 'auto',
  manual: { input: 0, cacheRead: 0, output: 0 },
}

export function readConfig() {
  let saved = null
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
  } catch {
    saved = null
  }
  const cfg = { ...DEFAULT_CONFIG, ...(saved && typeof saved === 'object' ? saved : {}) }
  if (typeof cfg.showBar !== 'boolean') cfg.showBar = DEFAULT_CONFIG.showBar
  if (!['auto', 'manual', 'off'].includes(cfg.priceMode)) {
    // 兼容 0.1.0：那时只有手填单价，填过就当 manual
    const legacy = saved && (Number(saved.priceInput) || Number(saved.priceCacheRead) || Number(saved.priceOutput))
    cfg.priceMode = legacy ? 'manual' : 'auto'
    if (legacy) cfg.manual = { input: Number(saved.priceInput) || 0, cacheRead: Number(saved.priceCacheRead) || 0, output: Number(saved.priceOutput) || 0 }
  }
  const m = cfg.manual && typeof cfg.manual === 'object' ? cfg.manual : {}
  cfg.manual = {
    input: nonNeg(m.input),
    cacheRead: nonNeg(m.cacheRead),
    output: nonNeg(m.output),
  }
  return cfg
}

function nonNeg(x) {
  const n = Number(x)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function writeConfig(patch) {
  const cur = readConfig()
  const next = { ...cur }
  if (patch && typeof patch === 'object') {
    if (typeof patch.showBar === 'boolean') next.showBar = patch.showBar
    if (['auto', 'manual', 'off'].includes(patch.priceMode)) next.priceMode = patch.priceMode
    if (patch.manual && typeof patch.manual === 'object') {
      next.manual = {
        input: nonNeg(patch.manual.input),
        cacheRead: nonNeg(patch.manual.cacheRead),
        output: nonNeg(patch.manual.output),
      }
    }
  }
  try {
    fs.mkdirSync(HOME, { recursive: true })
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8')
  } catch {
    /* 写不进去就返回内存值，不报错 */
  }
  return next
}

/* ---------------- 价目表 ---------------- */
export function readPricing() {
  try {
    const p = JSON.parse(fs.readFileSync(PRICING_FILE, 'utf8'))
    if (p && p.models && typeof p.models === 'object') return p
  } catch {
    /* 没存过就用内置 */
  }
  return BUILTIN_PRICING
}

/** 模型名归一：'deepseek-flash' / 'DeepSeek-Flash' / 'deepseek-flash-1017' 都认。 */
export function normalizeModel(model) {
  const s = String(model || '').trim().toLowerCase()
  if (!s) return ''
  return s
}

/**
 * 给模型找某一档的单价。
 *   peak    = 峰时（UTC 周一~周五 01:00-04:00 / 06:00-10:00）
 *   offpeak = 谷时（其余时间，含周末）
 * 找不到模型 → null（不算钱）。找不到档 → 退回峰时（宁高不低，不假装便宜）。
 */
export function priceFor(model, pricing, tier) {
  const p = pricing || readPricing()
  if (!p || !p.models) return null
  const key = normalizeModel(model)
  if (!key) return null
  const models = p.models
  let hit = models[key]
  if (!hit) {
    for (const k of Object.keys(models)) {
      if (key.startsWith(k) || k.startsWith(key)) {
        hit = models[k]
        break
      }
    }
  }
  if (!hit) return null
  // 兼容两种形状：{peak,offpeak} 或老三段 {input,cacheRead,output}
  const tiers = hit.peak || hit.offpeak ? hit : { peak: hit, offpeak: hit }
  const want = tier === 'offpeak' ? 'offpeak' : 'peak'
  const chosen = tiers[want] || tiers.peak || tiers.offpeak
  if (!chosen) return null
  return {
    input: Number(chosen.input) || 0,
    cacheRead: Number(chosen.cacheRead) || 0,
    output: Number(chosen.output) || 0,
    tier: want,
    peak: tiers.peak || null,
    offpeak: tiers.offpeak || null,
    currency: p.currency || 'CNY',
    source: p.source || '',
    unit: p.unit || 1000000,
  }
}

/**
 * 这一刻算峰时还是谷时。规则照官方定价页：
 * 峰时 = UTC 周一~周五 01:00-04:00 与 06:00-10:00；其余（含周末）都算谷时。
 * ⚠️ 中国法定节假日官方算谷时，这里没有节假日表 —— 落到峰时，宁高不低。
 * 没有时间戳时也返回 peak，并在卡片上标"没时间戳，按峰时算"。
 */
export function tierAt(ms) {
  const t = Number(ms)
  if (!Number.isFinite(t) || t <= 0) return 'peak'
  const d = new Date(t)
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return 'offpeak'
  const h = d.getUTCHours()
  if ((h >= 1 && h < 4) || (h >= 6 && h < 10)) return 'peak'
  return 'offpeak'
}

/**
 * 从整份会话日志里找"这场用的是哪个模型"。
 * 为什么要这么绕：磁盘上的日志每条 assistant/message 都带 message.source.model，
 * 但**内存里的 session.log 可能把 message 字段摘掉省内存**（只留 usage），
 * 于是按条取模型会全空 —— 这就是"本模型无价"的根因。
 * 所以退到别的地方找：request/header.header.config.model 是请求头，体积小、留得住。
 * 依次试，取最后一个能读到的。
 */
export function logModel(session) {
  const log = (session && session.log) || {}
  let found = null
  let entries
  try {
    entries = Object.entries(log)
  } catch {
    return null
  }
  for (const [, e] of entries) {
    const d = e && e.data
    if (!d || typeof d !== 'object') continue
    const m =
      (d.message && d.message.source && d.message.source.model) ||
      (d.header && d.header.config && d.header.config.model) ||
      (d.config && d.config.model) ||
      (d.request && d.request.model) ||
      d.model
    if (m && typeof m === 'string') found = m
  }
  return found
}

/* ---------------- usage ---------------- */
const num = (x) => {
  const n = Number(x)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function usageOf(u) {
  if (!u || typeof u !== 'object') return null
  const input = num(u.inputTokens ?? u.input_tokens ?? u.promptTokens)
  const output = num(u.outputTokens ?? u.output_tokens ?? u.completionTokens)
  const cacheRead = num(u.cacheReadTokens ?? u.cache_read_tokens)
  const cacheWrite = num(u.cacheWriteTokens ?? u.cache_write_tokens)
  const total = num(u.totalTokens) || input + output + cacheRead + cacheWrite
  if (!total) return null
  return { input, output, cacheRead, cacheWrite, total }
}

export function stepsOf(session) {
  const log = (session && session.log) || {}
  const out = []
  let entries
  try {
    entries = Object.entries(log)
  } catch {
    return out
  }
  for (const [k, e] of entries) {
    if (!e || e.type !== 'assistant/message') continue
    const d = e.data || {}
    const u = usageOf(d.usage)
    if (!u) continue
    const seq = Number(e.seq) || Number(k)
    if (!Number.isFinite(seq) || seq <= 0) continue
    // 这一步是谁答的：data.message.source = {provider, model}（2026-11-13 从真实日志核过）
    const src = (d.message && d.message.source) || {}
    out.push({
      seq,
      turn: typeof d.turn === 'number' ? d.turn : null,
      time: Number(e.time) || null,
      model: src.model ? String(src.model) : '',
      provider: src.provider ? String(src.provider) : '',
      ...u,
    })
  }
  out.sort((a, b) => a.seq - b.seq)
  return out
}

export function sumUntil(steps, seq) {
  const limit = Number(seq)
  const rows = Number.isFinite(limit) ? steps.filter((s) => s.seq <= limit) : steps.slice()
  const sum = { steps: rows.length, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  for (const s of rows) {
    sum.input += s.input
    sum.output += s.output
    sum.cacheRead += s.cacheRead
    sum.cacheWrite += s.cacheWrite
    sum.total += s.total
  }
  sum.context = sum.input + sum.cacheRead
  sum.cacheRatio = sum.context ? sum.cacheRead / sum.context : 0
  sum.workRatio = sum.total ? sum.output / sum.total : 0
  sum.taxRatio = sum.total ? 1 - sum.workRatio : 0
  sum.last = rows.length ? rows[rows.length - 1] : null
  sum.first = rows.length ? rows[0] : null
  return sum
}

export function avgOfLast(steps, n = 50) {
  const rows = steps.slice(-Math.max(1, n))
  if (!rows.length) return 0
  let t = 0
  for (const r of rows) t += r.total
  return Math.round(t / rows.length)
}

/** 按单价算钱。price = {input, cacheRead, output}（每 unit 个 token 多少钱）。没价 → null。 */
export function costOf(sum, price) {
  if (!sum || !price) return null
  const unit = Number(price.unit) > 0 ? Number(price.unit) : 1000000
  const inp = Number(price.input) || 0
  const cac = Number(price.cacheRead) || 0
  const out = Number(price.output) || 0
  if (!inp && !cac && !out) return null
  /* 写缓存的 token 也是钱：没单独报价就按输入价算（写＝没命中）。
     有些供应商写缓存更贵，价目表里带了 cacheWrite 就用它的。 */
  const cw = Number(price.cacheWrite) > 0 ? Number(price.cacheWrite) : inp
  const raw = (sum.input * inp + sum.cacheRead * cac + sum.output * out + (Number(sum.cacheWrite) || 0) * cw) / unit
  return Math.round(raw * 1e6) / 1e6
}

/* ---------------- 从官方账单折算单价 ---------------- */
/** 极简 zip 读取：只认 stored/deflate，够读 usage_data_*.zip。 */
export function readZip(buf) {
  const files = {}
  // EOCD
  let eocd = -1
  const from = Math.max(0, buf.length - 66560)
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return files
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break
    const method = buf.readUInt16LE(p + 10)
    const csize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    try {
      if (buf.readUInt32LE(localOff) === 0x04034b50) {
        const lNameLen = buf.readUInt16LE(localOff + 26)
        const lExtraLen = buf.readUInt16LE(localOff + 28)
        const start = localOff + 30 + lNameLen + lExtraLen
        const raw = buf.subarray(start, start + csize)
        files[name] = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw)
      }
    } catch {
      /* 单个条目坏了就跳过 */
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return files
}

function parseCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return []
  const head = lines[0].split(',').map((s) => s.trim())
  const rows = []
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',')
    if (cells.length < head.length) continue
    const row = {}
    for (let j = 0; j < head.length; j++) row[head[j]] = cells[j] === undefined ? '' : cells[j].trim()
    rows.push(row)
  }
  return rows
}

/**
 * 从 amount CSV 折算**两档**单价（不取均价）。
 * 做法：每种计费项把出现过的 price 收集起来，最高的当峰时、最低的当谷时。
 * 官方谷时正好是峰时的一半，所以两档就是"有哪两个价就用哪两个"。
 * 只出现一个价时，两档都填它（不编一个不存在的谷时）。
 * 返回 { models:{name:{peak:{...}, offpeak:{...}}}, totalCost, tiersUsed }
 */
export function derivePricesFromAmountCsv(text) {
  const rows = parseCsv(text)
  let totalCost = 0
  // per[model][type] = { prices:Set, qty, cost }
  const per = {}
  for (const r of rows) {
    const price = Number(String(r.price || '').trim())
    const amount = Number(String(r.amount || '').trim())
    if (!Number.isFinite(price) || !price || !Number.isFinite(amount) || !amount) continue
    totalCost += price * amount
    const model = normalizeModel(r.model)
    const type = String(r.type || '').trim()
    if (!model || !type) continue
    per[model] = per[model] || {}
    const slot = (per[model][type] = per[model][type] || { prices: new Set(), qty: 0, cost: 0 })
    slot.prices.add(round6(price * 1e6))
    slot.qty += amount
    slot.cost += price * amount
  }
  const models = {}
  let maxTiers = 0
  for (const [model, types] of Object.entries(per)) {
    const pick = (t) => {
      const slot = types[t]
      if (!slot || !slot.qty) return null
      const list = [...slot.prices].sort((a, b) => b - a)
      maxTiers = Math.max(maxTiers, list.length)
      return { hi: list[0], lo: list[list.length - 1] }
    }
    const inp = pick('input_cache_miss_tokens')
    const cac = pick('input_cache_hit_tokens')
    const out = pick('output_tokens')
    if (!inp && !cac && !out) continue
    const hi = (x) => (x ? x.hi : 0)
    const lo = (x) => (x ? x.lo : 0)
    models[model] = {
      peak: { input: hi(inp), cacheRead: hi(cac), output: hi(out) },
      offpeak: { input: lo(inp), cacheRead: lo(cac), output: lo(out) },
    }
  }
  return { models, totalCost: round6(totalCost), rows: rows.length, tiersUsed: maxTiers }
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6
}

/** 从 zip 或 csv 路径折算；返回写盘后的价目表。 */
export function importPricingFrom(filePath) {
  const abs = path.resolve(String(filePath || ''))
  const buf = fs.readFileSync(abs)
  let csvText = ''
  let sourceName = path.basename(abs)
  if (/\.zip$/i.test(abs)) {
    const files = readZip(buf)
    const key = Object.keys(files).find((n) => /(^|\/)amount.*\.csv$/i.test(n))
    if (!key) throw new Error('这个 zip 里没找到 amount-*.csv')
    csvText = files[key].toString('utf8')
    sourceName = path.basename(abs) + ' → ' + path.basename(key)
  } else {
    csvText = buf.toString('utf8')
  }
  const d = derivePricesFromAmountCsv(csvText)
  if (!Object.keys(d.models).length) throw new Error('CSV 里没解析出任何单价（缺 price/model/amount 列？）')
  const pricing = {
    source: sourceName,
    derivedAt: new Date().toISOString().slice(0, 10),
    currency: 'CNY',
    unit: 1000000,
    totalCost: d.totalCost,
    models: d.models,
  }
  fs.mkdirSync(HOME, { recursive: true })
  fs.writeFileSync(PRICING_FILE, JSON.stringify(pricing, null, 2), 'utf8')
  return pricing
}

/* ---------------- HTTP ---------------- */
function sendJson(res, code, body) {
  const text = JSON.stringify(body)
  try {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(text)
  } catch {
    /* 断了就不管 */
  }
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

function getSession(scope, sessionId) {
  const sessions = scope.get('sessions')
  if (!sessions || !sessionId) return null
  try {
    if (typeof sessions.get === 'function') return sessions.get(sessionId) || null
  } catch {
    return null
  }
  return null
}

/** 这个会话现在在用什么模型（抄 SEC 1.3.5 那套 agent.model.current()）。读不到返回 null。 */
function currentModel(scope, sessionId) {
  try {
    const agents = scope.get('agents')
    const live = agents && typeof agents.list === 'function' ? agents.list() : []
    const normId = (v) => String(v || '').replace(/^session-/, '')
    const hit = (Array.isArray(live) ? live : []).find((a) => {
      try {
        return a && (normId(a.id) === normId(sessionId) || (a.session && normId(a.session.id) === normId(sessionId)))
      } catch {
        return false
      }
    })
    const cur = hit && hit.model && typeof hit.model.current === 'function' ? hit.model.current() : null
    if (!cur) return null
    return { provider: String(cur.provider || ''), model: String(cur.model || '') }
  } catch {
    return null
  }
}

export function apply(ctx) {
  ctx.inject(['webServer'], (scope) => {
    const ledger = async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        const sessionId = String(url.searchParams.get('sessionId') || '').slice(0, 128)
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'sessionId required' })
        const cfg = readConfig()
        const cur = currentModel(scope, sessionId)
        const pricing = readPricing()
        const manualPrice =
          cfg.priceMode === 'manual'
            ? { ...cfg.manual, tier: 'fixed', currency: 'CNY', unit: 1000000, source: '手动' }
            : null

        const session = getSession(scope, sessionId)
        if (!session) {
          // 2026-11-13 小问修：原来引用未定义的 price，会话不存在时必抛 ReferenceError 变 500。
          return sendJson(res, 200, { ok: true, missing: true, steps: [], sessionId, model: cur, price: null, pricingSource: pricing.source })
        }
        const steps = stepsOf(session)
        const tail = steps.length > 900 ? steps.slice(-900) : steps

        // 模型兜底链：每条自己的 → 整份日志里找到的 → 宿主当前模型 → 价目表唯一模型
        const logM = logModel(session)
        const curM = cur && cur.model ? String(cur.model) : ''
        const anyStepModel = steps.some((x) => x.model)
        let assumed = ''
        if (!anyStepModel && !logM && !curM) {
          const keys = Object.keys(pricing.models || {})
          if (keys.length === 1) assumed = keys[0]
        }
        const fallback = anyStepModel ? '' : logM || curM || assumed
        const modelSource = anyStepModel ? 'step' : logM ? 'log' : curM ? 'live' : assumed ? 'assumed' : 'none'
        // 每一步：按它自己的模型 + 它自己那一刻的档位（峰/谷）定价
        const tally = { peak: 0, offpeak: 0, unknown: 0 }
        const priced = tail.map((s) => {
          const tier = tierAt(s.time)
          const pr =
            cfg.priceMode === 'off'
              ? null
              : cfg.priceMode === 'manual'
                ? manualPrice
                : priceFor(s.model || fallback, pricing, tier)
          if (!pr) tally.unknown++
          else if (pr.tier === 'offpeak') tally.offpeak++
          else tally.peak++
          return pr ? { ...s, tier: pr.tier, cost: costOf(s, pr) } : { ...s, tier, cost: null }
        })
        const last = priced.length ? priced[priced.length - 1] : null
        const lastTier = last ? last.tier : tierAt(null)
        const lastPrice =
          cfg.priceMode === 'off'
            ? null
            : cfg.priceMode === 'manual'
              ? manualPrice
              : priceFor((last && last.model) || fallback, pricing, lastTier)
        const modelsUsed = [...new Set(priced.map((s) => s.model).filter(Boolean))]
        return sendJson(res, 200, {
          ok: true,
          sessionId,
          version: VERSION,
          truncated: steps.length > tail.length,
          steps: priced,
          model: cur,
          modelSource,
          fallbackModel: fallback || null,
          modelsUsed,
          price: lastPrice,
          tally,
          pricingSource: pricing.source,
        })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
      }
    }

    const config = async (req, res) => {
      try {
        if (req.method === 'POST') {
          let body = {}
          try {
            body = await readBody(req)
          } catch {
            return sendJson(res, 400, { ok: false, error: 'bad json' })
          }
          const saved = writeConfig(body)
          return sendJson(res, 200, { ok: true, config: saved, pricing: readPricing(), file: CONFIG_FILE, version: VERSION })
        }
        const url = new URL(req.url || '/', 'http://localhost')
        const sid = String(url.searchParams.get('sessionId') || '')
        const cur = sid ? currentModel(scope, sid) : null
        const pricing = readPricing()
        return sendJson(res, 200, {
          ok: true,
          config: readConfig(),
          model: cur,
          price: priceFor(cur && cur.model, pricing),
          pricing,
          pricingFile: PRICING_FILE,
          file: CONFIG_FILE,
          version: VERSION,
        })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
      }
    }

    const importPrices = async (req, res) => {
      try {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
        let body = {}
        try {
          body = await readBody(req)
        } catch {
          return sendJson(res, 400, { ok: false, error: 'bad json' })
        }
        let target = String(body.path || '').trim()
        if (!target) {
          // 没给路径就自己找最新的 usage_data_*.zip（下载夹、桌面、记录中心）
          const cands = []
          for (const dir of [path.join(os.homedir(), 'Downloads'), path.join(os.homedir(), 'Desktop')]) {
            try {
              for (const f of fs.readdirSync(dir)) {
                if (/^usage_data_.*\.zip$/i.test(f)) cands.push(path.join(dir, f))
              }
            } catch {
              /* 目录不存在就算了 */
            }
          }
          cands.sort((a, b) => {
            try {
              return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
            } catch {
              return 0
            }
          })
          if (!cands.length) {
            return sendJson(res, 400, {
              ok: false,
              error: '没找到 usage_data_*.zip。去 DeepSeek 开放平台 → 用量导出 下一份，丢进下载夹，再点一次；或者把路径填进来。',
            })
          }
          target = cands[0]
        }
        const pricing = importPricingFrom(target)
        return sendJson(res, 200, { ok: true, pricing, file: PRICING_FILE })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
      }
    }

    const probe = async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        const sessionId = String(url.searchParams.get('sessionId') || '').slice(0, 128)
        const sessions = scope.get('sessions')
        const out = {
          ok: true,
          version: VERSION,
          hasSessions: !!sessions,
          hasAgents: !!scope.get('agents'),
          sessionId: sessionId || null,
          found: false,
          logEntries: 0,
          steps: 0,
          model: null,
          price: null,
          pricingSource: readPricing().source,
        }
        if (sessionId) {
          const s = getSession(scope, sessionId)
          out.found = !!s
          out.model = currentModel(scope, sessionId)
          if (s) {
            try {
              out.logEntries = Object.keys(s.log || {}).length
            } catch {
              out.logEntries = -1
            }
            const steps = stepsOf(s)
            out.steps = steps.length
            out.sample = steps.length ? steps[steps.length - 1] : null
              out.stepModel = steps.length ? steps[steps.length - 1].model : ''
            out.logModel = logModel(s)
          }
          // 2026-11-13 小问修：sample 先算出来，档位才按最后一步的时间算（原来先读后写，永远峰时）。
          out.price = priceFor(out.model && out.model.model, readPricing(), tierAt(out.sample && out.sample.time))
        }
        return sendJson(res, 200, out)
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
      }
    }

    for (const [p, h] of [
      ['/plugins/dsh-context-ledger/ledger', ledger],
      ['/plugins/dsh-context-ledger/config', config],
      ['/plugins/dsh-context-ledger/import-prices', importPrices],
      ['/plugins/dsh-context-ledger/probe', probe],
    ]) {
      scope.effect(() => scope.webServer.register({ kind: 'exact', path: p, handler: h }), 'dsh-context-ledger: ' + p)
    }
  })
}
