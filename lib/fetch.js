import { CREDITS_URL, FETCH_TIMEOUT_MS } from './types.js'

/** 网络/HTTP/解析错误。kind 决定能否用旧快照兜底（见 service.js）。 */
export class FetchError extends Error {
  constructor(message, kind, status) {
    super(message)
    this.name = 'FetchError'
    this.kind = kind
    if (status !== undefined) this.status = status
  }
}

const AUTH_401 = 'Key 无效或已过期（401），请检查 VERCEL_AI_GATEWAY_API_KEY。'
const AUTH_403 = '无权读取（403）：Token Pass 专属 Key 不能调用额度接口，请改用标准 AI Gateway API Key。'

/** HTTP 状态码 → 用户可读文案。 */
export function mapHttpError(status, body) {
  const detail = body && body.error && typeof body.error.message === 'string'
    ? body.error.message
    : undefined
  if (status === 401) return AUTH_401
  if (status === 403) return AUTH_403
  if (status === 404) return '额度接口不可用（404），Vercel 可能调整了地址。'
  if (status === 429) return '查询太频繁（429），稍后再试。'
  if (status >= 500) return `Vercel 服务不可用（HTTP ${status}），稍后再试。`
  return detail ? `查询失败（HTTP ${status}）：${detail}` : `查询失败（HTTP ${status}）`
}

/** HTTP 状态码 → 错误类别。 */
export function httpKind(status) {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate'
  if (status >= 500) return 'server'
  return 'http'
}

function describeFetchError(err) {
  const cause = err && err.cause && typeof err.cause.message === 'string' ? err.cause.message : ''
  const combined = [err && err.message, cause].filter((part) => part && part.length > 0).join(': ')
  if (/unable to verify|certificate|ssl|tls|CERT_/i.test(combined)) return '连接 Vercel 时证书校验失败'
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(combined)) return '无法解析 ai-gateway.vercel.sh 域名'
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|fetch failed/i.test(combined)) {
    return cause && cause !== err.message ? `无法连接 Vercel（${cause}）` : '无法连接 Vercel'
  }
  return combined || '查询失败'
}

/**
 * GET /v1/credits。只读；失败抛 FetchError（message 直接面向用户）。
 */
export async function fetchCredits(apiKey, options = {}) {
  const {
    fetchImpl = fetch,
    timeoutMs = FETCH_TIMEOUT_MS,
    url = CREDITS_URL,
  } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let resp
    try {
      resp = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      })
    } catch (err) {
      if (err && err.name === 'AbortError') throw new FetchError('查询超时', 'timeout')
      throw new FetchError(describeFetchError(err), 'network')
    }
    const text = await resp.text()
    let body
    try {
      body = text.trim().length > 0 ? JSON.parse(text) : undefined
    } catch {
      throw new FetchError('无法解析用量数据（非 JSON 响应）', 'parse')
    }
    if (!resp.ok) throw new FetchError(mapHttpError(resp.status, body), httpKind(resp.status), resp.status)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new FetchError('无法解析用量数据（响应结构不符）', 'shape')
    }
    return body
  } finally {
    clearTimeout(timer)
  }
}
