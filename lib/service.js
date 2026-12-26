import { resolveKey } from './credentials.js'
import { fetchCredits } from './fetch.js'
import { normalizeCredits } from './normalize.js'
import { CREDITS_URL, FETCH_TIMEOUT_MS } from './types.js'

export const UNCONFIGURED = '未配置 Vercel AI Gateway API Key。请到 设置 → 模型 为 vercel-ai-gateway 填写 VERCEL_AI_GATEWAY_API_KEY。'

const INIT_HEARTBEAT_MS = 2 * 60 * 1000
/** 失败快照的冷却期：期间轮询读错误快照，过后自动重试（避免出错时每 15s 打一次接口）。 */
const ERROR_RETRY_MS = 30_000

/**
 * 额度服务：凭据解析 → 拉接口 → 归一化 → 快照缓存 → 旧快照兜底。
 * 返回给浏览器的快照**永远不含 key**。
 *
 * 状态机（复核 B1/B2/S3 修正后）：
 *   - `latest`     只存成功快照（ok:true，含 stale 兜底快照）；
 *   - `latestError` 存失败快照并带时间，冷却 errorRetryMs 后自动重试；
 *   - 未配置 Key 不缓存，且会清空 latest/latestError（移除 Key 后轮询立即反映「未配置」）；
 *   - 并发调用共享同一个 in-flight Promise（prewarm 与首个 /status 不会双请求）；
 *   - dispose 后 in-flight 结果不再写入状态。
 */
export class UsageService {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.fetchImpl = options.fetchImpl ?? fetch
    this.env = options.env ?? process.env
    this.timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS
    this.url = options.url ?? CREDITS_URL
    this.errorRetryMs = options.errorRetryMs ?? ERROR_RETRY_MS
    this.latest = undefined
    this.latestError = undefined
    this.lastOk = undefined
    this.inflight = undefined
    this.epoch = 0
    /** "init" 期间返回加载态，避免 DSH 重启后客户端先闪一下「未配置」。 */
    this.phase = 'init'
    this.heartbeatMs = INIT_HEARTBEAT_MS
  }

  async keys() {
    return resolveKey(this.ctx?.get?.('credentials'), this.env)
  }

  /** 等凭据服务把 .credentials.yaml 读进来（最多 maxWaitMs），然后预热第一份快照。 */
  async prewarm(maxWaitMs = 750) {
    const startedAt = Date.now()
    let key
    while (Date.now() - startedAt < maxWaitMs) {
      key = await this.keys()
      if (key !== undefined) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    this.phase = 'ready'
    if (key === undefined) return
    await this.fetchAll('startup')
  }

  markReady() {
    this.phase = 'ready'
  }

  /**
   * 返回快照。force=false 优先读 Host 最近一次成功结果；失败快照只在冷却期内返回，
   * 之后自动重试。force=true（后台刷新/点击刷新）直接打 Vercel。
   */
  async snapshot(force = false, reason = force ? 'manual' : 'startup') {
    if (!force) {
      if (this.latest !== undefined) {
        return { ...this.latest, heartbeatMs: this.heartbeatMs, phase: 'ready' }
      }
      if (this.latestError !== undefined && Date.now() - this.latestError.at < this.errorRetryMs) {
        return { ...this.latestError.snap, heartbeatMs: this.heartbeatMs, phase: 'ready' }
      }
    }
    if (this.phase === 'init') {
      return {
        phase: 'init',
        heartbeatMs: this.heartbeatMs,
        fetchedAt: null,
        configured: false,
        ok: false,
        plan: null,
        window: null,
        reason,
      }
    }
    return this.fetchAll(reason)
  }

  /** 组一份 JSON 可序列化的快照。 */
  base(fields) {
    return {
      phase: 'ready',
      heartbeatMs: this.heartbeatMs,
      ...fields,
    }
  }

  /** 并发调用共享一次真实请求；dispose 后结果不落状态。 */
  async fetchAll(reason) {
    if (this.inflight !== undefined) return this.inflight
    const epoch = this.epoch
    const promise = this.fetchAllInner(reason, epoch).finally(() => {
      if (this.inflight === promise) this.inflight = undefined
    })
    this.inflight = promise
    return promise
  }

  async fetchAllInner(reason, epoch) {
    const key = await this.keys()
    if (epoch !== this.epoch) return this.loadingOrSnapshot(reason)
    if (key === undefined) {
      // 没有 Key：清掉旧数据与错误快照，下次轮询立即得到「未配置」（复核 B1）
      this.latest = undefined
      this.latestError = undefined
      this.lastOk = undefined
      return this.base({
        fetchedAt: null,
        configured: false,
        ok: false,
        error: UNCONFIGURED,
        plan: null,
        window: null,
        reason,
      })
    }
    try {
      const payload = await fetchCredits(key.value, {
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
        url: this.url,
      })
      const normalized = normalizeCredits(payload)
      if (epoch !== this.epoch) return this.loadingOrSnapshot(reason)
      const snap = this.base({
        fetchedAt: Date.now(),
        reason,
        configured: true,
        ...normalized,
      })
      this.lastOk = snap
      // 成功快照（含 stale 兜底快照，它保留 ok:true）覆盖旧错误快照
      this.latest = snap
      this.latestError = undefined
      return snap
    } catch (err) {
      if (typeof this.onFailure === 'function') {
        try { this.onFailure(err && typeof err.kind === 'string' ? err.kind : 'unknown') } catch { /* ignore */ }
      }
      if (epoch !== this.epoch) return this.loadingOrSnapshot(reason)
      return this.failure(err, reason)
    }
  }

  /** dispose 期间完成的 in-flight 请求：不写状态，只给调用方一个安全快照。 */
  loadingOrSnapshot(reason) {
    return {
      phase: this.phase,
      heartbeatMs: this.heartbeatMs,
      fetchedAt: null,
      configured: false,
      ok: false,
      plan: null,
      window: null,
      reason,
    }
  }

  /**
   * 失败处理：
   *   - auth（401/403）与普通 4xx：直接报错，**不**拿旧快照掩盖；
   *   - 网络/超时/429/5xx/解析/结构/余额暂不可读：有旧成功快照就返回旧数据并标注 stale；
   *   - 无旧快照：返回错误快照（plan/window 为 null），记入 latestError 并清掉 latest。
   */
  failure(err, reason) {
    const message = err instanceof Error ? err.message : String(err)
    const kind = err && typeof err.kind === 'string' ? err.kind : 'unknown'
    const staleAllowed = kind !== 'auth' && kind !== 'http'
    if (staleAllowed && this.lastOk !== undefined) {
      const stale = {
        ...this.lastOk,
        reason,
        heartbeatMs: this.heartbeatMs,
        stale: true,
        error: `可能过期：${message}`,
      }
      // 旧快照也是「当前有效快照」（ok:true + stale），让轮询同样看到「可能过期」
      this.latest = stale
      this.latestError = undefined
      return stale
    }
    // 鉴权/4xx 之后不再保留旧快照：后续瞬态错误也不能把旧额度「复活」（复核 P3）
    this.lastOk = undefined
    const snap = this.base({
      fetchedAt: null,
      configured: true,
      ok: false,
      error: message,
      plan: null,
      window: null,
      reason,
    })
    // 失败快照不留在 latest 里（否则轮询永远读错误态）；冷却期后自动重试（复核 B2）
    this.latest = undefined
    this.latestError = { snap, at: Date.now() }
    return snap
  }

  dispose() {
    this.epoch++
    this.inflight = undefined
    this.latest = undefined
    this.latestError = undefined
    this.lastOk = undefined
    this.phase = 'init'
  }
}
