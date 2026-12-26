/**
 * hosts 托管块：字节安全（latin1 1:1，其它字节原样保留）、标记块读写、
 * 备份/恢复、冻结标记、进程级串行队列。
 */
import fs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DOMAIN } from './egress-probe.js'

export const MARK_BEGIN = '# >>> dsh-vercel-endpointlock egress begin >>>'
export const MARK_END = '# <<< dsh-vercel-endpointlock egress end <<<'

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const isIPv4 = (v) => IPV4.test(v)
const errCode = (e) => (e && (e.code || e.message)) || 'error'
const readAction = (e) => (e && ['EACCES', 'EPERM'].includes(e.code) ? 'no_permission' : 'read_failed')
const writeAction = (code) => (['EACCES', 'EPERM', 'EROFS', 'EREADONLY'].includes(code) ? 'no_permission' : 'write_failed')

/** 编码分类（latin1 字符串，char=byte）：UTF-16 BOM / NUL 前缀 / 其它 NUL。可处理时返回 null。 */
export function detectEncoding(str) {
  const b0 = str.charCodeAt(0)
  const b1 = str.charCodeAt(1)
  if (b0 === 0xFF && b1 === 0xFE) return { kind: 'utf16le' }
  if (b0 === 0xFE && b1 === 0xFF) return { kind: 'utf16be' }
  let first = 0
  while (first < str.length && str.charCodeAt(first) === 0) first += 1
  if (first > 0) {
    const rest = str.slice(first)
    if (!rest.includes('\0')) return { kind: 'nul_prefix', prefixBytes: first }
    return { kind: 'nul_bytes' }
  }
  if (str.includes('\0')) return { kind: 'nul_bytes' }
  return null
}

/**
 * 显式修复（须用户点按钮触发，绝不自动调用）：
 *  - nul_prefix：备份后去掉开头连续 NUL 字节（不碰其它内容）；
 *  - utf16le/be：备份后转成 UTF-8；
 *  - 其它含 NUL 的情况拒绝自动处理。
 */
export function repairHostsText(str) {
  const issue = detectEncoding(str)
  if (!issue) return { ok: true, text: str, changed: false }
  if (issue.kind === 'nul_prefix') {
    const text = str.slice(issue.prefixBytes)
    if (detectEncoding(text)) return { ok: false, reason: 'nul_bytes_after_prefix' }
    return { ok: true, text, changed: true, removedBytes: issue.prefixBytes }
  }
  if (issue.kind === 'utf16le' || issue.kind === 'utf16be') {
    const buf = Buffer.from(str, 'latin1')
    let text
    if (issue.kind === 'utf16le') {
      text = buf.toString('utf16le').replace(/^\uFEFF/, '')
    } else {
      const swapped = Buffer.from(buf)
      for (let i = 0; i + 1 < swapped.length; i += 2) {
        const t = swapped[i]
        swapped[i] = swapped[i + 1]
        swapped[i + 1] = t
      }
      text = swapped.toString('utf16le').replace(/^\uFEFF/, '')
    }
    const out = Buffer.from(text, 'utf8').toString('latin1')
    if (detectEncoding(out)) return { ok: false, reason: 'nul_bytes_after_decode' }
    return { ok: true, text: out, changed: true, converted: 'utf8' }
  }
  return { ok: false, reason: issue.kind }
}

function splitLines(str) {
  const out = []
  let start = 0
  while (start < str.length) {
    const nl = str.indexOf('\n', start)
    const end = nl === -1 ? str.length : nl + 1
    const raw = str.slice(start, end)
    const text = raw.endsWith('\r\n') ? raw.slice(0, -2) : raw.endsWith('\n') ? raw.slice(0, -1) : raw
    out.push({ text, start, end, eol: raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '' })
    if (nl === -1) break
    start = end
  }
  return out
}

export function detectEol(str, fallback = '\n') {
  if (str.includes('\r\n')) return '\r\n'
  if (str.includes('\n')) return '\n'
  return fallback
}

/** 分析 hosts 文本（latin1 字符串，char = byte）。 */
export function analyzeHosts(str) {
  const out = {
    encoding: 'ok', encodingIssue: null, hasBlock: false, corrupt: false, incomplete: false,
    blockIps: [], foreignLines: [], blockBegin: -1, blockEnd: -1,
  }
  const issue = detectEncoding(str)
  if (issue) {
    out.encoding = 'unsupported_hosts_encoding'
    out.encodingIssue = issue
    return out
  }
  const lines = splitLines(str)
  const begins = []
  const ends = []
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].text.trim()
    if (t === MARK_BEGIN) begins.push(i)
    else if (t === MARK_END) ends.push(i)
  }
  if (begins.length > 0 || ends.length > 0) {
    if (begins.length === 1 && ends.length === 1 && begins[0] < ends[0]) {
      out.hasBlock = true
      out.blockBegin = begins[0]
      out.blockEnd = ends[0]
      for (let i = begins[0] + 1; i < ends[0]; i += 1) {
        const t = lines[i].text.trim()
        if (!t) continue
        const toks = t.split(/\s+/)
        if (toks.length !== 2 || !isIPv4(toks[0]) || toks[1].toLowerCase() !== DOMAIN) {
          out.incomplete = true
          continue
        }
        out.blockIps.push(toks[0])
      }
      if (out.blockIps.length === 0 || out.blockIps.length > 4) out.incomplete = true
    } else {
      out.corrupt = true
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (out.hasBlock && i >= out.blockBegin && i <= out.blockEnd) continue
    const raw = lines[i].text
    const hash = raw.indexOf('#')
    const content = hash >= 0 ? raw.slice(0, hash) : raw
    const toks = content.trim().split(/\s+/).filter(Boolean)
    if (toks.length < 2) continue
    for (let k = 1; k < toks.length; k += 1) {
      if (toks[k].toLowerCase().replace(/\.$/, '') === DOMAIN) {
        out.foreignLines.push(i + 1)
        break
      }
    }
  }
  return out
}

/** 当前托管块的签名（用于与备份比对）；无块返回 ''。 */
export function blockSignature(str) {
  const a = analyzeHosts(str)
  if (!a.hasBlock) return ''
  return `${a.blockIps.slice().sort().join(',')}${a.incomplete ? '!' : ''}`
}

export function renderBlock(ips, eol = '\n') {
  const body = [...new Set(ips)].filter(isIPv4).map((ip) => `${ip} ${DOMAIN}${eol}`).join('')
  return `${MARK_BEGIN}${eol}${body}${MARK_END}${eol}`
}

/** 写入/替换托管块；返回 {ok, text} 或 {ok:false, reason}。不做 IO。 */
export function insertOrReplaceBlock(str, ips, eol = '\n') {
  const a = analyzeHosts(str)
  if (a.encoding !== 'ok') return { ok: false, reason: 'unsupported_hosts_encoding' }
  if (a.corrupt || a.incomplete) return { ok: false, reason: 'corrupt_block' }
  if (a.foreignLines.length > 0) return { ok: false, reason: 'conflict' }
  const uniq = [...new Set(ips)].filter(isIPv4)
  if (uniq.length === 0) return { ok: false, reason: 'no_ips' }
  const lines = splitLines(str)
  if (a.hasBlock) {
    const blockEol = lines[a.blockBegin].eol || eol
    const start = lines[a.blockBegin].start
    const end = lines[a.blockEnd].end
    return { ok: true, text: str.slice(0, start) + renderBlock(uniq, blockEol) + str.slice(end) }
  }
  let out = str
  if (out.length > 0 && !out.endsWith('\n')) out += eol
  return { ok: true, text: out + renderBlock(uniq, eol) }
}

/** 删除托管块；返回 {ok, text, unchanged?} 或 {ok:false, reason}。不做 IO。 */
export function removeBlock(str) {
  const a = analyzeHosts(str)
  if (a.encoding !== 'ok') return { ok: false, reason: 'unsupported_hosts_encoding' }
  if (a.corrupt || a.incomplete) return { ok: false, reason: 'corrupt_block' }
  if (!a.hasBlock) return { ok: true, text: str, unchanged: true }
  const lines = splitLines(str)
  const start = lines[a.blockBegin].start
  const end = lines[a.blockEnd].end
  return { ok: true, text: str.slice(0, start) + str.slice(end) }
}

/** 进程级单例（模块热重载/多份加载共享队列与 generation）。 */
const STORE_KEY = Symbol.for('dsh-vercel-endpointlock.hosts-store')
/** 实例结构/能力版本：热升级未重启时旧实例缺少新方法，按版本原地升级 prototype（或目标变化时重建）。 */
export const HOSTS_STORE_VERSION = 3

export class HostsStore {
  constructor({ hostsPath, profileRoot, platform = 'linux', fs: fsi = fs, now = () => Date.now() } = {}) {
    this.hostsPath = hostsPath
    this.profileRoot = profileRoot
    this.platform = platform
    this.fs = fsi
    this.now = now
    this.version = HOSTS_STORE_VERSION
    this.backupDir = join(profileRoot, 'vercel-endpointlock-backup')
    this.backupPath = join(this.backupDir, 'hosts.bak')
    this.freezePath = join(profileRoot, 'vercel-endpointlock-freeze.json')
    this.freezeMirror = join(this.backupDir, 'freeze.json')
    this.freezeFiles = [this.freezePath, this.freezeMirror]
    this.journalPath = join(profileRoot, 'vercel-endpointlock-write-journal.json')
    this.eol = platform === 'win32' ? '\r\n' : '\n'
    this.frozen = null
    this.generation = 0
    this.queue = Promise.resolve()
  }

  static attach(store) {
    globalThis[STORE_KEY] = store
    return store
  }

  static current() {
    return globalThis[STORE_KEY]
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** 加载冻结标记；缺失时只在“未完成的写入日志”时冻结（编码/结构异常由 monitor 报状态并给修复入口）。 */
  async init() {
    const inMem = this.frozen
    this.frozen = null
    for (const f of this.freezeFiles) {
      try {
        const j = JSON.parse(await this.fs.readFile(f, 'utf8'))
        if (j && typeof j.action === 'string') { this.frozen = j; break }
      } catch { /* missing/invalid */ }
    }
    if (this.frozen) return this.frozen
    if (inMem && typeof inMem.action === 'string') { this.frozen = inMem; return this.frozen }
    let journal = false
    try { await this.fs.readFile(this.journalPath, 'utf8'); journal = true } catch { /* none */ }
    if (journal) await this.setFrozen('write_verify_failed', 'init: 检测到未完成的写入日志，保守冻结')
    return this.frozen
  }

  async writeJournal(entry) {
    try {
      await this.fs.mkdir(this.profileRoot, { recursive: true, mode: 0o700 })
      await this.fs.writeFile(this.journalPath, JSON.stringify(entry || {}), { mode: 0o600 })
      return { ok: true }
    } catch (e) { return { ok: false, error: errCode(e) } }
  }

  async clearJournal() {
    try { await this.fs.unlink(this.journalPath) } catch { /* ignore */ }
  }

  async saveFrozen() {
    const data = JSON.stringify(this.frozen)
    const errors = []
    for (const f of this.freezeFiles) {
      try {
        await this.fs.mkdir(dirname(f), { recursive: true, mode: 0o700 })
        await this.fs.writeFile(f, data, { mode: 0o600 })
      } catch (e) { errors.push(`${f}:${errCode(e)}`) }
    }
    return { ok: errors.length === 0, errors }
  }

  async setFrozen(action, error) {
    this.frozen = { action, error: error || null, at: this.now() }
    await this.saveFrozen()
    return this.frozen
  }

  /** 删除两处冻结标记；ENOENT 视为成功，其它错误算失败并列出仍在的路径。 */
  async clearFrozen() {
    const remaining = []
    const errors = []
    for (const f of this.freezeFiles) {
      try { await this.fs.unlink(f) } catch (e) {
        if (e.code !== 'ENOENT') { remaining.push(f); errors.push(errCode(e)) }
      }
    }
    if (remaining.length > 0) return { ok: false, remaining, errors }
    this.frozen = null
    return { ok: true }
  }

  async ensureBackup(raw) {
    try {
      await this.fs.mkdir(this.backupDir, { recursive: true, mode: 0o700 })
      await this.fs.writeFile(this.backupPath, Buffer.from(raw, 'latin1'), { mode: 0o600 })
      return { ok: true }
    } catch (e) { return { ok: false, error: errCode(e) } }
  }

  /** 写 hosts：优先 temp+rename；目录不可写/rename 失败时回退直接改写（非原子）。 */
  async rawWrite(text) {
    const buf = Buffer.from(text, 'latin1')
    const st = await this.fs.stat(this.hostsPath).catch(() => null)
    if (this.platform === 'win32' && st && typeof st.mode === 'number' && (st.mode & 0o200) === 0) {
      return { ok: false, error: 'EREADONLY', readonly: true }
    }
    if (this.platform === 'win32') {
      // Windows：原地写（open r+ / write / truncate），保留文件身份、ACL/安全描述符与硬链接；
      // 对 DNS Client/杀软/索引器短暂占用做重试；仍失败则报 EACCES/EBUSY 交给上层提示。
      return this.writeInPlace(buf)
    }
    const tmp = `${this.hostsPath}.dsh-vercel-endpointlock.tmp`
    try {
      await this.fs.writeFile(tmp, buf, { mode: st?.mode ?? 0o644 })
      if (st && typeof process.getuid === 'function' && process.getuid() === 0) {
        await this.fs.chown(tmp, st.uid, st.gid).catch(() => {})
      }
      await this.fs.rename(tmp, this.hostsPath)
      return { ok: true }
    } catch (e) {
      if (!['EACCES', 'EPERM', 'EBUSY', 'EXDEV'].includes(e.code)) return { ok: false, error: errCode(e) }
      await this.fs.unlink(tmp).catch(() => {})
    }
    return this.writeInPlace(buf, 1)
  }

  async writeInPlace(buf, attempts = 3) {
    let last = null
    for (let i = 0; i < attempts; i += 1) {
      try {
        const fh = await this.fs.open(this.hostsPath, 'r+')
        try {
          await fh.write(buf, 0, buf.length, 0)
          await fh.truncate(buf.length)
          if (typeof fh.sync === 'function') await fh.sync().catch(() => {})
        } finally { await fh.close() }
        return { ok: true, direct: true }
      } catch (e) {
        last = e
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) break
        if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 100 * (i + 1)))
      }
    }
    return { ok: false, error: errCode(last), errorCode: last?.code }
  }

  /** 显式修复 hosts 编码（备份原始字节 → journal → 写 → 回读校验）；需用户点按钮触发。 */
  async repairHosts() {
    return this.enqueue(async () => {
      let raw
      try { raw = await this.fs.readFile(this.hostsPath, 'latin1') } catch (e) {
        return { ok: false, action: readAction(e), error: errCode(e) }
      }
      const fix = repairHostsText(raw)
      if (!fix.ok) {
        return { ok: false, action: 'unsupported_hosts_encoding', error: `无法自动修复编码(${fix.reason})，请先备份 hosts 后手动改为 UTF-8/ANSI`, encodingIssue: detectEncoding(raw) }
      }
      if (!fix.changed) return { ok: true, changed: false, message: 'hosts 编码正常，无需修复' }
      let auditPath = null
      try {
        await this.fs.mkdir(this.backupDir, { recursive: true, mode: 0o700 })
        auditPath = join(this.backupDir, `hosts.bak.repair-${this.now()}`)
        await this.fs.writeFile(auditPath, Buffer.from(raw, 'latin1'), { mode: 0o600 })
      } catch (e) {
        return { ok: false, action: 'backup_failed', error: `修复前备份失败: ${errCode(e)}` }
      }
      const journal = await this.writeJournal({ at: this.now(), type: 'repair' })
      if (!journal.ok) {
        return { ok: false, action: 'backup_failed', error: `journal:${journal.error}`, backupPath: auditPath }
      }
      const w = await this.rawWrite(fix.text)
      if (!w.ok) {
        await this.clearJournal()
        return { ok: false, action: writeAction(w.error), error: w.error, backupPath: auditPath }
      }
      const after = await this.fs.readFile(this.hostsPath, 'latin1').catch(() => null)
      if (after !== fix.text) {
        try {
          const orig = await this.fs.readFile(auditPath, 'latin1')
          await this.rawWrite(orig)
        } catch { /* ignore */ }
        await this.clearJournal()
        return { ok: false, action: 'write_verify_failed', error: '修复后回读不一致，已恢复原始字节', backupPath: auditPath }
      }
      await this.clearJournal()
      if (this.frozen) {
        const cleared = await this.clearFrozen()
        if (!cleared.ok) {
          return { ok: false, action: 'write_verify_failed', error: `编码已修复但冻结标记删除失败: ${cleared.remaining.join(', ')}`, backupPath: auditPath }
        }
      }
      return {
        ok: true, action: 'repaired', changed: true,
        removedBytes: fix.removedBytes ?? null, converted: fix.converted ?? null, backupPath: auditPath,
      }
    })
  }

  async recoverFromBackup() {
    try {
      const b = await this.fs.readFile(this.backupPath, 'latin1')
      const w = await this.rawWrite(b)
      if (!w.ok) return { ok: false, error: w.error }
      const chk = await this.fs.readFile(this.hostsPath, 'latin1').catch(() => null)
      return chk === b ? { ok: true } : { ok: false, error: 'verify_mismatch' }
    } catch (e) { return { ok: false, error: errCode(e) } }
  }

  /** 只读分析（不写盘）；frozen 时也允许。 */
  async readOnly() {
    return this.enqueue(async () => {
      try {
        const raw = await this.fs.readFile(this.hostsPath, 'latin1')
        return { ok: true, raw, analysis: analyzeHosts(raw) }
      } catch (e) {
        return { ok: false, action: readAction(e), error: errCode(e) }
      }
    })
  }

  async _mutateLocked(intent, owner) {
    if (owner.kind === 'mutation' && this.frozen) {
      return { ok: false, skipped: 'frozen', action: this.frozen.action, warnings: ['frozen'] }
    }
    if (owner.kind !== 'restoreConfirm' && owner.generation !== this.generation) {
      return { ok: false, skipped: 'stale' }
    }
    let raw
    try { raw = await this.fs.readFile(this.hostsPath, 'latin1') } catch (e) {
      return { ok: false, action: readAction(e), error: errCode(e) }
    }
    if (intent.type === 'none') return { ok: true, action: 'none', raw, analysis: analyzeHosts(raw) }
    const a = analyzeHosts(raw)
    if (a.encoding !== 'ok') return { ok: false, action: 'unsupported_hosts_encoding' }
    if (a.corrupt || a.incomplete) return { ok: false, action: 'corrupt_block' }
    if (intent.type === 'write' && a.foreignLines.length > 0) return { ok: false, action: 'conflict', lines: a.foreignLines }
    const next = intent.type === 'write'
      ? insertOrReplaceBlock(raw, intent.ips, detectEol(raw, this.eol))
      : removeBlock(raw)
    if (!next.ok) return { ok: false, action: next.reason === 'no_ips' ? 'no_candidates' : next.reason }
    if (next.text === raw) {
      const action = intent.type === 'write' ? 'written' : (a.hasBlock ? 'removed' : 'disabled')
      return { ok: true, action, unchanged: true, raw, analysis: a }
    }
    // P4：锁内替换前二次读，外部改动则放弃（本进程前序写在锁内，不会自伤）
    let again
    try { again = await this.fs.readFile(this.hostsPath, 'latin1') } catch (e) {
      return { ok: false, action: readAction(e), error: errCode(e) }
    }
    if (again !== raw) return { ok: false, action: 'changed_externally' }
    const backup = await this.ensureBackup(raw)
    if (!backup.ok) {
      await this.setFrozen('backup_failed', `备份写入失败: ${backup.error}`)
      return { ok: false, action: 'backup_failed', error: backup.error }
    }
    const journal = await this.writeJournal({ at: this.now(), type: intent.type })
    if (!journal.ok) return { ok: false, action: 'backup_failed', error: `journal:${journal.error}` }
    const w = await this.rawWrite(next.text)
    if (!w.ok) { await this.clearJournal(); return { ok: false, action: writeAction(w.error), error: w.error } }
    const after = await this.fs.readFile(this.hostsPath, 'latin1').catch(() => null)
    if (after !== next.text) {
      const rec = await this.recoverFromBackup()
      await this.setFrozen('write_verify_failed', `写后校验失败(恢复${rec.ok ? '成功' : '失败'})`)
      if (rec.ok) await this.clearJournal()
      return {
        ok: false, action: 'write_verify_failed',
        error: rec.ok ? 'verify_mismatch' : `verify_mismatch; recover_failed=${rec.error || ''}`,
        backupPath: this.backupPath,
      }
    }
    await this.clearJournal()
    const action = intent.type === 'write' ? 'written' : (a.hasBlock ? 'removed' : 'disabled')
    return { ok: true, action, raw: next.text }
  }

  /** intent: {type:'write', ips} | {type:'delete'} | {type:'none'}；owner.kind: mutation|readOnly|restoreConfirm */
  async mutate(intent, owner = { kind: 'mutation', generation: this.generation }) {
    return this.enqueue(() => this._mutateLocked(intent, owner))
  }

  async _restoreFrozenLocked(skipBackupRestore) {
    let backupRaw = null
    try { backupRaw = await this.fs.readFile(this.backupPath, 'latin1') } catch { backupRaw = null }
    if (backupRaw !== null && !skipBackupRestore) {
      const w = await this.rawWrite(backupRaw)
      if (!w.ok) return { ok: false, action: writeAction(w.error), error: w.error, backupPath: this.backupPath }
      const chk = await this.fs.readFile(this.hostsPath, 'latin1').catch(() => null)
      if (chk !== backupRaw) return { ok: false, action: 'write_verify_failed', error: '恢复备份后回读不一致', backupPath: this.backupPath }
    }
    let raw
    try { raw = await this.fs.readFile(this.hostsPath, 'latin1') } catch (e) {
      return { ok: false, action: readAction(e), error: errCode(e), backupPath: this.backupPath }
    }
    const a = analyzeHosts(raw)
    if (a.encoding !== 'ok') return { ok: false, action: 'unsupported_hosts_encoding', backupPath: this.backupPath }
    if (a.corrupt || a.incomplete) return { ok: false, action: 'corrupt_block', backupPath: this.backupPath }
    let blockRemoved = false
    if (a.hasBlock) {
      const next = removeBlock(raw)
      if (!next.ok) return { ok: false, action: next.reason, backupPath: this.backupPath }
      const w = await this.rawWrite(next.text)
      if (!w.ok) return { ok: false, action: writeAction(w.error), error: w.error, backupPath: this.backupPath }
      const chk = await this.fs.readFile(this.hostsPath, 'latin1').catch(() => null)
      if (chk !== next.text) return { ok: false, action: 'write_verify_failed', error: '恢复后清块回读不一致', backupPath: this.backupPath }
      blockRemoved = true
    }
    const cleared = await this.clearFrozen()
    if (!cleared.ok) {
      return {
        ok: false, action: 'write_verify_failed',
        error: `冻结标记删除失败: ${cleared.remaining.join(', ')}`,
        remaining: cleared.remaining, backupPath: this.backupPath,
      }
    }
    await this.clearJournal()
    return { ok: true, action: 'disabled', blockRemoved, frozenCleared: true }
  }

  /** 显式恢复：关闭自动写后的清块/解冻。generation 取调用时的当前值。 */
  async restoreConfirm({ skipBackupRestore = false, generation = this.generation } = {}) {
    return this.enqueue(async () => {
      if (generation !== this.generation) {
        return { ok: false, action: 'config_changed', error: '配置在恢复期间再次变更，请重试' }
      }
      if (this.frozen) return this._restoreFrozenLocked(skipBackupRestore)
      return this._mutateLocked({ type: 'delete' }, { kind: 'restoreConfirm', generation })
    })
  }
}
