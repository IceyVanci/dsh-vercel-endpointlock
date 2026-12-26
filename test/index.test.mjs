import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../lib/index.js'

// apply() 的出口监控会读写真实 hosts 路径。测试必须先把 SystemRoot 指向临时目录，
// 并把 DSH_PROFILE_DIR 指到临时 profile，否则会删掉本机正在生效的 hosts 锁定块。
const testTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vercel-endpointlock-test-'))
const fakeRoot = path.join(testTmp, 'windows')
const fakeHosts = path.join(fakeRoot, 'System32', 'drivers', 'etc', 'hosts')
fs.mkdirSync(path.dirname(fakeHosts), { recursive: true })
fs.writeFileSync(fakeHosts, '127.0.0.1 localhost\n')
process.env.SystemRoot = fakeRoot
process.env.WINDIR = fakeRoot
process.env.DSH_PROFILE_DIR = path.join(testTmp, 'profile')
after(() => { fs.rmSync(testTmp, { recursive: true, force: true }) })

function makeCtx() {
  const routes = []
  const effects = []
  const listeners = new Map()
  const ctx = {
    logger: { warn() {}, info() {} },
    on(event, handler) {
      listeners.set(event, handler)
    },
    effect(fn) {
      const dispose = fn()
      const wrapped = typeof dispose === 'function' ? dispose : () => {}
      effects.push(wrapped)
      return wrapped
    },
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            routes.push(route)
            return () => {
              const index = routes.indexOf(route)
              if (index >= 0) routes.splice(index, 1)
            }
          },
        }
      }
      if (name === 'credentials') return undefined
      return undefined
    },
  }
  return { ctx, routes, listeners, effects }
}

function call(handler, method, path = '/') {
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      setHeader(key, value) { this.headers[key.toLowerCase()] = value },
      end(chunk = '') { this.body += chunk; resolve(this) },
    }
    void handler({ method, url: path }, res)
  })
}

test('插件元信息：名称与硬依赖 webServer', () => {
  assert.equal(name, 'dsh-vercel-endpointlock')
  assert.deepEqual(inject, ['webServer'])
})

test('apply：注册 status/refresh 两条路由，显式要求宿主鉴权，可随生命周期卸载', async () => {
  const { ctx, routes, effects } = makeCtx()
  const dispose = apply(ctx)
  try {
    const status = routes.find((r) => r.path === '/vercel-endpointlock/api/status')
    const refresh = routes.find((r) => r.path === '/vercel-endpointlock/api/refresh')
    const lock = routes.find((r) => r.path === '/vercel-endpointlock/api/egress/lock')
    const egress = routes.find((r) => r.path === '/vercel-endpointlock/api/egress')
    const probe = routes.find((r) => r.path === '/vercel-endpointlock/api/egress/probe')
    assert.ok(status && refresh && lock && egress && probe)
    assert.equal(status.kind, 'exact')
    assert.equal(status.auth, 'required')
    assert.equal(refresh.auth, 'required')
    assert.equal(lock.auth, 'required')
    assert.equal((await call(lock.handler, 'GET')).statusCode, 405)

    // status：GET 返回 JSON 且禁止缓存；等 prewarm 窗口（无 Key 最多 750ms）结束后应报未配置
    const first = await call(status.handler, 'GET')
    assert.equal(first.statusCode, 200)
    assert.equal(first.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(first.headers['cache-control'], 'no-store')
    assert.equal(typeof JSON.parse(first.body).phase, 'string')

    await new Promise((resolve) => setTimeout(resolve, 800))
    const res = await call(status.handler, 'GET')
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.phase, 'ready')
    assert.equal(body.plan, null)
    assert.equal(typeof body.error, 'string')
    assert.equal(body.configured, false)
    assert.equal(/sk-[A-Za-z0-9_-]{8,}/.test(res.body), false)

    // status：POST 不允许；refresh：GET 不允许
    assert.equal((await call(status.handler, 'POST')).statusCode, 405)
    assert.equal((await call(refresh.handler, 'GET')).statusCode, 405)

    // refresh：POST 正常返回快照
    const refreshed = await call(refresh.handler, 'POST')
    assert.equal(refreshed.statusCode, 200)
    assert.equal(typeof JSON.parse(refreshed.body).phase, 'string')
  } finally {
    dispose()
    for (const effectDispose of effects) effectDispose()
  }
  assert.equal(routes.length, 0)
})

test('apply：没有任何监听事件时也不抛错', () => {
  const { ctx } = makeCtx()
  let dispose
  assert.doesNotThrow(() => { dispose = apply(ctx) })
  dispose()
})

test('apply：llm/stream 旁观事件调用 next 并原样返回其结果', () => {
  const { ctx, listeners } = makeCtx()
  const dispose = apply(ctx)
  const next = () => 'stream-result'
  assert.equal(listeners.get('llm/stream')({ provider: 'vercel-ai-gateway', sessionId: 's1' }, next), 'stream-result')
  assert.equal(listeners.get('llm/stream')({ provider: 'minimax-cn' }, next), 'stream-result')
  assert.equal(listeners.get('llm/stream')(null, next), 'stream-result')
  assert.equal(typeof listeners.get('agent/status'), 'function')
  assert.equal(typeof listeners.get('credentials/reference-updated'), 'function')
  // 无关凭据引用不触发刷新，不应抛错
  listeners.get('credentials/reference-updated')('SOMETHING_ELSE')
  dispose()
})

test('apply：匹配的凭据引用变更会触发重新解析凭据（刷新链路）', async () => {
  const { ctx, listeners, effects } = makeCtx()
  let resolveCalls = 0
  const originalGet = ctx.get
  ctx.get = (name) => {
    if (name === 'credentials') {
      return {
        async resolve() {
          resolveCalls++
          return undefined
        },
      }
    }
    return originalGet(name)
  }
  const dispose = apply(ctx)
  try {
    await new Promise((resolve) => setTimeout(resolve, 800))
    const before = resolveCalls
    assert.ok(before >= 1)
    listeners.get('credentials/reference-updated')('VERCEL_AI_GATEWAY_API_KEY')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(resolveCalls > before, '匹配的 ref 应触发一次强制刷新（重新解析凭据）')
  } finally {
    dispose()
    for (const effectDispose of effects) effectDispose()
  }
})
