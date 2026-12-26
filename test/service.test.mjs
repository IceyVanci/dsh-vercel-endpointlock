import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UsageService, UNCONFIGURED } from '../lib/service.js'

const OK_BODY = {
  balance: '5',
  token_pass: {
    granted: '5',
    remaining: '4.9358979506',
    resets_at: '2027-01-23T08:00:00.000Z',
    window: { limit: '1', used: '0.0641020494', resets_at: '2026-12-24T07:43:03.980Z' },
  },
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body)
    },
  }
}

function makeCtx({ key, credentialsAvailable = true } = {}) {
  return {
    get(name) {
      if (name !== 'credentials' || !credentialsAvailable) return undefined
      return {
        async resolve(ref) {
          if (key && ref === 'VERCEL_AI_GATEWAY_API_KEY') return { value: key }
          return undefined
        },
      }
    },
  }
}

test('init 阶段返回加载态（phase: init），不发网络请求', async () => {
  let calls = 0
  const service = new UsageService(makeCtx(), {
    env: {},
    fetchImpl: async () => { calls++; return jsonResponse(200, OK_BODY) },
  })
  const snap = await service.snapshot(false, 'poll')
  assert.equal(snap.phase, 'init')
  assert.equal(snap.plan, null)
  assert.equal(snap.configured, false)
  assert.equal(calls, 0)
})

test('未配置 Key：prewarm 后返回 UNCONFIGURED，不缓存为 latest，快照不含 key', async () => {
  const service = new UsageService(makeCtx(), { env: {} })
  await service.prewarm(20)
  const snap = await service.snapshot(false)
  assert.equal(snap.phase, 'ready')
  assert.equal(snap.configured, false)
  assert.equal(snap.error, UNCONFIGURED)
  assert.equal(snap.plan, null)
  // 报错文案会提到环境变量名（引导用户配置），但不含任何密钥值
  assert.equal(/sk-\w+/.test(JSON.stringify(snap)), false)
})

test('prewarm：读 credentials 成功后就预热；status 读缓存，force 才重新请求', async () => {
  let calls = 0
  const service = new UsageService(makeCtx({ key: 'sk-secret-123' }), {
    env: {},
    fetchImpl: async (url, init) => {
      calls++
      assert.equal(init.headers.Authorization, 'Bearer sk-secret-123')
      return jsonResponse(200, OK_BODY)
    },
  })
  await service.prewarm()
  assert.equal(service.phase, 'ready')
  assert.equal(calls, 1)

  const cached = await service.snapshot(false)
  assert.equal(calls, 1)
  assert.equal(cached.plan.kind, 'token-pass')

  const forced = await service.snapshot(true)
  assert.equal(calls, 2)
  assert.equal(forced.plan.remaining, 4.9358979506)
  assert.equal(JSON.stringify(forced).includes('sk-secret-123'), false)
})

test('环境变量兜底：credentials 没有时读 AI_GATEWAY_API_KEY', async () => {
  let auth
  const service = new UsageService(makeCtx(), {
    env: { AI_GATEWAY_API_KEY: '  sk-env-456  ' },
    fetchImpl: async (url, init) => {
      auth = init.headers.Authorization
      return jsonResponse(200, OK_BODY)
    },
  })
  await service.prewarm()
  const snap = await service.snapshot(false)
  assert.equal(auth, 'Bearer sk-env-456')
  assert.equal(snap.ok, true)
})

test('5xx/网络错误：有旧成功快照就返回旧数据并标 stale，带「可能过期」', async () => {
  let mode = 'ok'
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => {
      if (mode === 'ok') return jsonResponse(200, OK_BODY)
      if (mode === '500') return jsonResponse(500, {})
      throw new TypeError('fetch failed')
    },
  })
  await service.prewarm()
  const first = await service.snapshot(false)
  assert.equal(first.ok, true)

  mode = '500'
  const stale = await service.snapshot(true)
  assert.equal(stale.ok, true)
  assert.equal(stale.stale, true)
  assert.match(stale.error, /^可能过期：/)
  assert.equal(stale.plan.remaining, 4.9358979506)
  const polledStale = await service.snapshot(false)
  assert.equal(polledStale.stale, true, '轮询也要看到「可能过期」')
  assert.match(polledStale.error, /^可能过期：/)

  mode = 'network'
  const stale2 = await service.snapshot(true)
  assert.equal(stale2.stale, true)
  assert.match(stale2.error, /可能过期：/)
})

test('401/403/404：即使有旧快照也不用缓存掩盖', async () => {
  for (const status of [401, 403, 404]) {
    let mode = 'ok'
    const service = new UsageService(makeCtx({ key: 'sk-1' }), {
      env: {},
      fetchImpl: async () => (mode === 'ok' ? jsonResponse(200, OK_BODY) : jsonResponse(status, {})),
    })
    await service.prewarm()
    mode = 'fail'
    const snap = await service.snapshot(true)
    assert.equal(snap.ok, false, String(status))
    assert.equal(snap.plan, null, String(status))
    assert.equal(snap.stale, undefined, String(status))
    assert.ok(snap.error, String(status))
  }
})

test('429（限流）允许用旧快照兜底', async () => {
  let mode = 'ok'
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => (mode === 'ok' ? jsonResponse(200, OK_BODY) : jsonResponse(429, {})),
  })
  await service.prewarm()
  mode = 'fail'
  const snap = await service.snapshot(true)
  assert.equal(snap.stale, true)
  assert.equal(snap.ok, true)
})

test('401 之后不再保留旧快照：随后的 429 不能把旧额度复活（复核 P3）', async () => {
  let status = 200
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => jsonResponse(status, status === 200 ? OK_BODY : {}),
  })
  await service.prewarm()
  status = 401
  const authFail = await service.snapshot(true)
  assert.equal(authFail.ok, false)
  status = 429
  const rateFail = await service.snapshot(true)
  assert.equal(rateFail.ok, false)
  assert.equal(rateFail.stale, undefined)
  assert.equal(rateFail.plan, null)
  assert.match(rateFail.error, /429/)
})

test('结构变化（非 JSON / 窗口非法）：旧快照兜底；无旧快照则报错', async () => {
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => jsonResponse(200, '<html>'),
  })
  await service.prewarm()
  const snap = await service.snapshot(false)
  assert.equal(snap.ok, false)
  assert.match(snap.error, /无法解析用量数据/)
})

test('结构变化发生在成功之后：旧快照兜底并标 stale（含 window 非法）', async () => {
  let mode = 'ok'
  const badWindow = { ...OK_BODY, token_pass: { ...OK_BODY.token_pass, window: { limit: '0', used: '1' } } }
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => (mode === 'ok' ? jsonResponse(200, OK_BODY) : jsonResponse(200, badWindow)),
  })
  await service.prewarm()
  mode = 'bad'
  const snap = await service.snapshot(true)
  assert.equal(snap.ok, true)
  assert.equal(snap.stale, true)
  assert.match(snap.error, /可能过期：.*5 小时窗口字段无效/)
  assert.equal(snap.plan.remaining, 4.9358979506)
})

test('成功之后移除 Key：强制刷新与后续轮询都立刻变成「未配置」（复核 B1）', async () => {
  let hasKey = true
  const ctx = {
    get(name) {
      if (name !== 'credentials') return undefined
      return {
        async resolve(ref) {
          if (hasKey && ref === 'VERCEL_AI_GATEWAY_API_KEY') return { value: 'sk-1' }
          return undefined
        },
      }
    },
  }
  const service = new UsageService(ctx, { env: {}, fetchImpl: async () => jsonResponse(200, OK_BODY) })
  await service.prewarm()
  assert.equal((await service.snapshot(false)).ok, true)

  hasKey = false
  const forced = await service.snapshot(true)
  assert.equal(forced.configured, false)
  assert.equal(forced.error, UNCONFIGURED)
  const polled = await service.snapshot(false)
  assert.equal(polled.configured, false, '轮询不能回到旧的成功快照')
  assert.equal(polled.error, UNCONFIGURED)
  assert.equal(polled.plan, null)
})

test('启动时 401：错误快照只在冷却期返回，过后轮询自动重试并恢复（复核 B2）', async () => {
  let mode = '401'
  let calls = 0
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    errorRetryMs: 5,
    fetchImpl: async () => {
      calls++
      return mode === '401' ? jsonResponse(401, {}) : jsonResponse(200, OK_BODY)
    },
  })
  await service.prewarm()
  assert.equal(calls, 1)
  const first = await service.snapshot(false)
  assert.equal(first.ok, false)
  assert.match(first.error, /401/)
  assert.equal(calls, 1, '冷却期内不重复打接口')

  await new Promise((resolve) => setTimeout(resolve, 12))
  mode = 'ok'
  const retried = await service.snapshot(false)
  assert.equal(calls, 2)
  assert.equal(retried.ok, true)
  assert.equal(retried.plan.kind, 'token-pass')
})

test('prewarm 与并发轮询共享一次请求（复核 S3）', async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => {
      calls++
      await gate
      return jsonResponse(200, OK_BODY)
    },
  })
  const prewarm = service.prewarm()
  // 等 prewarm 越过凭据解析并发起请求
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(calls, 1)
  const poll = service.snapshot(false)
  release()
  const [, b] = await Promise.all([prewarm, poll])
  assert.equal(calls, 1)
  assert.equal((await service.snapshot(false)).ok, true)
  assert.equal(b.ok, true)
})

test('dispose 后仍在途的请求不写状态', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => {
      await gate
      return jsonResponse(200, OK_BODY)
    },
  })
  const inflight = service.prewarm()
  await new Promise((resolve) => setTimeout(resolve, 10))
  service.dispose()
  release()
  await inflight
  assert.equal(service.phase, 'init')
  assert.equal(service.latest, undefined)
  assert.equal(service.latestError, undefined)
})

test('没有生效中的 Token Pass：快照 ok 且 plan: null（客户端据此隐藏）', async () => {
  const service = new UsageService(makeCtx({ key: 'sk-1' }), {
    env: {},
    fetchImpl: async () => jsonResponse(200, { balance: '0', token_pass: null }),
  })
  await service.prewarm()
  const snap = await service.snapshot(false)
  assert.equal(snap.ok, true)
  assert.equal(snap.plan, null)
  assert.equal(snap.window, null)
})
