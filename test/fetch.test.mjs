import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchCredits, FetchError, mapHttpError, httpKind } from '../lib/fetch.js'

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body)
    },
  }
}

test('mapHttpError：常见状态码映射为可读文案', () => {
  assert.match(mapHttpError(401, {}), /401/)
  assert.match(mapHttpError(403, {}), /Token Pass 专属 Key/)
  assert.match(mapHttpError(404, {}), /404/)
  assert.match(mapHttpError(429, {}), /429/)
  assert.match(mapHttpError(500, {}), /HTTP 500/)
  assert.match(mapHttpError(400, { error: { message: 'bad req' } }), /bad req/)
})

test('httpKind：鉴权 / 限流 / 服务端 / 普通 4xx 分类', () => {
  assert.equal(httpKind(401), 'auth')
  assert.equal(httpKind(403), 'auth')
  assert.equal(httpKind(429), 'rate')
  assert.equal(httpKind(502), 'server')
  assert.equal(httpKind(404), 'http')
})

test('fetchCredits：带 Bearer 头请求官方额度接口', async () => {
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return jsonResponse(200, { balance: '5', token_pass: null })
  }
  const body = await fetchCredits('sk-test', { fetchImpl })
  assert.equal(seen.url, 'https://ai-gateway.vercel.sh/v1/credits')
  assert.equal(seen.init.method, 'GET')
  assert.equal(seen.init.headers.Authorization, 'Bearer sk-test')
  assert.equal(body.balance, '5')
})

test('fetchCredits：401 / 403 / 429 / 5xx 抛 FetchError 且 kind 正确', async () => {
  const cases = [
    [401, {}, 'auth'],
    [403, {}, 'auth'],
    [429, {}, 'rate'],
    [503, {}, 'server'],
    [400, { error: { message: 'oops' } }, 'http'],
  ]
  for (const [status, body, kind] of cases) {
    await assert.rejects(
      () => fetchCredits('sk-test', { fetchImpl: async () => jsonResponse(status, body) }),
      (err) => err instanceof FetchError && err.kind === kind && err.status === status,
      String(status),
    )
  }
})

test('fetchCredits：非 JSON / 非对象响应 ⇒ 解析/结构错误', async () => {
  await assert.rejects(
    () => fetchCredits('k', { fetchImpl: async () => jsonResponse(200, '<html>') }),
    (err) => err instanceof FetchError && err.kind === 'parse',
  )
  await assert.rejects(
    () => fetchCredits('k', { fetchImpl: async () => jsonResponse(200, 'null') }),
    (err) => err instanceof FetchError && err.kind === 'shape',
  )
})

test('fetchCredits：网络错误与超时', async () => {
  await assert.rejects(
    () => fetchCredits('k', { fetchImpl: async () => { throw new TypeError('fetch failed') } }),
    (err) => err instanceof FetchError && err.kind === 'network' && /无法连接 Vercel/.test(err.message),
  )
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('aborted')
      e.name = 'AbortError'
      reject(e)
    })
  })
  await assert.rejects(
    () => fetchCredits('k', { fetchImpl, timeoutMs: 5 }),
    (err) => err instanceof FetchError && err.kind === 'timeout' && /超时/.test(err.message),
  )
})
