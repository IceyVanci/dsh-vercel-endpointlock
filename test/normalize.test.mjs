import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCredits, parseAmount, ShapeError } from '../lib/normalize.js'

// 2026-12-24 本机实测的真实响应（金额为字符串，带 granted）
const LIVE = {
  balance: '5',
  token_pass: {
    granted: '5',
    remaining: '4.9358979506',
    resets_at: '2027-01-23T08:00:00.000Z',
    window: {
      limit: '1',
      resets_at: '2026-12-24T07:43:03.980Z',
      started_at: '2026-12-24T02:43:03.980Z',
      used: '0.0641020494',
    },
  },
  total_used: '0.0641020494',
}

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`)

test('parseAmount：严格解析字符串/数字，拒绝空串与非数字', () => {
  assert.equal(parseAmount('5'), 5)
  assert.equal(parseAmount(' 1.25 '), 1.25)
  assert.equal(parseAmount('-0.5'), -0.5)
  assert.equal(parseAmount(3.5), 3.5)
  assert.equal(parseAmount(''), undefined)
  assert.equal(parseAmount('abc'), undefined)
  assert.equal(parseAmount('0x10'), undefined)
  assert.equal(parseAmount('Infinity'), undefined)
  assert.equal(parseAmount(null), undefined)
  assert.equal(parseAmount(undefined), undefined)
  assert.equal(parseAmount(NaN), undefined)
})

test('真实响应：Token Pass 月度与 5 小时窗口都按剩余口径计算', () => {
  const snap = normalizeCredits(LIVE)
  assert.equal(snap.ok, true)
  assert.equal(snap.configured, true)
  assert.equal(snap.balance, 5)
  assert.equal(snap.plan.kind, 'token-pass')
  assert.equal(snap.plan.granted, 5)
  assert.equal(snap.plan.remaining, 4.9358979506)
  close(snap.plan.used, 5 - 4.9358979506)
  close(snap.plan.remainingPercent, (4.9358979506 / 5) * 100)
  close(snap.plan.usedPercent, 100 - (4.9358979506 / 5) * 100)
  assert.equal(snap.plan.resetsAt, Date.parse('2027-01-23T08:00:00.000Z'))
  assert.equal(snap.window.limit, 1)
  assert.equal(snap.window.used, 0.0641020494)
  close(snap.window.remaining, 1 - 0.0641020494)
  close(snap.window.remainingPercent, (1 - 0.0641020494) * 100)
  assert.equal(snap.window.startedAt, Date.parse('2026-12-24T02:43:03.980Z'))
  assert.equal(snap.window.resetsAt, Date.parse('2026-12-24T07:43:03.980Z'))
})

test('total_used 是累计值，不能当作本月用量', () => {
  const snap = normalizeCredits({ ...LIVE, total_used: '999' })
  close(snap.plan.remainingPercent, (4.9358979506 / 5) * 100)
  assert.equal(snap.plan.used, 5 - 4.9358979506)
})

test('Token Pass Plus：window 为 null 且 granted > 0，只有月度', () => {
  const snap = normalizeCredits({
    balance: '10',
    token_pass: { granted: '20', remaining: '15.5', resets_at: '2027-01-23T08:00:00.000Z', window: null },
  })
  assert.equal(snap.plan.kind, 'token-pass-plus')
  assert.equal(snap.window, null)
  assert.equal(snap.plan.remainingPercent, 77.5)
  assert.equal(snap.plan.used, 4.5)
})

test('没有生效中的 Token Pass：token_pass 为 null 或缺失 ⇒ plan: null', () => {
  const a = normalizeCredits({ balance: '38.57', token_pass: null, total_used: '0' })
  assert.equal(a.plan, null)
  assert.equal(a.window, null)
  assert.equal(a.balance, 38.57)
  const b = normalizeCredits({ balance: '0' })
  assert.equal(b.plan, null)
  const c = normalizeCredits({ token_pass: { granted: '0', remaining: '0', window: null } })
  assert.equal(c.plan, null)
})

test('旧版 Token Pass（无 granted、无 window）：只给剩余金额，不给百分比', () => {
  const snap = normalizeCredits({
    balance: '0',
    token_pass: { remaining: '2.00', resets_at: '2027-01-23T08:00:00.000Z' },
  })
  assert.equal(snap.plan.kind, 'legacy')
  assert.equal(snap.plan.remaining, 2)
  assert.equal(snap.plan.granted, undefined)
  assert.equal(snap.plan.remainingPercent, undefined)
  assert.equal(snap.plan.resetsAt, Date.parse('2027-01-23T08:00:00.000Z'))
})

test('无 granted 但有 window：用 limit × 5 推算标准版月度额度', () => {
  const snap = normalizeCredits({
    token_pass: {
      remaining: '3.10',
      resets_at: '2027-01-23T08:00:00.000Z',
      window: { limit: '1.00', used: '0.62', started_at: '2026-12-23T18:30:00.000Z', resets_at: '2026-12-23T22:45:00.000Z' },
    },
  })
  assert.equal(snap.plan.kind, 'token-pass')
  assert.equal(snap.plan.granted, 5)
  assert.equal(snap.plan.remainingPercent, 62)
  assert.equal(snap.window.remainingPercent, 38)
})

test('额度用尽：remaining <= 0 ⇒ 剩余 0%、已用 100%，不出现负数', () => {
  const snap = normalizeCredits({
    token_pass: { granted: '5', remaining: '-0.5', window: { limit: '1', used: '1.2' } },
  })
  assert.equal(snap.plan.remainingPercent, 0)
  assert.equal(snap.plan.usedPercent, 100)
  assert.equal(snap.plan.remaining, 0)
  assert.equal(snap.plan.used, 5)
  assert.equal(snap.window.remaining, 0)
  assert.equal(snap.window.remainingPercent, 0)
})

test('remaining 超过 granted 时百分比夹到 100', () => {
  const snap = normalizeCredits({ token_pass: { granted: '5', remaining: '6', window: null } })
  assert.equal(snap.plan.remaining, 5)
  assert.equal(snap.plan.used, 0)
  assert.equal(snap.plan.remainingPercent, 100)
  assert.equal(snap.plan.usedPercent, 0)
})

test('granted <= 0 即使带 window 也视为没有生效中的额度（不凭空推算）', () => {
  for (const granted of ['0', '-1']) {
    const snap = normalizeCredits({
      balance: '5',
      token_pass: { granted, remaining: '4', window: { limit: '1', used: '0.2' } },
    })
    assert.equal(snap.plan, null, granted)
    assert.equal(snap.window, null, granted)
    assert.equal(snap.ok, true, granted)
  }
})

test('remaining 为 null（官方：暂时读不到余额）⇒ 读取失败，交给旧快照兜底', () => {
  assert.throws(
    () => normalizeCredits({ token_pass: { granted: '5', remaining: null, window: null } }),
    (err) => err instanceof ShapeError && err.kind === 'unavailable' && /暂时不可读/.test(err.message),
  )
})

test('字段非法/结构变化 ⇒ ShapeError，不产出错误数值', () => {
  assert.throws(() => normalizeCredits(null), ShapeError)
  assert.throws(() => normalizeCredits([]), ShapeError)
  assert.throws(() => normalizeCredits({ token_pass: 'x' }), ShapeError)
  assert.throws(() => normalizeCredits({ token_pass: { remaining: 'abc' } }), ShapeError)
  assert.throws(() => normalizeCredits({ token_pass: { remaining: '1', window: {} } }), ShapeError)
  assert.throws(() => normalizeCredits({ token_pass: { remaining: '1', window: { limit: '0', used: '1' } } }), ShapeError)
  assert.throws(() => normalizeCredits({ token_pass: { remaining: '1', window: { limit: '1', used: '-1' } } }), ShapeError)
  assert.throws(() => normalizeCredits({ token_pass: { remaining: '1', window: 'x' } }), ShapeError)
})

test('支付包类型未知但 window 存在：仍按标准 Token Pass 展示', () => {
  const snap = normalizeCredits({
    token_pass: { granted: '20', remaining: '10', window: { limit: '4', used: '1' } },
  })
  assert.equal(snap.plan.kind, 'token-pass')
  assert.equal(snap.window.limit, 4)
})
