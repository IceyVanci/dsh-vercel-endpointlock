/**
 * 归一化 GET /v1/credits 的响应。
 *
 * 官方响应（2026-12 文档）：
 *   {
 *     "balance": "95.50",
 *     "token_pass": {
 *       "remaining": "12.34",
 *       "resets_at": "2026-12-01T00:00:00.000Z",
 *       "window": { "limit": "4.00", "used": "1.25", "started_at": "...", "resets_at": "..." }
 *     },
 *     "total_used": "4.50"
 *   }
 *
 * 线上还带 `granted`（官方样例未列，但 2026-12 实测返回）。没有它时：
 *   - window 存在 ⇒ 月度总额 = window.limit × 5（标准版 5 小时窗口 = 月额度 20%）；
 *   - window 为 null ⇒ 无法区分 Plus / 旧版，只能只显示剩余金额（kind = "legacy"）。
 *
 * 规则：
 *   - `total_used` 是累计至今，**不是**本月用量，绝不拿来做月度进度；
 *   - 百分比一律是「剩余」口径（UI 进度条按剩余长度画，与 dsh-minimax-usage 一致）；
 *   - 金额是字符串，严格解析（拒绝空串/非数字）；
 *   - `token_pass` 为 null/缺失 ⇒ 当前没有生效中的 Token Pass（UI 隐藏）；
 *   - window 存在但字段非法 ⇒ 视为接口结构变化，不展示错误数值；
 *   - remaining 为 null（官方明确：Gateway 暂时读不到余额）⇒ 读取失败，交给旧快照兜底。
 */
export class ShapeError extends Error {
  constructor(message, kind = 'shape') {
    super(message)
    this.name = 'ShapeError'
    this.kind = kind
  }
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

export function parseAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || !NUMBER_RE.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseIso(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function remainingPercentOf(remaining, total) {
  return clamp((remaining / total) * 100, 0, 100)
}

export function normalizeCredits(payload) {
  if (!isRecord(payload)) throw new ShapeError('无法解析用量数据（响应结构不符）')

  const balance = parseAmount(payload.balance)
  const rawPass = payload.token_pass
  // 没有生效中的 Token Pass ⇒ plan: null（客户端据此隐藏用量条）
  if (rawPass === null || rawPass === undefined) {
    return withOptional({ ok: true, configured: true, plan: null, window: null }, { balance })
  }
  if (!isRecord(rawPass)) throw new ShapeError('无法解析用量数据（token_pass 结构不符）')

  if (rawPass.remaining === null) {
    throw new ShapeError('Token Pass 剩余额度暂时不可读，请稍后重试。', 'unavailable')
  }
  const parsedRemaining = parseAmount(rawPass.remaining)
  if (parsedRemaining === undefined) throw new ShapeError('无法解析用量数据（token_pass.remaining 字段缺失或非法）')

  const granted = parseAmount(rawPass.granted)
  const resetsAt = parseIso(rawPass.resets_at)

  // granted <= 0 ⇒ 没有生效中的额度（即使 window 还带着旧值也隐藏；复核 B4）
  if (granted !== undefined && granted <= 0) {
    return withOptional({ ok: true, configured: true, plan: null, window: null }, { balance })
  }

  // 5 小时窗口
  let window = null
  const rawWindow = rawPass.window
  if (rawWindow !== null && rawWindow !== undefined) {
    if (!isRecord(rawWindow)) throw new ShapeError('5 小时窗口字段无效，接口可能已变化')
    const limit = parseAmount(rawWindow.limit)
    const used = parseAmount(rawWindow.used)
    if (limit === undefined || used === undefined || limit <= 0 || used < 0) {
      throw new ShapeError('5 小时窗口字段无效，接口可能已变化')
    }
    const windowRemaining = Math.max(0, limit - used)
    const usedPercent = clamp((used / limit) * 100, 0, 100)
    window = withOptional({
      limit,
      used,
      remaining: windowRemaining,
      usedPercent,
      remainingPercent: 100 - usedPercent,
    }, {
      startedAt: parseIso(rawWindow.started_at),
      resetsAt: parseIso(rawWindow.resets_at),
    })
  }

  // 套餐类型：有窗口 ⇒ 标准 Token Pass；无窗口且有 granted ⇒ Plus；都没有 ⇒ 旧版
  const kind = window !== null ? 'token-pass' : (granted !== undefined ? 'token-pass-plus' : 'legacy')

  // 月度额度。没有 granted 时：window 存在就用 limit × 5 推算标准版月额度。
  const monthlyGrant = granted !== undefined ? granted : (window !== null ? window.limit * 5 : undefined)
  // 夹到合理区间：剩余金额不会为负、也不会超过月度总额（复核 S2）
  const remaining = monthlyGrant !== undefined && monthlyGrant > 0
    ? clamp(parsedRemaining, 0, monthlyGrant)
    : Math.max(0, parsedRemaining)
  const plan = withOptional({ kind, remaining }, {
    granted: monthlyGrant,
    resetsAt,
  })
  if (monthlyGrant !== undefined && monthlyGrant > 0) {
    const remainingPercent = remainingPercentOf(remaining, monthlyGrant)
    plan.used = Math.max(0, monthlyGrant - remaining)
    plan.usedPercent = 100 - remainingPercent
    plan.remainingPercent = remainingPercent
  }

  return withOptional({ ok: true, configured: true, plan, window }, { balance })
}

/** 只把已定义的值写进对象，避免 deepEqual 被 undefined 键干扰。 */
function withOptional(base, optional) {
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) base[key] = value
  }
  return base
}

/** 供客户端/测试用的套餐标题。 */
export function planLabel(kind) {
  if (kind === 'token-pass') return 'Token Pass'
  if (kind === 'token-pass-plus') return 'Token Pass Plus'
  if (kind === 'legacy') return '旧版 Token Pass'
  return 'Token Pass'
}
