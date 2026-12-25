/* 冒烟：用假的宿主跑一遍 apply()，看三条路由是否真的挂上、能不能出数 */
import assert from 'node:assert/strict'
import { apply, name, inject } from '../index.js'

const routes = new Map()
const fakeSession = { log: {
  1: { seq:1, type:'assistant/message', data:{ turn:1, usage:{ inputTokens:5000, outputTokens:200, cacheReadTokens:9000, totalTokens:14200 } } },
  2: { seq:2, type:'assistant/message', data:{ turn:1, usage:{ inputTokens:6000, outputTokens:150, cacheReadTokens:24000, totalTokens:30150 } } },
} }
const scope = {
  get: (k) => (k === 'sessions' ? { get: (id) => (id === 'S1' ? fakeSession : null) } : undefined),
  webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => {} } },
  effect: (fn) => fn(),
}
const ctx = { inject: (deps, fn) => fn(scope) }

assert.equal(name, 'dsh-context-ledger')
assert.deepEqual(inject, ['webServer'])
apply(ctx)
console.log('注册路由：', [...routes.keys()].join('  '))
assert.equal(routes.size, 4)

function fakeRes() {
  const r = { code: 0, body: '', statusCode: 200, setHeader(){}, end(t){ this.body = t } }
  return r
}
const call = async (path, query) => {
  const res = fakeRes()
  await routes.get(path)({ url: path + (query || ''), method: 'GET' }, res)
  return { code: res.statusCode, json: JSON.parse(res.body || '{}') }
}

const a = await call('/plugins/dsh-context-ledger/ledger', '?sessionId=S1')
assert.equal(a.json.ok, true)
assert.equal(a.json.steps.length, 2)
assert.equal(a.json.steps[1].total, 30150)
console.log('ledger →', a.json.steps.length, '步，最后一步', a.json.steps[1].total)

const b = await call('/plugins/dsh-context-ledger/ledger', '?sessionId=NOPE')
assert.equal(b.json.missing, true)
assert.deepEqual(b.json.steps, [])
console.log('未知会话 → missing=true，steps 空（不编 0）')

const c = await call('/plugins/dsh-context-ledger/probe', '?sessionId=S1')
assert.equal(c.json.found, true)
assert.equal(c.json.steps, 2)
console.log('probe →', JSON.stringify({ hasSessions: c.json.hasSessions, logEntries: c.json.logEntries, steps: c.json.steps }))

const d = await call('/plugins/dsh-context-ledger/config', '')
assert.equal(d.json.ok, true)
assert.equal(d.json.config.showBar, true)
console.log('config → showBar', d.json.config.showBar, '| version', d.json.version)

console.log('\n✅ 冒烟全过：4 条路由挂上、能出数、找不到会话时不假装有数\n')
