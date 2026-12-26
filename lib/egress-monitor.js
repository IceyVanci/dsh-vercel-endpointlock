/**
 * 出口监控：定时（默认 5 分钟）多解析器候选 + TCP/TLS 探测 → 决策 → 经 HostsStore 写/删托管块。
 * 所有文件变更走 monitor 的 store（进程级单例串行队列）；异常隔离，不影响用量条。
 */
import {
  resolveCandidates, resolve6Info, probeCandidates, probeIp, isIPv4,
  PUBLIC_RESOLVERS, RESOLVE_TIMEOUT_MS, PROBE_TIMEOUT_MS,
} from './egress-probe.js'
import { renderBlock } from './hosts-file.js'
import https from 'node:https'

export const ROUND_BUDGET_MS = 8000
const MIN_RETRY_MS = 60_000

/** 纯决策：返回 { intent:{type:'write',ips}|{type:'delete'}|{type:'none'}, action, fastRetry?, warnings? }。 */
export function decideEgress(s) {
  const { writeHosts, probeEnabled, failThreshold, lockedIp } = s.config
  if (s.frozen) return { intent: { type: 'none' }, action: s.frozen.action, warnings: ['frozen'] }
  if (s.encodingIssue) return { intent: { type: 'none' }, action: 'unsupported_hosts_encoding' }
  if (lockedIp) {
    if (!s.platform.supported || !s.platform.writeHostsSupported) return { intent: { type: 'none' }, action: 'unsupported' }
    if (!s.platform.writable) return { intent: { type: 'none' }, action: 'no_permission' }
    if (s.aaaaPresent) return { intent: { type: 'none' }, action: 'locked_aaaa_conflict', warnings: ['aaaa_present'] }
    const lockedHealthy = s.healthy.includes(lockedIp)
    return {
      intent: { type: 'write', ips: [lockedIp] },
      action: lockedHealthy ? 'locked' : 'locked_unhealthy',
      warnings: lockedHealthy ? [] : ['locked_unhealthy'],
    }
  }
  if (!writeHosts || !probeEnabled) return { intent: { type: 'none' }, action: 'disabled' }
  if (!s.platform.supported || !s.platform.writeHostsSupported) return { intent: { type: 'none' }, action: 'unsupported' }
  if (!s.platform.writable) return { intent: { type: 'none' }, action: 'no_permission' }
  if (s.aaaaPresent) return { intent: { type: 'delete' }, action: 'aaaa_present' }
  if (s.aaaaUnknown) return { intent: { type: 'none' }, action: 'aaaa_unknown' }
  if (s.candidates.length === 0) return { intent: { type: 'none' }, action: 'no_candidates' }
  if (s.healthy.length === 0) return { intent: { type: 'delete' }, action: 'all_unhealthy' }
  const healthy = new Set(s.healthy)
  const sys = s.systemIps || []
  if (sys.length > 0 && sys.every((ip) => healthy.has(ip))) return { intent: { type: 'delete' }, action: 'system_healthy' }
  if (sys.length > 0 && !s.systemError) {
    const fails = (ip) => s.ipState.get(ip)?.failures || 0
    const dead = sys.some((ip) => fails(ip) >= failThreshold)
    const suspect = sys.some((ip) => fails(ip) > 0 && fails(ip) < failThreshold)
    if (!dead && suspect) {
      const block = s.blockIps
      if (block === null) return { intent: { type: 'none' }, action: 'system_suspect', fastRetry: true }
      if (block.every((ip) => healthy.has(ip))) return { intent: { type: 'none' }, action: 'system_suspect', fastRetry: true }
      return { intent: { type: 'write', ips: s.healthy.slice(0, 4) }, action: 'written', fastRetry: true }
    }
  }
  return { intent: { type: 'write', ips: s.healthy.slice(0, 4) }, action: 'written' }
}

export class EgressMonitor {
  constructor({ config, platform, store, logger, now = () => Date.now(), deps = {}, lookup = null, flushDns = null, verifyHttps = null }) {
    this.config = config
    this.platform = platform
    this.store = store
    this.logger = logger || console
    this.now = now
    this.deps = {
      resolveCandidates: deps.resolveCandidates || resolveCandidates,
      resolve6Info: deps.resolve6Info || resolve6Info,
      probeCandidates: deps.probeCandidates || probeCandidates,
      probeIp: deps.probeIp || probeIp,
      resolvers: deps.resolvers || PUBLIC_RESOLVERS,
      resolveTimeoutMs: deps.resolveTimeoutMs || RESOLVE_TIMEOUT_MS,
      probeTimeoutMs: deps.probeTimeoutMs || PROBE_TIMEOUT_MS,
      verifyHttps: deps.verifyHttps || verifyHttps || ((host) => defaultVerifyHttps(host)),
      delay: deps.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    }
    this.lookup = lookup
    this.flushDns = flushDns
    this.ipState = new Map()
    this.cleanup = null
    this.timer = null
    this.disposed = false
    this.running = false
    this.pendingReason = null
    this.lastFailureTrigger = 0
    this.fastRetry = false
    this.log = []
    this.status = this._base()
  }

  _base() {
    return {
      config: { ...this.config }, lockedIp: this.config.lockedIp || '', platform: { ...this.platform }, lastRunAt: null, nextRunAt: null, reason: null,
      systemAnswer: null, resolvers: [], probe: { healthy: [], unhealthy: [] }, managedBlock: null,
      backupPath: this.store.backupPath, cleanup: this.cleanup, frozen: this.store.frozen || null,
      encodingIssue: null, verify: null,
      action: null, error: null, warnings: [], log: this.log,
    }
  }

  _pushLog(entry) {
    this.log.push({ at: this.now(), ...entry })
    if (this.log.length > 30) this.log.splice(0, this.log.length - 30)
  }

  async start() {
    await this.cleanupPass()
    if (this.store.frozen) this.status.action = this.store.frozen.action
    if (this.disposed || (!this.config.probeEnabled && !this.config.lockedIp)) return
    this.arm(1000)
  }

  /** 1a/1b 的 apply 一次性清理 pass（不探测）；frozen 时被 store 拦下。 */
  async cleanupPass() {
    if (this.config.lockedIp) {
      this.cleanup = { state: 'ok', action: 'locked', at: this.now() }
      return this.cleanup
    }
    if (this.config.probeEnabled && this.config.writeHosts) return null
    const st = await this.store.readOnly()
    const hasBlock = st.ok && st.analysis.hasBlock
    if (!this.platform.supported || !this.platform.writable) {
      this.cleanup = { state: hasBlock ? 'failed' : 'ok', action: hasBlock ? (!this.platform.supported ? 'unsupported' : 'no_permission') : 'disabled', at: this.now() }
      return this.cleanup
    }
    const res = await this.store.mutate({ type: 'delete' }, { kind: 'mutation', generation: this.store.generation })
    if (res.skipped === 'frozen') {
      this.cleanup = { state: 'skipped', action: res.action || this.store.frozen?.action || null, at: this.now() }
      return this.cleanup
    }
    this.cleanup = { state: res.ok ? 'ok' : 'failed', action: res.ok ? 'disabled' : (res.action || 'error'), error: res.error || null, at: this.now() }
    if (res.ok) this.status.action = 'disabled'
    return this.cleanup
  }

  arm(delay) {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    this.status.nextRunAt = this.now() + delay
    this.timer = setTimeout(() => { this.timer = null; void this.trigger('interval') }, delay)
    this.timer.unref?.()
  }

  trigger(reason = 'manual', force = false) {
    if (this.disposed) return Promise.resolve(this.status)
    if (!this.config.probeEnabled && !this.config.lockedIp && !force) return Promise.resolve(this.status)
    if (this.running) { this.pendingReason = reason; return Promise.resolve(this.status) }
    return this.runOnce(reason)
  }

  async runOnce(reason) {
    this.running = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    try {
      await this.doRun(reason)
    } catch (err) {
      this.status.error = err && err.message ? err.message : String(err)
      this.status.action = 'error'
    } finally {
      this.running = false
      if (!this.disposed) {
        const interval = Math.max(1, Number(this.config.intervalMinutes) || 5) * 60_000
        const delay = this.fastRetry ? Math.min(interval, MIN_RETRY_MS) : interval
        this.arm(delay)
      }
      if (this.pendingReason && !this.disposed) {
        const next = this.pendingReason
        this.pendingReason = null
        void this.runOnce(next)
      }
    }
    return this.status
  }

  async doRun(reason) {
    const started = this.now()
    const intervalMs = Math.max(1, Number(this.config.intervalMinutes) || 5) * 60_000
    const [cand, aaaa] = await Promise.all([
      this.deps.resolveCandidates({ resolvers: this.deps.resolvers, timeoutMs: this.deps.resolveTimeoutMs }),
      this.deps.resolve6Info({ resolvers: this.deps.resolvers, timeoutMs: this.deps.resolveTimeoutMs }).catch(() => ({ aaaaPresent: false, aaaaUnknown: true })),
    ])
    const lockedIp = this.config.lockedIp || ''
    const probeIps = [...new Set([...cand.candidates, ...(lockedIp ? [lockedIp] : [])])]
    let probe = { healthy: [], unhealthy: [], results: [] }
    if (probeIps.length > 0) {
      probe = await this.deps.probeCandidates(probeIps, { timeoutMs: this.deps.probeTimeoutMs })
    }
    const badSet = new Set(probe.unhealthy.map((u) => u.ip))
    const candSet = new Set(probeIps)
    for (const ip of probeIps) {
      const prev = this.ipState.get(ip) || { failures: 0 }
      this.ipState.set(ip, badSet.has(ip)
        ? { failures: prev.failures + 1, lastError: probe.unhealthy.find((u) => u.ip === ip)?.error || 'error', lastSeenAt: started }
        : { failures: 0, lastError: null, lastSeenAt: started })
    }
    for (const [ip, st] of this.ipState) {
      if (!candSet.has(ip) && started - (st.lastSeenAt || 0) > 2 * intervalMs) this.ipState.delete(ip)
    }
    const ro = await this.store.readOnly()
    const warnings = []
    let blockIps = null
    let encodingIssue = null
    if (!ro.ok) warnings.push(`${ro.action}${ro.error ? `:${ro.error}` : ''}`)
    else if (ro.analysis.encoding !== 'ok') {
      encodingIssue = ro.analysis.encodingIssue || { kind: 'unknown' }
      warnings.push('unsupported_hosts_encoding')
    }
    else if (ro.analysis.corrupt || ro.analysis.incomplete) warnings.push('corrupt_block')
    else if (ro.analysis.hasBlock) blockIps = ro.analysis.blockIps

    const decision = decideEgress({
      config: this.config, platform: this.platform, frozen: this.store.frozen,
      encodingIssue,
      aaaaPresent: aaaa.aaaaPresent, aaaaUnknown: aaaa.aaaaUnknown,
      candidates: cand.candidates, healthy: probe.healthy, systemIps: cand.system.ips, systemError: cand.system.error,
      ipState: this.ipState, failThreshold: this.config.failThreshold, blockIps,
    })
    warnings.push(...(decision.warnings || []))

    let action = decision.action
    let error = null
    let verify = null
    if (decision.intent.type !== 'none') {
      const res = await this.store.mutate(decision.intent, { kind: 'mutation', generation: this.store.generation })
      if (res.skipped) { action = res.action || decision.action }
      else if (!res.ok) {
        action = res.action || action; error = res.error || null; warnings.push(`nominal:${decision.action}`)
        if (res.action === 'unsupported_hosts_encoding' || action === 'unsupported_hosts_encoding') {
          encodingIssue = encodingIssue || { kind: 'unknown' }
        }
      } else {
        if (res.action === 'written') action = decision.action === 'locked' || decision.action === 'locked_unhealthy' ? decision.action : 'written'
        else action = decision.action
        if (decision.intent.type === 'write') blockIps = decision.intent.ips.slice()
        else if (decision.intent.type === 'delete') blockIps = null
        if (!res.unchanged) {
          // 生效验证：flushdns（失败只告警）→ 写入时 lookup 确认 → 实际 HTTPS 验证
          if (typeof this.flushDns === 'function') {
            try { await this.flushDns() } catch (e) { warnings.push(`flushdns_failed:${(e && (e.code || e.message)) || 'error'}`) }
          }
          if (decision.intent.type === 'write' && typeof this.lookup === 'function') {
            const want = new Set(decision.intent.ips)
            let seen = null
            const backoff = [200, 500, 1000]
            for (let i = 0; i < 3; i += 1) {
              try { seen = await this.lookup() } catch (e) { seen = null; warnings.push(`lookup_failed:${(e && e.code) || 'error'}`) }
              if (Array.isArray(seen) && seen.some((ip) => want.has(ip))) break
              if (i < 2) await this.deps.delay(backoff[i])
            }
            const lookupOk = Array.isArray(seen) && seen.some((ip) => want.has(ip))
            verify = { lookup: lookupOk ? 'ok' : 'mismatch', https: null }
            if (!lookupOk) warnings.push('lookup_mismatch')
            else {
              try {
                const v = await this.deps.verifyHttps('ai-gateway.vercel.sh')
                verify.https = v && v.ok ? 'ok' : 'failed'
                if (!v || !v.ok) warnings.push(`https_verify_failed:${(v && v.error) || 'error'}`)
              } catch (e) {
                verify.https = 'failed'
                warnings.push(`https_verify_failed:${(e && (e.code || e.message)) || 'error'}`)
              }
            }
          }
        }
      }
    } else if (decision.action === 'disabled') {
      action = this.cleanup?.action && this.cleanup.state === 'failed' ? this.cleanup.action : 'disabled'
    }
    if (this.store.frozen) { action = this.store.frozen.action; error = null }

    this.status = {
      ...this._base(),
      lastRunAt: started, nextRunAt: null, reason,
      systemAnswer: { ips: cand.system.ips, error: cand.system.error, aaaaPresent: aaaa.aaaaPresent, aaaaUnknown: aaaa.aaaaUnknown },
      resolvers: cand.resolvers,
      lockedIp,
      probe: {
        healthy: probe.healthy,
        unhealthy: probe.unhealthy.map((u) => ({ ...u, failures: this.ipState.get(u.ip)?.failures || 0, dead: (this.ipState.get(u.ip)?.failures || 0) >= this.config.failThreshold, lastSeenAt: this.ipState.get(u.ip)?.lastSeenAt || 0 })),
        results: (probe.results || []).map((r) => ({
          ...r,
          failures: this.ipState.get(r.ip)?.failures || 0,
          dead: (this.ipState.get(r.ip)?.failures || 0) >= this.config.failThreshold,
          lastSeenAt: this.ipState.get(r.ip)?.lastSeenAt || 0,
        })),
      },
      managedBlock: blockIps === null ? { present: false, ips: [], preview: '' } : { present: true, ips: blockIps, preview: renderBlock(blockIps) },
      cleanup: this.cleanup, frozen: this.store.frozen || null, encodingIssue, verify, action, error, warnings,
    }
    this.fastRetry = Boolean(decision.fastRetry)
    this._pushLog({ action, reason, healthy: probe.healthy, unhealthy: probe.unhealthy.map((u) => u.ip) })
  }

  /** 额度请求超时/网络失败时触发（30s 节流）。 */
  onCreditsFailure(kind) {
    if (kind !== 'timeout' && kind !== 'network') return
    if (!this.config.probeEnabled) return
    const t = this.now()
    if (t - this.lastFailureTrigger < 30_000) return
    this.lastFailureTrigger = t
    void this.trigger('credits-failure').catch(() => {})
  }

  /** 用户显式选择：先复核 SNI/TLS 可达，再立即把 hosts 托管块写成该单 IP；随后由配置持久化保持。 */
  async lock(ip) {
    if (!isIPv4(ip)) return { ok: false, action: 'invalid_ip', error: '无效的 IPv4 地址' }
    if (this.store.frozen) return { ok: false, action: this.store.frozen.action || 'frozen', error: 'hosts 写保护已冻结，请先修复/解除冻结' }
    if (!this.platform.supported || !this.platform.writeHostsSupported) return { ok: false, action: 'unsupported', error: '当前平台不支持自动写 hosts' }
    if (!this.platform.writable) return { ok: false, action: 'no_permission', error: '当前无 hosts 写权限' }
    let probe
    try { probe = await this.deps.probeIp(ip, { timeoutMs: this.deps.probeTimeoutMs }) }
    catch (err) { probe = { ok: false, error: (err && (err.code || err.message)) || String(err) } }
    if (!probe.ok) {
      // 把这次重新复核失败写回当前快照，列表立即变成红色不可达，而不是只弹一条底部消息。
      const ps = this.status && this.status.probe ? this.status.probe : { healthy: [], unhealthy: [], results: [] }
      const lat = probe.latencyMs ?? null
      const err = probe.error || 'error'
      const results = Array.isArray(ps.results) ? ps.results.slice() : []
      const idx = results.findIndex((r) => r.ip === ip)
      const failed = { ip, ok: false, error: err, latencyMs: lat, failures: 0, dead: false, lastSeenAt: this.now() }
      if (idx >= 0) results[idx] = { ...results[idx], ok: false, error: err, latencyMs: lat }
      else results.push(failed)
      const healthy = (ps.healthy || []).filter((x) => x !== ip)
      const unhealthy = (ps.unhealthy || []).filter((u) => u.ip !== ip).concat([{ ip, error: err, latencyMs: lat }])
      this.status = { ...this.status, lastRunAt: this.now(), probe: { ...ps, healthy, unhealthy, results } }
      return { ok: false, action: 'unreachable', error: `该 IP 当前不可达（${err}）`, latencyMs: lat }
    }
    const res = await this.store.mutate({ type: 'write', ips: [ip] }, { kind: 'mutation', generation: this.store.generation })
    if (!res.ok) return { ok: false, action: res.action || 'write_failed', error: res.error || null, result: res }
    this.config.lockedIp = ip
    this.status = {
      ...this.status, config: { ...this.config }, lockedIp: ip,
      managedBlock: { present: true, ips: [ip], preview: renderBlock([ip]) }, action: 'locked', error: null,
    }
    if (typeof this.flushDns === 'function') {
      try { await this.flushDns() } catch (e) { this.status.warnings = [...(this.status.warnings || []), `flushdns_failed:${(e && (e.code || e.message)) || 'error'}`] }
    }
    return { ok: true, action: 'locked', ip, latencyMs: probe.latencyMs ?? null }
  }

  async restore({ skipBackupRestore = false } = {}) {
    const res = await this.store.restoreConfirm({ skipBackupRestore, generation: this.store.generation })
    this.status.action = res.ok ? 'disabled' : (res.action || this.status.action)
    if (res.ok) {
      this.config.lockedIp = ''
      this.status.lockedIp = ''
      this.status.managedBlock = { present: false, ips: [], preview: '' }
      this.status.error = null
    } else if (res.error) this.status.error = res.error
    this.status.frozen = this.store.frozen || null
    return res
  }

  /** 显式修复 hosts 编码（备份原始字节后清理 NUL 前缀 / UTF-16→UTF-8）。 */
  async repair() {
    const res = await this.store.repairHosts()
    if (res.ok) {
      // 成功即消除“编码异常”态：changed=false 时也把旧 action 从 unsupported_hosts_encoding 挪开，
      // 否则设置页的红字/修复按钮仍会按 action 条件渲染。
      let action = res.changed ? 'repaired' : (this.status.action === 'unsupported_hosts_encoding' ? 'encoding_ok' : this.status.action)
      let error = null
      // 修复成功后立即按当前 hosts 重算编码/告警/托管块，不依赖下一次探测：
      // 页面在 repair 回执后的 GET /egress 就必须看不到旧的 encodingIssue 与修复入口。
      const warnings = (this.status.warnings || []).filter((w) => w !== 'unsupported_hosts_encoding' && w !== 'frozen')
      let encodingIssue = null
      let managedBlock = this.status.managedBlock
      const ro = await this.store.readOnly()
      if (!ro.ok) {
        warnings.push(`${ro.action}${ro.error ? `:${ro.error}` : ''}`)
        action = ro.action || 'read_failed'
        error = ro.error || null
      } else if (ro.analysis.encoding !== 'ok') {
        encodingIssue = ro.analysis.encodingIssue || { kind: 'unknown' }
        action = 'unsupported_hosts_encoding'
        if (!warnings.includes('unsupported_hosts_encoding')) warnings.push('unsupported_hosts_encoding')
      } else {
        if (ro.analysis.corrupt || ro.analysis.incomplete) {
          if (!warnings.includes('corrupt_block')) warnings.push('corrupt_block')
        } else {
          const ips = ro.analysis.hasBlock ? ro.analysis.blockIps : null
          managedBlock = ips === null ? { present: false, ips: [], preview: '' } : { present: true, ips, preview: renderBlock(ips) }
        }
      }
      this.status = { ...this.status, action, error, encodingIssue, warnings, managedBlock }
    } else {
      this.status.action = res.action || this.status.action
      this.status.error = res.error || null
      if (res.encodingIssue) this.status.encodingIssue = res.encodingIssue
    }
    this.status.frozen = this.store.frozen || null
    return res
  }

  snapshot() {
    return { ...this.status, frozen: this.store.frozen || null, config: { ...this.config }, platform: { ...this.platform } }
  }

  dispose() {
    this.disposed = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }
}

/** 实际 HTTPS 验证：走系统解析（hosts 生效后），任意 HTTP 状态码即视为可达。 */
function defaultVerifyHttps(domain) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const req = https.get({ host: domain, servername: domain, path: '/', timeout: 5000, rejectUnauthorized: true }, (res) => {
      res.resume()
      finish({ ok: true, status: res.statusCode })
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    req.on('error', (err) => finish({ ok: false, error: err && (err.code || err.message) ? (err.code || err.message) : 'error' }))
  })
}
