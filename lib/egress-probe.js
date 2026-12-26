/**
 * 出口健康探测：多解析器取 A 记录并集 + 各 IP 的 TCP/TLS 探测（SNI 正确、校验证书）。
 * 默认走系统解析器 + 公共解析器；所有 await 都有超时上限（2s/3s）。
 */
import dns from 'node:dns/promises'
import tls from 'node:tls'

export const DOMAIN = 'ai-gateway.vercel.sh'
export const PORT = 443
export const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8', '223.5.5.5', '9.9.9.9']
export const RESOLVE_TIMEOUT_MS = 2000
export const PROBE_TIMEOUT_MS = 3000

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
export function isIPv4(value) {
  return typeof value === 'string' && IPV4.test(value)
}

const errCode = (err) => (err && (err.code || err.message)) || 'error'

async function query(targets, domain, method, { Resolver, timeoutMs, tries }) {
  const settled = await Promise.allSettled(targets.map(async (server) => {
    const resolver = new Resolver({ timeout: timeoutMs, tries })
    if (server !== 'system') resolver.setServers([server])
    return resolver[method](domain)
  }))
  return settled.map((item, index) => ({
    server: targets[index],
    ips: item.status === 'fulfilled' ? [...new Set((item.value || []).filter(isIPv4))] : [],
    error: item.status === 'rejected' ? errCode(item.reason) : null,
  }))
}

/** A 记录候选：系统 + 公共解析器，返回每个解析器结果与并集。 */
export async function resolveCandidates({
  domain = DOMAIN,
  resolvers = PUBLIC_RESOLVERS,
  Resolver = dns.Resolver,
  timeoutMs = RESOLVE_TIMEOUT_MS,
  tries = 1,
} = {}) {
  const results = await query(['system', ...resolvers], domain, 'resolve4', { Resolver, timeoutMs, tries })
  const seen = new Set()
  for (const r of results) for (const ip of r.ips) seen.add(ip)
  return { resolvers: results, system: results[0], candidates: [...seen] }
}

/** AAAA 三态：present / absent / unknown（无解析器确认且存在非“无记录”错误）。 */
export async function resolve6Info({
  domain = DOMAIN,
  resolvers = PUBLIC_RESOLVERS,
  Resolver = dns.Resolver,
  timeoutMs = RESOLVE_TIMEOUT_MS,
  tries = 1,
} = {}) {
  const results = await query(['system', ...resolvers], domain, 'resolve6', { Resolver, timeoutMs, tries })
  const present = results.some((r) => r.ips.length > 0)
  const noData = results.every((r) => r.error === null || r.error === 'ENODATA' || r.error === 'ENOTFOUND')
  return { aaaaPresent: present, aaaaUnknown: !present && !noData, resolvers: results }
}

/** 单个 IP 的 TCP+TLS 探测：SNI=domain，校验证书；3s 总超时。latencyMs 是 TLS 建连耗时，不是 TPS 测速。 */
export function probeIp(ip, {
  domain = DOMAIN,
  port = PORT,
  timeoutMs = PROBE_TIMEOUT_MS,
  tlsConnect = tls.connect,
} = {}) {
  return new Promise((resolve) => {
    let done = false
    let socket
    const startedAt = performance.now()
    const elapsed = () => Math.round((performance.now() - startedAt) * 10) / 10
    const finish = (ok, error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket?.destroy() } catch { /* ignore */ }
      resolve(ok ? { ok: true, latencyMs: elapsed() } : { ok: false, error, latencyMs: elapsed() })
    }
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs)
    timer.unref?.()
    try {
      socket = tlsConnect({ host: ip, port, servername: domain, rejectUnauthorized: true })
    } catch (err) {
      finish(false, errCode(err))
      return
    }
    socket.once('secureConnect', () => {
      if (socket.authorized) finish(true)
      else finish(false, errCode(socket.authorizationError))
    })
    socket.once('error', (err) => finish(false, errCode(err)))
    socket.once('close', () => finish(false, 'closed'))
  })
}

/** 并发探测全部候选 IP。 */
export async function probeCandidates(ips, options = {}) {
  const results = await Promise.all(ips.map(async (ip) => ({ ip, ...(await probeIp(ip, options)) })))
  return {
    healthy: results.filter((r) => r.ok).map((r) => r.ip),
    unhealthy: results.filter((r) => !r.ok).map((r) => ({ ip: r.ip, error: r.error, latencyMs: r.latencyMs })),
    results: results.map((r) => ({ ip: r.ip, ok: r.ok, error: r.ok ? null : (r.error || 'error'), latencyMs: r.latencyMs })),
  }
}
