/**
 * dsh-vercel-endpointlock — Vercel Token Pass 用量条（DSH Web UI）。
 *
 * 宿主半：读凭据 → GET https://ai-gateway.vercel.sh/v1/credits → 归一化 → 缓存 →
 * 定时刷新 → 注册两条只读 JSON 路由。浏览器永远拿不到 API Key。
 */
import { API_KEY_REFS, PLUGIN_ID, PROVIDER, ROUTE_PREFIX } from './types.js'
import { providerEligible, RefreshScheduler } from './refresh.js'
import { UsageService } from './service.js'
import os from 'node:os'
import path from 'node:path'
import dns from 'node:dns/promises'
import { execFile } from 'node:child_process'
import { detectPlatform } from './platform.js'
import { HostsStore, HOSTS_STORE_VERSION } from './hosts-file.js'
import { EgressMonitor } from './egress-monitor.js'
import { DOMAIN, isIPv4 } from './egress-probe.js'

export const name = PLUGIN_ID
// webServer 进 inject 保证挂载顺序（照 dsh-model-fallback-mini；apply 时 ctx.get 可能取不到）。
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  const service = new UsageService(ctx)
  const scheduler = new RefreshScheduler({
    snapshot: (force, reason) => {
      service.heartbeatMs = scheduler.heartbeatMs
      return service.snapshot(force, reason)
    },
  })
  // 出口健康监控：默认只探测（writeHosts=false），所有异常隔离，不影响用量条。
  const egressConfig = normalizeEgressConfig(config, (msg) => ctx.logger?.warn?.(msg))
  const egressPlatform = detectPlatform()
  const egressStore = getHostsStore(egressPlatform, ctx)
  egressStore.generation += 1
  const egressMonitor = new EgressMonitor({
    config: egressConfig,
    platform: egressPlatform,
    store: egressStore,
    logger: ctx.logger,
    lookup: egressPlatform.supported && egressPlatform.writeHostsSupported && egressPlatform.hostsPath
      ? async () => (await dns.lookup(DOMAIN, { all: true, family: 4 })).map((x) => x.address)
      : null,
    flushDns: egressPlatform.os === 'windows'
      ? () => new Promise((resolve, reject) => {
        execFile('ipconfig', ['/flushdns'], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
          if (err) reject(Object.assign(new Error((stderr && stderr.trim()) || err.message || 'ipconfig /flushdns failed'), { code: err.code || 'FLUSHDNS_FAILED' }))
          else resolve()
        })
      })
      : null,
  })
  service.onFailure = (kind) => egressMonitor.onCreditsFailure(kind)
  void (async () => {
    try {
      await egressStore.init()
      await egressMonitor.start()
    } catch (err) {
      ctx.logger?.warn?.(`${PLUGIN_ID}: egress init failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()

  // 与事件订阅/路由注册并发预热首份快照，避免客户端先看到「未配置」闪烁。
  void service.prewarm().catch(() => {
    service.markReady()
  })

  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', (options, next) => {
      const opts = options !== null && typeof options === 'object' ? options : undefined
      const eligible = providerEligible(opts?.provider)
      const sessionId = typeof opts?.sessionId === 'string' ? opts.sessionId : undefined
      const auxiliary = opts?.purpose === 'compaction' || opts?.purpose === 'session-title'
      if (auxiliary) {
        if (eligible) scheduler.markDirty()
      } else {
        scheduler.observeProvider(eligible, sessionId)
      }
      return next()
    })
    ctx.on('agent/status', (payload) => {
      const status = payload?.status
      const agentId = typeof payload?.agent?.id === 'string' ? payload.agent.id : undefined
      if (status === 'running') scheduler.onRunning(agentId)
      else if (status === 'idle') scheduler.onIdle(agentId)
    })
    ctx.on('credentials/reference-updated', (ref) => {
      if (!API_KEY_REFS.includes(ref)) return
      void scheduler.refreshNow('credential').catch(() => {})
    })
  }

  const webServer = ctx.webServer
    ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (webServer === undefined) {
    ctx.logger.warn(`${PLUGIN_ID}: webServer 不可用，用量条无 HTTP 数据源`)
    return () => {
      egressMonitor.dispose()
      scheduler.dispose()
      service.dispose()
    }
  }

  // 路由绑定插件生命周期（ctx.effect）：插件重启时旧路由先销毁，避免 duplicate route。
  const registerRoute = (route, label) => {
    if (typeof ctx.effect === 'function') return ctx.effect(() => webServer.register(route), label)
    return webServer.register(route)
  }

  // 默认 auth: required（宿主鉴权）：浏览器同源 fetch 自动带登录态，匿名请求被拒。
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/status`,
    auth: 'required',
    handler: (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      void respond(res, service, scheduler, false, 'poll')
    },
  }, `${PLUGIN_ID}: status route`)
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/refresh`,
    auth: 'required',
    handler: (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      void respond(res, service, scheduler, true, 'manual')
    },
  }, `${PLUGIN_ID}: refresh route`)

  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/config`,
    auth: 'required',
    handler: async (req, res) => {
      const method = String(req.method ?? 'GET').toUpperCase()
      try {
        if (method === 'GET') {
          sendJson(res, 200, { config: { ...egressConfig }, platform: egressPlatform })
          return
        }
        if (method !== 'PUT') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
        const body = await readJsonBody(req)
        const next = validateEgressConfig(body)
        if (!next.ok) { sendJson(res, 400, { ok: false, error: next.error }); return }
        const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
        const entry = ctx.fiber?.entry
        if (editor === undefined || entry === undefined) {
          sendJson(res, 501, { ok: false, error: '此 profile 无 configEditor，无法保存' })
          return
        }
        await editor.edit(entry, (current) => ({
          ...(current && typeof current === 'object' ? current : {}),
          ...next.config,
        }))
        sendJson(res, 200, { ok: true, restart: true })
      } catch (err) {
        const code = err && err.code === 'BODY_TOO_LARGE' ? 413 : 400
        sendJson(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  }, `${PLUGIN_ID}: config route`)
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/egress`,
    auth: 'required',
    handler: (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return }
      sendJson(res, 200, egressMonitor.snapshot())
    },
  }, `${PLUGIN_ID}: egress route`)
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/egress/probe`,
    auth: 'required',
    handler: async (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
      try {
        await egressMonitor.trigger('manual', true)
        sendJson(res, 200, egressMonitor.snapshot())
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err), status: egressMonitor.snapshot() })
      }
    },
  }, `${PLUGIN_ID}: egress probe route`)
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/egress/lock`,
    auth: 'required',
    handler: async (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
      try {
        const body = await readJsonBody(req)
        const ip = typeof body?.ip === 'string' ? body.ip.trim() : ''
        if (!isIPv4(ip)) { sendJson(res, 400, { ok: false, error: 'ip 必须是合法 IPv4 地址' }); return }
        const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
        const entry = ctx.fiber?.entry
        if (editor === undefined || entry === undefined) {
          sendJson(res, 501, { ok: false, error: '此 profile 无 configEditor，无法保存锁定' })
          return
        }
        const prevLock = egressMonitor.config.lockedIp || ''
        const prevBlock = egressMonitor.status?.managedBlock?.present ? egressMonitor.status.managedBlock.ips.slice() : []
        const lockResult = await egressMonitor.lock(ip)
        if (!lockResult.ok) {
          sendJson(res, 409, { ok: false, error: lockResult.error || '锁定失败', action: lockResult.action, status: egressMonitor.snapshot() })
          return
        }
        try {
          await editor.edit(entry, (current) => ({
            ...(current && typeof current === 'object' ? current : {}),
            lockedIp: ip,
          }))
        } catch (err) {
          // 持久化失败：尽量把 hosts 恢复/回退到锁定前状态，避免“只改 hosts 未写配置”。
          egressMonitor.config.lockedIp = prevLock
          try {
            if (prevBlock.length > 0) await egressStore.mutate({ type: 'write', ips: prevBlock }, { kind: 'mutation', generation: egressStore.generation })
            else await egressStore.mutate({ type: 'delete' }, { kind: 'mutation', generation: egressStore.generation })
          } catch { /* rollback best effort */ }
          throw err
        }
        sendJson(res, 200, { ok: true, ip, status: egressMonitor.snapshot() })
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err), status: egressMonitor.snapshot() })
      }
    },
  }, `${PLUGIN_ID}: egress lock route`)
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/egress/restore`,
    auth: 'required',
    handler: async (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
      try {
        const body = await readJsonBody(req)
        const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
        const entry = ctx.fiber?.entry
        if (editor === undefined || entry === undefined) {
          sendJson(res, 501, { ok: false, error: '此 profile 无 configEditor，无法保存' })
          return
        }
        await editor.edit(entry, (current) => ({
          ...(current && typeof current === 'object' ? current : {}),
          writeHosts: false,
          lockedIp: '',
        }))
        egressMonitor.config.lockedIp = ''
        const result = await egressMonitor.restore({ skipBackupRestore: body.skipBackupRestore === true })
        sendJson(res, result.ok ? 200 : 409, { ...result, status: egressMonitor.snapshot() })
      } catch (err) {
        const code = err && err.code === 'BODY_TOO_LARGE' ? 413 : 400
        sendJson(res, code, { ok: false, error: err instanceof Error ? err.message : String(err), status: egressMonitor.snapshot() })
      }
    },
  }, `${PLUGIN_ID}: egress restore route`)
  registerRoute({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/egress/repair`,
    auth: 'required',
    handler: async (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
      try {
        const result = await egressMonitor.repair()
        sendJson(res, result.ok ? 200 : 409, { ...result, status: egressMonitor.snapshot() })
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err), status: egressMonitor.snapshot() })
      }
    },
  }, `${PLUGIN_ID}: egress repair route`)

  console.log(`[${PLUGIN_ID}] Vercel Token Pass usage indicator ready on Web UI`)
  return () => {
    egressMonitor.dispose()
    scheduler.dispose()
    service.dispose()
  }
}

const EGRESS_DEFAULTS = { probeEnabled: true, writeHosts: false, intervalMinutes: 5, failThreshold: 2, lockedIp: '' }

/** 读配置时归一化：非法值回退默认并 warn。 */
export function normalizeEgressConfig(raw, warn = () => {}) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const out = { ...EGRESS_DEFAULTS }
  for (const k of ['probeEnabled', 'writeHosts']) {
    if (typeof c[k] === 'boolean') out[k] = c[k]
    else if (c[k] !== undefined) warn(`${PLUGIN_ID}: config.${k} 非法，使用默认`)
  }
  for (const [k, min, max] of [['intervalMinutes', 1, 60], ['failThreshold', 1, 5]]) {
    if (c[k] === undefined) continue
    if (Number.isInteger(c[k]) && c[k] >= min && c[k] <= max) out[k] = c[k]
    else warn(`${PLUGIN_ID}: config.${k} 非法，使用默认`)
  }
  if (typeof c.lockedIp === 'string' && (c.lockedIp === '' || isIPv4(c.lockedIp))) out.lockedIp = c.lockedIp
  else if (c.lockedIp !== undefined && c.lockedIp !== null) warn(`${PLUGIN_ID}: config.lockedIp 非法，使用默认空值`)
  return out
}

/** PUT 校验：只接受 4 个字段的合法值，非法返回错误。 */
export function validateEgressConfig(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: '请求体必须是对象' }
  const out = {}
  for (const k of ['probeEnabled', 'writeHosts']) {
    if (body[k] === undefined) continue
    if (typeof body[k] !== 'boolean') return { ok: false, error: `${k} 必须是布尔值` }
    out[k] = body[k]
  }
  for (const [k, min, max] of [['intervalMinutes', 1, 60], ['failThreshold', 1, 5]]) {
    if (body[k] === undefined) continue
    if (!Number.isInteger(body[k]) || body[k] < min || body[k] > max) {
      return { ok: false, error: `${k} 必须是 ${min}–${max} 的整数` }
    }
    out[k] = body[k]
  }
  if (body.lockedIp !== undefined) {
    if (typeof body.lockedIp !== 'string' || (body.lockedIp !== '' && !isIPv4(body.lockedIp))) {
      return { ok: false, error: 'lockedIp 必须是合法 IPv4 地址或空字符串' }
    }
    out.lockedIp = body.lockedIp
  }
  return { ok: true, config: out }
}

function resolveProfileRoot(ctx) {
  try {
    const pc = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    if (pc && typeof pc.dir === 'string' && pc.dir.length > 0) return pc.dir
  } catch { /* ignore */ }
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  return path.join(os.homedir(), '.dsh')
}

export function getHostsStore(platform, ctx) {
  const profileRoot = resolveProfileRoot(ctx)
  const hostsPath = platform.hostsPath
    || (process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts')
  let store = HostsStore.current()
  // 热升级（plugin_manager 热更新但未完整重启）时 globalThis 里可能仍是旧版模块创建的实例：
  // 仅比较路径会复用缺方法的旧原型（如 repairHosts 不存在）。同一 hosts/profile 目标上
  // 不重建实例，而是把旧实例的 prototype 升级到当前类并保留 queue/generation/frozen，
  // 避免旧 monitor 的在途写与新实例各用一条队列而互相覆盖。
  if (store === undefined || store.hostsPath !== hostsPath || store.profileRoot !== profileRoot) {
    store = new HostsStore({ hostsPath, profileRoot, platform: process.platform })
    HostsStore.attach(store)
    return store
  }
  if (
    store.version !== HOSTS_STORE_VERSION
    || typeof store.repairHosts !== 'function'
    || typeof store.readOnly !== 'function'
  ) {
    // 用当前构造函数生成一份字段模板：旧实例缺的字段（含未来版本新增字段）补默认值，
    // 已有的 queue/generation/frozen 等运行态字段原样保留。
    const template = new HostsStore({ hostsPath, profileRoot, platform: process.platform })
    for (const key of Object.keys(template)) {
      if (store[key] === undefined) store[key] = template[key]
    }
    Object.setPrototypeOf(store, HostsStore.prototype)
    store.version = HOSTS_STORE_VERSION
    HostsStore.attach(store)
  }
  return store
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        const err = new Error('请求体过大（上限 64KB）')
        err.code = 'BODY_TOO_LARGE'
        reject(err)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

async function respond(res, service, scheduler, force, reason) {
  try {
    if (force) await scheduler.refreshNow(reason)
    const snapshot = await service.snapshot(false, reason)
    sendJson(res, 200, snapshot)
  } catch (err) {
    sendJson(res, 500, {
      fetchedAt: null,
      configured: true,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      plan: null,
      window: null,
    })
  }
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}
