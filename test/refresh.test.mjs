import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeResetFireAt,
  HEARTBEAT_MAX_MS,
  HEARTBEAT_MIN_MS,
  IDLE_DELAY_MS,
  nextHeartbeatMs,
  providerEligible,
  RefreshScheduler,
  RESET_REFRESH_DELAY_MS,
  RUNNING_REFRESH_INTERVAL_MS,
} from '../lib/refresh.js'

test('nextHeartbeatMs：2 分钟起翻倍，上限 24 小时', () => {
  assert.equal(nextHeartbeatMs(0), HEARTBEAT_MIN_MS)
  assert.equal(nextHeartbeatMs(HEARTBEAT_MIN_MS), 2 * HEARTBEAT_MIN_MS)
  assert.equal(nextHeartbeatMs(HEARTBEAT_MAX_MS), HEARTBEAT_MAX_MS)
  assert.equal(nextHeartbeatMs(HEARTBEAT_MAX_MS * 2), HEARTBEAT_MAX_MS)
  assert.equal(nextHeartbeatMs(undefined), HEARTBEAT_MIN_MS)
})

test('providerEligible：只有 vercel-ai-gateway 命中', () => {
  assert.equal(providerEligible('vercel-ai-gateway'), true)
  assert.equal(providerEligible('minimax-cn'), false)
  assert.equal(providerEligible(undefined), false)
})

test('computeResetFireAt：取窗口与月度里最早的重置时刻 + 30s', () => {
  const now = 1_000_000
  const snap = {
    ok: true,
    window: { resetsAt: now + 5_000 },
    plan: { resetsAt: now + 100_000 },
  }
  assert.equal(computeResetFireAt(snap, now), now + 5_000 + RESET_REFRESH_DELAY_MS)

  // 窗口重置已过，但月度还在未来 ⇒ 按月度排
  const snap2 = {
    ok: true,
    window: { resetsAt: now - 60_000 },
    plan: { resetsAt: now + 100_000 },
  }
  assert.equal(computeResetFireAt(snap2, now), now + 100_000 + RESET_REFRESH_DELAY_MS)

  // 两者都过了 / 非 ok / 无时间 ⇒ undefined
  assert.equal(computeResetFireAt({ ok: true, window: { resetsAt: now - 60_000 }, plan: null }, now), undefined)
  assert.equal(computeResetFireAt({ ok: false, plan: { resetsAt: now + 10 } }, now), undefined)
  assert.equal(computeResetFireAt(undefined, now), undefined)
})

function makeClock(start = 0) {
  let now = start
  const timers = []
  return {
    now: () => now,
    timeout(callback, delay) {
      const timer = { at: now + delay, callback, cleared: false }
      timers.push(timer)
      return () => { timer.cleared = true }
    },
    timers,
    async advance(ms) {
      const target = now + ms
      for (;;) {
        const due = timers
          .filter((t) => !t.cleared && t.at <= target)
          .sort((a, b) => a.at - b.at)[0]
        if (!due) break
        due.cleared = true
        now = due.at
        due.callback()
        await flush()
      }
      now = target
    },
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

function makeTarget(snap) {
  const calls = []
  return {
    calls,
    async snapshot(force, reason) {
      calls.push({ force, reason, at: clock.now() })
      return typeof snap === 'function' ? snap() : snap
    },
  }
}

let clock
const SNAP = { ok: true, plan: { resetsAt: 10_000_000 }, window: null }

test('调度器：启动即挂 2 分钟心跳，心跳触发一次强制刷新并翻倍', async () => {
  clock = makeClock()
  const target = makeTarget(SNAP)
  const scheduler = new RefreshScheduler(target, clock)
  assert.equal(clock.timers.some((t) => !t.cleared && t.at === HEARTBEAT_MIN_MS), true)

  await clock.advance(HEARTBEAT_MIN_MS)
  assert.equal(target.calls.length, 1)
  assert.equal(target.calls[0].force, true)
  assert.equal(target.calls[0].reason, 'heartbeat')
  assert.equal(scheduler.heartbeatMs, 2 * HEARTBEAT_MIN_MS)
  scheduler.dispose()
})

test('调度器：运行中的 vercel 请求 ⇒ 30s 轮询；空闲后 15s 补拉一次并清 dirty', async () => {
  clock = makeClock()
  const target = makeTarget(SNAP)
  const scheduler = new RefreshScheduler(target, clock)

  scheduler.onRunning('a1')
  scheduler.observeProvider(true, 'a1')
  await clock.advance(RUNNING_REFRESH_INTERVAL_MS)
  assert.equal(target.calls.length, 1)
  assert.equal(target.calls[0].reason, 'running')

  scheduler.onIdle('a1')
  await clock.advance(IDLE_DELAY_MS)
  assert.equal(target.calls.length, 2)
  assert.equal(target.calls[1].reason, 'turn-idle')
  assert.equal(scheduler.dirty, false)
  assert.equal(scheduler.heartbeatMs, HEARTBEAT_MIN_MS)
  scheduler.dispose()
})

test('调度器：非 vercel 请求不触发运行中轮询；空闲后也不因它补拉', async () => {
  clock = makeClock()
  const target = makeTarget(SNAP)
  const scheduler = new RefreshScheduler(target, clock)

  scheduler.onRunning('a1')
  scheduler.observeProvider(false, 'a1')
  await clock.advance(RUNNING_REFRESH_INTERVAL_MS)
  assert.equal(target.calls.length, 0)

  // 没有 dirty：onIdle 不挂 15s 补拉
  scheduler.onIdle('a1')
  await clock.advance(IDLE_DELAY_MS)
  assert.equal(target.calls.length, 0)
  scheduler.dispose()
})

test('调度器：重置时刻 + 30s 挂一次性刷新', async () => {
  clock = makeClock(1_000)
  const resetAt = 1_000 + 200_000
  const target = makeTarget({ ok: true, plan: { resetsAt: resetAt }, window: null })
  const scheduler = new RefreshScheduler(target, clock)

  await scheduler.refreshNow('manual')
  assert.equal(target.calls.length, 1)
  const fireAt = resetAt + RESET_REFRESH_DELAY_MS
  assert.equal(scheduler.resetFireAt, fireAt)
  await clock.advance(fireAt - clock.now())
  const resets = target.calls.filter((c) => c.reason === 'interval-reset')
  assert.equal(resets.length, 1)
  assert.equal(resets[0].force, true)
  scheduler.dispose()
})

test('调度器：dispose 清掉所有定时器，之后不再调用 snapshot', async () => {
  clock = makeClock()
  const target = makeTarget(SNAP)
  const scheduler = new RefreshScheduler(target, clock)
  scheduler.onRunning('a1')
  scheduler.observeProvider(true, 'a1')
  scheduler.dispose()
  await clock.advance(HEARTBEAT_MAX_MS)
  assert.equal(target.calls.length, 0)
})

test('调度器：dispose 发生在在途 prefetch 期间 ⇒ 不再挂定时器、不再触发刷新（复核 B3）', async () => {
  clock = makeClock()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const target = {
    async snapshot(force, reason) {
      calls.push(reason)
      await gate
      return SNAP
    },
  }
  const scheduler = new RefreshScheduler(target, clock)
  const inflight = scheduler.refreshNow('manual')
  scheduler.dispose()
  release()
  await inflight
  await clock.advance(HEARTBEAT_MAX_MS)
  assert.deepEqual(calls, ['manual'])
  assert.equal(clock.timers.filter((t) => !t.cleared).length, 0)
})

test('调度器：重置时刻撞上待触发的空闲补拉 ⇒ 重置刷新顺延而不是丢失（复核 S1）', async () => {
  clock = makeClock(0)
  const target = makeTarget({ ok: true, plan: { resetsAt: 0 }, window: null })
  const scheduler = new RefreshScheduler(target, clock)
  await scheduler.refreshNow('manual')
  assert.equal(scheduler.resetFireAt, 30_000)

  // t=20s 时开始空闲：空闲补拉排在 t=35s，重置拍在 t=30s
  await clock.advance(20_000)
  scheduler.onRunning('a1')
  scheduler.observeProvider(true, 'a1')
  scheduler.onIdle('a1')
  await clock.advance(10_000)
  assert.equal(target.calls.filter((c) => c.reason === 'interval-reset').length, 0)
  assert.equal(scheduler.resetFireAt, 46_000, '顺延到 15s 空闲补拉之后')

  // 空闲补拉在 t=35s 执行（重置已经发生，它本身就是最新数据）
  await clock.advance(5_000)
  assert.equal(target.calls.filter((c) => c.reason === 'turn-idle').length, 1)
  // 顺延到 t=46s 的重置刷新必须真的发生，不能被空闲补拉取消
  await clock.advance(15_000)
  assert.equal(target.calls.filter((c) => c.reason === 'interval-reset').length, 1)
  scheduler.dispose()
})

test('调度器：心跳失败不翻倍，下一轮仍按最短间隔重试', async () => {
  clock = makeClock()
  let ok = false
  const target = makeTarget(() => (ok ? SNAP : { ok: false, plan: null, window: null }))
  const scheduler = new RefreshScheduler(target, clock)
  await clock.advance(HEARTBEAT_MIN_MS)
  assert.equal(scheduler.heartbeatMs, HEARTBEAT_MIN_MS)
  ok = true
  await clock.advance(HEARTBEAT_MIN_MS)
  assert.equal(scheduler.heartbeatMs, 2 * HEARTBEAT_MIN_MS)
  scheduler.dispose()
})

test('调度器：stale 兜底快照不算健康，心跳不翻倍（复核 P1）', async () => {
  clock = makeClock()
  const staleSnap = { ok: true, stale: true, plan: { resetsAt: 10_000_000 }, window: null }
  const target = makeTarget(staleSnap)
  const scheduler = new RefreshScheduler(target, clock)
  await clock.advance(HEARTBEAT_MIN_MS * 6)
  assert.equal(scheduler.heartbeatMs, HEARTBEAT_MIN_MS)
  assert.equal(target.calls.length, 6)
  scheduler.dispose()
})

test('调度器：失败/stale 的刷新不取消已经排期的重置刷新（复核 P2）', async () => {
  for (const failure of ['stale', 'ok-false']) {
    clock = makeClock(1_000)
    const resetAt = 1_000 + 200_000
    let mode = 'ok'
    const target = makeTarget(() => {
      if (mode === 'ok') return { ok: true, plan: { resetsAt: resetAt }, window: null }
      return failure === 'stale'
        ? { ok: true, stale: true, plan: { resetsAt: resetAt }, window: null, error: '可能过期：x' }
        : { ok: false, plan: null, window: null, error: '失败' }
    })
    const scheduler = new RefreshScheduler(target, clock)
    await scheduler.refreshNow('manual')
    const fireAt = resetAt + RESET_REFRESH_DELAY_MS
    assert.equal(scheduler.resetFireAt, fireAt)

    mode = 'fail'
    await scheduler.refreshNow('manual')
    assert.equal(scheduler.resetFireAt, fireAt, failure + '：刷新不应取消已排期的重置刷新')

    await clock.advance(fireAt - clock.now())
    const resets = target.calls.filter((c) => c.reason === 'interval-reset')
    assert.equal(resets.length, 1, failure)
    scheduler.dispose()
  }
})

test('调度器：24h 心跳时 interval-reset 返回 stale ⇒ 心跳回 2 分钟并真的重试（第三轮 B1）', async () => {
  clock = makeClock(0)
  const resetAt = 100_000
  let mode = 'ok'
  const target = makeTarget(() => (mode === 'ok'
    ? { ok: true, plan: { resetsAt: resetAt }, window: null }
    : { ok: true, stale: true, plan: { resetsAt: resetAt }, window: null, error: '可能过期：x' }))
  const scheduler = new RefreshScheduler(target, clock)
  await scheduler.refreshNow('manual')
  assert.equal(scheduler.resetFireAt, resetAt + RESET_REFRESH_DELAY_MS)

  // 把心跳推到上限 24h，确保回归时能观察到「24 小时不重试」
  scheduler.heartbeatMs = HEARTBEAT_MAX_MS
  scheduler.armHeartbeat()
  mode = 'stale'
  await clock.advance(resetAt + RESET_REFRESH_DELAY_MS)
  assert.equal(scheduler.heartbeatMs, HEARTBEAT_MIN_MS)

  const before = target.calls.length
  await clock.advance(HEARTBEAT_MIN_MS)
  assert.ok(target.calls.length > before, '2 分钟后应自动重试一次')
  scheduler.dispose()
})

test('调度器：并发 refreshNow 在补做刷新抛错时按同一结果 reject（第三轮 S2）', async () => {
  clock = makeClock()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let calls = 0
  const target = {
    async snapshot() {
      calls++
      if (calls === 1) { await gate; return SNAP }
      throw new Error('boom')
    },
  }
  const scheduler = new RefreshScheduler(target, clock)
  const first = scheduler.refreshNow('manual')
  const second = scheduler.refreshNow('manual')
  const third = scheduler.refreshNow('manual')
  release()
  const results = await Promise.allSettled([first, second, third])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[1].status, 'rejected')
  assert.equal(results[2].status, 'rejected')
  assert.equal(calls, 2)
  scheduler.dispose()
})

test('调度器：target.snapshot 抛错时定时刷新不产生未处理拒绝，且心跳回落（第三轮 S1 / 第四轮建议）', async () => {
  clock = makeClock()
  const target = { async snapshot() { throw new Error('boom') } }
  const scheduler = new RefreshScheduler(target, clock)
  // 模拟心跳已退避到上限后 target 直接抛错
  scheduler.heartbeatMs = HEARTBEAT_MAX_MS
  await clock.advance(HEARTBEAT_MIN_MS)
  assert.equal(scheduler.heartbeatMs, HEARTBEAT_MIN_MS)
  scheduler.dispose()
})

test('调度器：并发 refreshNow 等待补做的刷新真正完成（复核 P4）', async () => {
  clock = makeClock()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const target = {
    async snapshot(force, reason) {
      calls.push(reason)
      if (calls.length === 1) await gate
      return SNAP
    },
  }
  const scheduler = new RefreshScheduler(target, clock)
  const first = scheduler.refreshNow('manual')
  const second = scheduler.refreshNow('manual')
  release()
  await second
  assert.equal(calls.length, 2, '第二个 refreshNow 必须等到补做的刷新完成')
  await first
  scheduler.dispose()
})
