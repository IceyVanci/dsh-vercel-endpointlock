import { PROVIDER } from './types.js'

export const IDLE_DELAY_MS = 15_000
export const RUNNING_REFRESH_INTERVAL_MS = 30_000
export const HEARTBEAT_MIN_MS = 2 * 60 * 1000
export const HEARTBEAT_MAX_MS = 24 * 60 * 60 * 1000
/** 重置时刻之后再多等 30 秒再拉，避免刚好卡在边界上拿到旧周期的值。 */
export const RESET_REFRESH_DELAY_MS = 30_000

export function nextHeartbeatMs(current) {
  if (!Number.isFinite(current) || current <= 0) return HEARTBEAT_MIN_MS
  return Math.min(current * 2, HEARTBEAT_MAX_MS)
}

/** 只有当前模型来自 Vercel AI Gateway 时才参与运行中轮询。 */
export function providerEligible(provider) {
  return provider === PROVIDER
}

export const systemClock = {
  now: () => Date.now(),
  timeout(callback, delay) {
    const id = setTimeout(callback, delay)
    return () => clearTimeout(id)
  },
}

/**
 * 下一次「重置后刷新」的触发时刻：取 5 小时窗口与月度额度里最早的一个未来重置时刻
 * （各自 + 30s）。已经过去的重置时刻忽略；没有任何可用时刻返回 undefined。
 */
export function computeResetFireAt(snap, now) {
  if (snap === undefined || snap === null || snap.ok !== true || snap.stale === true) return undefined
  const resets = []
  if (snap.window && Number.isFinite(snap.window.resetsAt)) resets.push(snap.window.resetsAt)
  if (snap.plan && Number.isFinite(snap.plan.resetsAt)) resets.push(snap.plan.resetsAt)
  let earliest
  for (const at of resets) {
    const fireAt = at + RESET_REFRESH_DELAY_MS
    if (fireAt <= now) continue
    if (earliest === undefined || fireAt < earliest) earliest = fireAt
  }
  return earliest
}

const DEFAULT_AGENT_KEY = '__default__'

/**
 * 刷新调度（照 dsh-minimax-usage 的节奏，按单个 provider 简化）：
 *   - 跑在 vercel-ai-gateway 上的 Agent 运行期间：每 30s 强制拉一次；
 *   - 整轮回到空闲且这轮用过该 provider：15s 后拉一次，心跳从 2 分钟起翻倍（上限 24h）；
 *   - 快照带回重置时刻：在最早的重置时刻 + 30s 再拉一次（翻页刷新）。
 * 客户端轮询只读 Host 快照，不触发网络请求。
 */
export class RefreshScheduler {
  constructor(target, clock = systemClock) {
    this.target = target
    this.clock = clock
    this.dirty = false
    this.runningAgents = new Set()
    this.eligibleRunningAgents = new Set()
    this.idleCancel = undefined
    this.heartbeatCancel = undefined
    this.runningCancel = undefined
    this.resetCancel = undefined
    this.resetFireAt = undefined
    this.prefetching = false
    this.disposed = false
    this.pending = undefined
    this.heartbeatMs = HEARTBEAT_MIN_MS
    this.armHeartbeat()
  }

  markDirty() {
    if (this.disposed) return
    this.dirty = true
  }

  resolveAgentKey(agentId) {
    if (agentId !== undefined) return agentId
    if (this.runningAgents.has(DEFAULT_AGENT_KEY)) return DEFAULT_AGENT_KEY
    if (this.runningAgents.size === 1) {
      for (const key of this.runningAgents) return key
    }
    return DEFAULT_AGENT_KEY
  }

  /**
   * 观察一次 LLM 请求的 provider。是否「用过 Vercel」由 provider 决定；
   * 只有该 Agent 正在运行时才进入 30s 轮询。
   */
  observeProvider(eligible, agentId) {
    if (this.disposed) return
    const key = this.resolveAgentKey(agentId)
    if (!eligible) {
      this.eligibleRunningAgents.delete(key)
      this.syncRunningRefresh()
      return
    }
    this.markDirty()
    if (this.runningAgents.has(key)) {
      this.eligibleRunningAgents.add(key)
      this.syncRunningRefresh()
    }
  }

  onRunning(agentId) {
    if (this.disposed) return
    const key = agentId ?? DEFAULT_AGENT_KEY
    if (this.runningAgents.has(key)) return
    const wasRunning = this.runningAgents.size > 0
    this.runningAgents.add(key)
    this.eligibleRunningAgents.delete(key)
    this.clearIdleTimer()
    if (!wasRunning) this.clearHeartbeat()
    this.syncRunningRefresh()
  }

  onIdle(agentId) {
    if (this.disposed) return
    const key = agentId ?? DEFAULT_AGENT_KEY
    this.runningAgents.delete(key)
    this.eligibleRunningAgents.delete(key)
    this.syncRunningRefresh()
    // 还有别的 Agent 在跑：不挂全局空闲刷新
    if (this.runningAgents.size > 0) return
    this.armHeartbeat()
    if (!this.dirty) return
    this.clearIdleTimer()
    this.idleCancel = this.clock.timeout(() => {
      this.idleCancel = undefined
      this.fire('turn-idle', true)
    }, IDLE_DELAY_MS)
  }

  async refreshNow(reason) {
    if (this.disposed) return
    this.clearIdleTimer()
    await this.prefetch(reason, false)
  }

  dispose() {
    this.disposed = true
    if (this.pending !== undefined) {
      for (const waiter of this.pending.waiters ?? []) waiter.resolve()
      this.pending = undefined
    }
    this.clearIdleTimer()
    this.clearHeartbeat()
    this.clearRunningRefresh()
    this.clearResetRefresh()
    this.runningAgents.clear()
    this.eligibleRunningAgents.clear()
    this.dirty = false
  }

  async prefetch(reason, resetHeartbeat) {
    if (this.disposed) return
    if (this.prefetching) {
      // 正在刷新的这一轮结束后补做一次；调用方等待补做完成（复核 S4/P4）
      if (this.pending === undefined) {
        return new Promise((resolve, reject) => {
          this.pending = { reason, resetHeartbeat, waiters: [{ resolve, reject }] }
        })
      }
      this.pending.reason = reason
      this.pending.resetHeartbeat = this.pending.resetHeartbeat || resetHeartbeat
      return new Promise((resolve, reject) => {
        this.pending.waiters.push({ resolve, reject })
      })
    }
    this.prefetching = true
    try {
      let snap
      try {
        snap = await this.target.snapshot(true, reason)
      } catch (err) {
        // target 直接抛错（防御性，正常 service 不会走到）：同样回落最短心跳后原样抛出
        this.heartbeatMs = HEARTBEAT_MIN_MS
        throw err
      }
      if (this.disposed) return
      if (reason === 'turn-idle') this.dirty = false
      const healthy = snap !== null && snap !== undefined && snap.ok === true && snap.stale !== true
      if (healthy) {
        if (resetHeartbeat) this.heartbeatMs = HEARTBEAT_MIN_MS
        else if (reason === 'heartbeat') this.heartbeatMs = nextHeartbeatMs(this.heartbeatMs)
      } else {
        // 任何非健康快照（含 interval-reset / manual 的失败或 stale）都回到最短心跳，
        // 2 分钟后自动重试（复核 B2、第三轮 B1）
        this.heartbeatMs = HEARTBEAT_MIN_MS
      }
      this.armResetRefresh(snap, reason)
    } finally {
      this.prefetching = false
      if (!this.disposed) {
        this.syncBackgroundRefresh()
        const pending = this.pending
        this.pending = undefined
        if (pending !== undefined) {
          void this.prefetch(pending.reason, pending.resetHeartbeat)
            .then(() => {
              for (const waiter of pending.waiters) waiter.resolve()
            }, (err) => {
              for (const waiter of pending.waiters) waiter.reject(err)
            })
        }
      } else if (this.pending !== undefined) {
        for (const waiter of this.pending.waiters ?? []) waiter.resolve()
        this.pending = undefined
      }
    }
  }

  hasEligibleRunningAgent() {
    for (const key of this.eligibleRunningAgents) {
      if (this.runningAgents.has(key)) return true
    }
    return false
  }

  syncRunningRefresh() {
    if (!this.hasEligibleRunningAgent()) {
      this.clearRunningRefresh()
      return
    }
    if (this.runningCancel === undefined && !this.prefetching) this.armRunningRefresh()
  }

  syncBackgroundRefresh() {
    if (this.hasEligibleRunningAgent()) {
      this.syncRunningRefresh()
      return
    }
    if (this.runningAgents.size === 0) this.armHeartbeat()
  }

  armRunningRefresh() {
    if (this.disposed) return
    this.clearRunningRefresh()
    if (!this.hasEligibleRunningAgent()) return
    this.runningCancel = this.clock.timeout(() => {
      this.runningCancel = undefined
      this.fire('running', false)
    }, RUNNING_REFRESH_INTERVAL_MS)
  }

  armHeartbeat() {
    if (this.disposed) return
    this.clearHeartbeat()
    if (this.runningAgents.size > 0) return
    this.heartbeatCancel = this.clock.timeout(() => {
      this.heartbeatCancel = undefined
      if (this.idleCancel !== undefined) {
        this.armHeartbeat()
        return
      }
      this.fire('heartbeat', false)
    }, this.heartbeatMs)
  }

  armResetRefresh(snap, reason) {
    if (this.disposed) return
    const healthy = snap !== null && snap !== undefined && snap.ok === true && snap.stale !== true
    // 失败/stale 的刷新不能取消已经排期的重置刷新（复核 P2）
    if (!healthy) return
    const fireAt = computeResetFireAt(snap, this.clock.now())
    if (fireAt === undefined) {
      // 所有已知重置时刻都过去了：只有「这次就是重置刷新」才算任务完成；
      // 其余健康刷新（如空闲补拉）保留可能存在的顺延排期（复核 P2/S1）。
      if (reason === 'interval-reset') this.clearResetRefresh()
      return
    }
    this.armResetRefreshAt(fireAt)
  }

  armResetRefreshAt(fireAt) {
    if (this.disposed) return
    this.clearResetRefresh()
    if (fireAt === undefined) return
    const delay = fireAt - this.clock.now()
    if (delay <= 0) return
    this.resetFireAt = fireAt
    this.resetCancel = this.clock.timeout(() => {
      this.resetCancel = undefined
      this.resetFireAt = undefined
      if (this.idleCancel !== undefined) {
        // 空闲补拉会清 dirty 并刷新快照；这里错后 15s+1s 再查一次，不把重置刷新丢掉（复核 S1）
        this.armResetRefreshAt(this.clock.now() + IDLE_DELAY_MS + 1000)
        return
      }
      this.fire('interval-reset', false)
    }, delay)
  }

  /** 定时入口：吞掉意外异常，避免 unhandledRejection（第三轮 S1）。 */
  fire(reason, resetHeartbeat) {
    this.prefetch(reason, resetHeartbeat).catch(() => {})
  }

  clearIdleTimer() {
    this.idleCancel?.()
    this.idleCancel = undefined
  }

  clearHeartbeat() {
    this.heartbeatCancel?.()
    this.heartbeatCancel = undefined
  }

  clearRunningRefresh() {
    this.runningCancel?.()
    this.runningCancel = undefined
  }

  clearResetRefresh() {
    this.resetCancel?.()
    this.resetCancel = undefined
    this.resetFireAt = undefined
  }
}
