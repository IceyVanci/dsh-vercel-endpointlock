import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  analyzeHosts, blockSignature, detectEol, insertOrReplaceBlock, removeBlock, renderBlock, HostsStore, HOSTS_STORE_VERSION, MARK_BEGIN, MARK_END, detectEncoding, repairHostsText,
} from '../lib/hosts-file.js'
import { getHostsStore } from '../lib/index.js'
import { detectPlatform } from '../lib/platform.js'
import { decideEgress, EgressMonitor } from '../lib/egress-monitor.js'
import { resolveCandidates, resolve6Info, probeIp, probeCandidates } from '../lib/egress-probe.js'

const DOMAIN = 'ai-gateway.vercel.sh'
const tmpdir = () => fs.mkdtemp(path.join(os.tmpdir(), 'vpu-egress-'))

function fakePlatform(hostsPath, extra = {}) {
  return { os: 'linux', supported: true, writable: true, writeHostsSupported: true, reason: null, wsl: false, container: false, symlink: false, hostsPath, ...extra }
}

test('hosts 纯函数：插入/替换/删除/CRLF/外域精确匹配/损坏/UTF-16', () => {
  const base = '127.0.0.1 localhost\r\n192.168.1.2 ai-gateway.vercel.sh.example.com\r\n'
  assert.equal(analyzeHosts(base).foreignLines.length, 0)
  const added = insertOrReplaceBlock(base, ['64.239.109.65'], detectEol(base))
  assert.equal(added.ok, true)
  assert.match(added.text, new RegExp(MARK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(analyzeHosts(added.text).blockIps[0], '64.239.109.65')
  // CRLF 保持
  assert.equal(added.text.slice(-2), '\r\n')
  // 替换不产生重复标记
  const replaced = insertOrReplaceBlock(added.text, ['64.239.123.193'])
  const a = analyzeHosts(replaced.text)
  assert.deepEqual(a.blockIps, ['64.239.123.193'])
  // 删除后回到原文（含 CRLF）
  assert.equal(removeBlock(replaced.text).text, base)
  assert.equal(removeBlock(added.text).text, base)
  // 块外手写同域名 ⇒ foreignEntries；写拒绝，删允许
  const manual = `${base}1.2.3.4 ai-gateway.vercel.sh\n`
  assert.equal(analyzeHosts(manual).foreignLines.length, 1)
  assert.equal(insertOrReplaceBlock(manual, ['1.2.3.4']).reason, 'conflict')
  // 损坏块（begin 无 end）
  const broken = `127.0.0.1 localhost\n${MARK_BEGIN}\n1.2.3.4 ${DOMAIN}\n`
  assert.equal(analyzeHosts(broken).corrupt, true)
  assert.equal(insertOrReplaceBlock(broken, ['1.2.3.4']).reason, 'corrupt_block')
  assert.equal(removeBlock(broken).reason, 'corrupt_block')
  // 块内 IP 超 4 个 ⇒ incomplete
  const tooMany = `${MARK_BEGIN}\n${[1, 2, 3, 4, 5].map((i) => `1.2.3.${i} ${DOMAIN}`).join('\n')}\n${MARK_END}\n`
  assert.equal(analyzeHosts(tooMany).incomplete, true)
  // UTF-16LE BOM / NUL 字节 ⇒ 不支持
  assert.equal(analyzeHosts('\xFF\xFE1\x00.\x002').encoding, 'unsupported_hosts_encoding')
  assert.equal(analyzeHosts('a\0b').encoding, 'unsupported_hosts_encoding')
})

test('平台识别：win32 路径 / linux 正常 / WSL / 容器 / symlink', () => {
  const fsOk = { readFileSync: () => 'Linux version', existsSync: () => false, lstatSync: () => ({ isSymbolicLink: () => false }), accessSync: () => {}, statSync: () => ({ isFile: () => true }) }
  const win = detectPlatform({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, fsImpl: fsOk })
  assert.equal(win.hostsPath, 'C:\\Windows\\System32\\drivers\\etc\\hosts')
  assert.equal(win.supported, true)
  assert.equal(win.writeHostsSupported, true) // Windows 原地写路径已实现
  const lin = detectPlatform({ platform: 'linux', env: {}, fsImpl: fsOk })
  assert.equal(lin.hostsPath, '/etc/hosts')
  assert.equal(lin.writeHostsSupported, true)
  const wsl = detectPlatform({ platform: 'linux', env: {}, fsImpl: { ...fsOk, readFileSync: () => 'microsoft-standard-WSL2' } })
  assert.equal(wsl.reason, 'wsl')
  const ctr = detectPlatform({ platform: 'linux', env: { container: 'docker' }, fsImpl: fsOk })
  assert.equal(ctr.reason, 'container')
  const sym = detectPlatform({ platform: 'linux', env: {}, fsImpl: { ...fsOk, lstatSync: () => ({ isSymbolicLink: () => true }) } })
  assert.equal(sym.reason, 'symlink')
  const noPerm = detectPlatform({ platform: 'linux', env: {}, fsImpl: { ...fsOk, accessSync: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }) } } })
  assert.equal(noPerm.writable, false)
  const mac = detectPlatform({ platform: 'darwin', env: {}, fsImpl: fsOk })
  assert.equal(mac.supported, false)
})

test('决策表：frozen/disabled/不支持/无权限/AAAA/无候选/全坏/健康/suspect/写块', () => {
  const base = {
    config: { writeHosts: true, probeEnabled: true, failThreshold: 2 },
    platform: { supported: true, writable: true, writeHostsSupported: true },
    frozen: null, aaaaPresent: false, aaaaUnknown: false, candidates: ['1.1.1.1', '2.2.2.2'],
    healthy: ['1.1.1.1'], systemIps: ['2.2.2.2'], systemError: null, ipState: new Map(), blockIps: null,
  }
  assert.equal(decideEgress({ ...base, config: { ...base.config, writeHosts: false } }).action, 'disabled')
  assert.equal(decideEgress({ ...base, frozen: { action: 'write_verify_failed' } }).action, 'write_verify_failed')
  assert.equal(decideEgress({ ...base, platform: { ...base.platform, supported: false } }).action, 'unsupported')
  assert.equal(decideEgress({ ...base, platform: { ...base.platform, writable: false } }).action, 'no_permission')
  assert.equal(decideEgress({ ...base, aaaaPresent: true }).action, 'aaaa_present')
  assert.equal(decideEgress({ ...base, aaaaUnknown: true }).action, 'aaaa_unknown')
  assert.equal(decideEgress({ ...base, candidates: [] }).action, 'no_candidates')
  assert.equal(decideEgress({ ...base, healthy: [] }).action, 'all_unhealthy')
  assert.equal(decideEgress({ ...base, systemIps: ['1.1.1.1'] }).action, 'system_healthy')
  // 系统答案 2.2.2.2 可疑（1 次失败，阈值 2）：无块/块只含健康 IP ⇒ 保持 system_suspect；块含坏 IP ⇒ 重写
  const ipState = new Map([['2.2.2.2', { failures: 1 }]])
  assert.equal(decideEgress({ ...base, ipState, blockIps: null }).action, 'system_suspect')
  assert.equal(decideEgress({ ...base, ipState, blockIps: ['1.1.1.1'] }).action, 'system_suspect')
  const rewrite = decideEgress({ ...base, ipState, blockIps: ['2.2.2.2'] })
  assert.equal(rewrite.action, 'written')
  assert.deepEqual(rewrite.intent.ips, ['1.1.1.1'])
  // 全失败一次（未达阈值）也必须先用健康池为空分支（删块），不能报 system_healthy
  assert.equal(decideEgress({ ...base, healthy: [], ipState: new Map([['1.1.1.1', { failures: 1 }], ['2.2.2.2', { failures: 1 }]]) }).action, 'all_unhealthy')
  // 用户锁定：优先于 writeHosts/probeEnabled，也优先于“系统健康就删块”。
  const locked = decideEgress({ ...base, config: { ...base.config, writeHosts: false, probeEnabled: false, lockedIp: '1.1.1.1' }, systemIps: ['1.1.1.1'] })
  assert.equal(locked.action, 'locked')
  assert.deepEqual(locked.intent, { type: 'write', ips: ['1.1.1.1'] })
  assert.equal(decideEgress({ ...base, config: { ...base.config, writeHosts: false, lockedIp: '2.2.2.2' } }).action, 'locked_unhealthy')
  assert.equal(decideEgress({ ...base, config: { ...base.config, lockedIp: '1.1.1.1' }, aaaaPresent: true }).action, 'locked_aaaa_conflict')
  assert.equal(decideEgress({ ...base, config: { ...base.config, lockedIp: '1.1.1.1' }, platform: { ...base.platform, writable: false } }).action, 'no_permission')
})

test('探测：候选并集/系统 Resolver 参数/AAAA 三态/probeIp 参数', async () => {
  const calls = []
  class FakeResolver {
    constructor(opts) { this.opts = opts; this.servers = [] }
    setServers(s) { this.servers = s }
    async resolve4() { calls.push({ type: '4', servers: this.servers, opts: this.opts }); return this.servers.length ? ['2.2.2.2', 'bad'] : ['1.1.1.1'] }
    async resolve6() { calls.push({ type: '6', servers: this.servers }); if (this.servers.includes('8.8.8.8')) throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); throw Object.assign(new Error('none'), { code: 'ENODATA' }) }
  }
  const res = await resolveCandidates({ resolvers: ['9.9.9.9'], Resolver: FakeResolver, timeoutMs: 2000, tries: 1 })
  assert.deepEqual(res.candidates.sort(), ['1.1.1.1', '2.2.2.2'])
  assert.equal(res.system.error, null)
  assert.deepEqual(calls[0].opts, { timeout: 2000, tries: 1 })
  assert.ok(calls.some((c) => c.type === '4' && c.servers[0] === '9.9.9.9'))
  const aaaa = await resolve6Info({ resolvers: ['8.8.8.8'], Resolver: FakeResolver })
  assert.equal(aaaa.aaaaPresent, false)
  assert.equal(aaaa.aaaaUnknown, true)
  // probeIp：handshake 参数（host=IP, servername=domain, rejectUnauthorized）
  const seen = []
  const tlsStub = (opts) => {
    seen.push(opts)
    const handlers = {}
    const sock = { authorized: true, once(ev, fn) { handlers[ev] = fn }, destroy() {} }
    setImmediate(() => handlers.secureConnect && handlers.secureConnect())
    return sock
  }
  const ok = await probeIp('64.239.109.65', { tlsConnect: tlsStub, timeoutMs: 100 })
  assert.equal(ok.ok, true)
  assert.equal(typeof ok.latencyMs, 'number')
  assert.equal(seen[0].host, '64.239.109.65')
  assert.equal(seen[0].servername, DOMAIN)
  assert.equal(seen[0].rejectUnauthorized, true)
  const bad = await probeIp('1.1.1.1', { tlsConnect: () => { const h = {}; const s = { once(e, f) { h[e] = f }, destroy() {} }; setImmediate(() => h.error && h.error({ code: 'ECONNREFUSED' })); return s }, timeoutMs: 100 })
  assert.equal(bad.ok, false)
  const all = await probeCandidates(['a', 'b'], { tlsConnect: (o) => { const h = {}; const s = { authorized: true, once(e, f) { h[e] = f }, destroy() {} }; setImmediate(() => (o.host === 'a' ? h.secureConnect && h.secureConnect() : h.error && h.error({ code: 'ETIMEDOUT' }))); return s }, timeoutMs: 100 })
  assert.deepEqual(all.healthy, ['a'])
  assert.equal(all.results.length, 2)
  assert.equal(all.results[0].ok, true)
  assert.equal(all.results[1].ok, false)
})

test('HostsStore：写块 + 备份 + 替换 + 删除；冻结恢复分支 A/B', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  assert.equal(store.frozen, null)
  const gen = ++store.generation
  const owner = { kind: 'mutation', generation: gen }
  const w = await store.mutate({ type: 'write', ips: ['64.239.109.65'] }, owner)
  assert.equal(w.ok, true)
  assert.equal(w.action, 'written')
  const text = await fs.readFile(hostsPath, 'utf8')
  assert.match(text, /64\.239\.109\.65 ai-gateway\.vercel\.sh/)
  assert.equal(await fs.readFile(store.backupPath, 'utf8'), '127.0.0.1 localhost\n')
  // foreign 冲突
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n1.2.3.4 ai-gateway.vercel.sh\n')
  const conflict = await store.mutate({ type: 'write', ips: ['64.239.109.65'] }, owner)
  assert.equal(conflict.action, 'conflict')
  // 冻结恢复分支 A：从备份恢复原字节 + 解冻
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  await store.setFrozen('write_verify_failed', 'boom')
  const restored = await store.restoreConfirm({ skipBackupRestore: false, generation: gen })
  assert.equal(restored.ok, true)
  assert.equal(store.frozen, null)
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  assert.equal(await fs.readFile(store.backupPath, 'utf8'), '127.0.0.1 localhost\n')
  // 冻结恢复分支 B：无备份或已手工修复（skipBackupRestore），主标记存在、镜像不存在 ⇒ ENOENT 算成功
  await fs.writeFile(hostsPath, renderBlock(['1.2.3.4']))
  await store.setFrozen('backup_failed', 'no backup')
  await fs.unlink(store.backupPath).catch(() => {})
  await fs.unlink(store.freezeMirror).catch(() => {})
  const skipped = await store.restoreConfirm({ skipBackupRestore: true, generation: gen })
  assert.equal(skipped.ok, true)
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  // 冻结态 mutation 被拦
  await store.setFrozen('write_verify_failed', 'x')
  const blocked = await store.mutate({ type: 'write', ips: ['1.1.1.1'] }, owner)
  assert.equal(blocked.skipped, 'frozen')
})

test('监控集成：系统答案坏 + 健康候选 ⇒ 写块；系统恢复健康 ⇒ 删块；writeHosts=false 不写', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  const good = '64.239.109.65'
  const bad = '64.239.123.129'
  let systemIps = [bad]
  const deps = {
    resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: systemIps, error: null }, candidates: [bad, good] }),
    resolve6Info: async () => ({ aaaaPresent: false, aaaaUnknown: false }),
    probeCandidates: async (ips) => ({ healthy: ips.filter((i) => i === good), unhealthy: ips.filter((i) => i !== good).map((ip) => ({ ip, error: 'timeout' })) }),
  }
  const config = { probeEnabled: true, writeHosts: true, intervalMinutes: 5, failThreshold: 1 }
  const monitor = new EgressMonitor({ config, platform: fakePlatform(hostsPath), store, deps })
  await monitor.trigger('manual')
  assert.equal(monitor.snapshot().action, 'written')
  assert.match(await fs.readFile(hostsPath, 'utf8'), new RegExp(good))
  // 系统答案恢复健康 ⇒ 删块
  systemIps = [good]
  await monitor.trigger('manual')
  assert.equal(monitor.snapshot().action, 'system_healthy')
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  // 冻结后不写
  await store.setFrozen('write_verify_failed', 'x')
  systemIps = [bad]
  await monitor.trigger('manual')
  assert.equal(monitor.snapshot().action, 'write_verify_failed')
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  monitor.dispose()
})

test('writeHosts=false：apply 清理一次，之后只读不写', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, `127.0.0.1 localhost\n${renderBlock(['1.2.3.4'])}`)
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  const monitor = new EgressMonitor({
    config: { probeEnabled: true, writeHosts: false, intervalMinutes: 5, failThreshold: 2 },
    platform: fakePlatform(hostsPath), store,
    deps: {
      resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: ['9.9.9.9'], error: null }, candidates: ['9.9.9.9'] }),
      resolve6Info: async () => ({ aaaaPresent: false, aaaaUnknown: false }),
      probeCandidates: async () => ({ healthy: ['9.9.9.9'], unhealthy: [] }),
    },
  })
  await monitor.cleanupPass()
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  await monitor.trigger('manual')
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  monitor.dispose()
})

test('HostsStore 初始化自查：正常写入后重启不误冻结；遗留 journal 触发冻结', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  const gen = ++store.generation
  const w = await store.mutate({ type: 'write', ips: ['64.239.109.65'] }, { kind: 'mutation', generation: gen })
  assert.equal(w.ok, true)
  // 此时 hosts 有块、备份是写入前的旧内容（无块）——正常重启不得误冻结
  const store2 = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store2.init()
  assert.equal(store2.frozen, null)
  // 遗留未完成写入日志 ⇒ 保守冻结
  await fs.writeFile(path.join(dir, 'vercel-endpointlock-write-journal.json'), '{}')
  const store3 = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store3.init()
  assert.ok(store3.frozen)
  assert.equal(store3.frozen.action, 'write_verify_failed')
})

test('配置归一化/校验', async () => {
  const { normalizeEgressConfig, validateEgressConfig } = await import('../lib/index.js')
  assert.deepEqual(normalizeEgressConfig({}), { probeEnabled: true, writeHosts: false, intervalMinutes: 5, failThreshold: 2, lockedIp: '' })
  assert.equal(normalizeEgressConfig({ lockedIp: '64.239.109.65' }).lockedIp, '64.239.109.65')
  assert.equal(normalizeEgressConfig({ lockedIp: 'not-an-ip' }).lockedIp, '')
  assert.equal(validateEgressConfig({ lockedIp: '64.239.109.65' }).ok, true)
  assert.equal(validateEgressConfig({ lockedIp: 'bad' }).ok, false)
  assert.equal(normalizeEgressConfig({ intervalMinutes: 99 }).intervalMinutes, 5)
  assert.equal(validateEgressConfig({ intervalMinutes: 0 }).ok, false)
  assert.deepEqual(validateEgressConfig({ writeHosts: true }).config, { writeHosts: true })
})

test('client 槽位顺序：设置槽位在 conversation.input.right 之前注册', async () => {
  const src = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  const a = src.indexOf('slots.inject("plugins.bundle.config"')
  const b = src.indexOf('slots.inject("settings.section"')
  const c = src.indexOf('slots.inject("conversation.input.right"')
  assert.ok(a > 0 && b > 0 && c > 0 && a < c && b < c)
})


test('编码：NUL 前缀被识别且不误冻结；显式 repair 备份后清理前缀', async () => {
  const clean = '127.0.0.1 localhost\n1.2.3.4 ai-gateway.vercel.sh.example.com\n'
  const nulPrefix = '\0'.repeat(4096) + clean
  assert.equal(detectEncoding(nulPrefix).kind, 'nul_prefix')
  assert.equal(detectEncoding(nulPrefix).prefixBytes, 4096)
  assert.equal(analyzeHosts(nulPrefix).encoding, 'unsupported_hosts_encoding')
  assert.equal(analyzeHosts(nulPrefix).encodingIssue.kind, 'nul_prefix')
  assert.equal(repairHostsText(nulPrefix).text, clean)
  assert.equal(detectEncoding('a\0b').kind, 'nul_bytes')
  assert.equal(repairHostsText('a\0b').ok, false)
  // UTF-16LE BOM → 可显式转 UTF-8（不自动）
  const utf16 = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(clean, 'utf16le')]).toString('latin1')
  assert.equal(detectEncoding(utf16).kind, 'utf16le')
  const fixed = repairHostsText(utf16)
  assert.equal(fixed.ok, true)
  assert.equal(fixed.text, clean)
  // store.init 不因编码异常冻结/误报 backup_failed
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, Buffer.from(nulPrefix, 'latin1'))
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  assert.equal(store.frozen, null)
  const rep = await store.repairHosts()
  assert.equal(rep.ok, true)
  assert.equal(rep.action, 'repaired')
  assert.equal(await fs.readFile(hostsPath, 'latin1'), clean)
  assert.ok(rep.backupPath && (await fs.readFile(rep.backupPath, 'latin1')) === nulPrefix)
  assert.equal((await store.readOnly()).analysis.encoding, 'ok')
})

function fsProxy(overrides = {}) {
  const base = {}
  for (const k of ['readFile', 'writeFile', 'mkdir', 'unlink', 'stat', 'rename', 'open', 'chown', 'lstat']) base[k] = (...a) => fs[k](...a)
  return Object.assign(base, overrides)
}

test('Windows 写路径：原地写保留 inode（不 rename）；EBUSY 重试；EACCES/只读映射 no_permission', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\r\n')
  const ino0 = (await fs.stat(hostsPath)).ino
  let renames = 0
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'win32', fs: fsProxy({ rename: async (...a) => { renames += 1; return fs.rename(...a) } }) })
  await store.init(); store.generation += 1
  const w = await store.mutate({ type: 'write', ips: ['64.239.109.65'] }, { kind: 'mutation', generation: store.generation })
  assert.equal(w.ok, true)
  assert.equal(renames, 0)
  assert.equal((await fs.stat(hostsPath)).ino, ino0)
  assert.match(await fs.readFile(hostsPath, 'utf8'), /64\.239\.109\.65 ai-gateway\.vercel\.sh/)
  // EBUSY 重试：第一次 open 抛 EBUSY，之后成功
  let opens = 0
  const storeBusy = new HostsStore({ hostsPath, profileRoot: dir, platform: 'win32', fs: fsProxy({ open: async (...a) => { opens += 1; if (opens === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return fs.open(...a) } }) })
  await storeBusy.init(); storeBusy.generation += 1
  const w2 = await storeBusy.mutate({ type: 'write', ips: ['64.239.123.193'] }, { kind: 'mutation', generation: storeBusy.generation })
  assert.equal(w2.ok, true)
  assert.ok(opens >= 2)
  // EACCES → no_permission
  const storeDenied = new HostsStore({ hostsPath, profileRoot: dir, platform: 'win32', fs: fsProxy({ open: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } }) })
  await storeDenied.init(); storeDenied.generation += 1
  const w3 = await storeDenied.mutate({ type: 'write', ips: ['64.239.109.193'] }, { kind: 'mutation', generation: storeDenied.generation })
  assert.equal(w3.ok, false)
  assert.equal(w3.action, 'no_permission')
  // 只读属性 → no_permission
  await fs.chmod(hostsPath, 0o444)
  const storeRo = new HostsStore({ hostsPath, profileRoot: dir, platform: 'win32' })
  await storeRo.init(); storeRo.generation += 1
  const w4 = await storeRo.mutate({ type: 'write', ips: ['64.239.109.1'] }, { kind: 'mutation', generation: storeRo.generation })
  assert.equal(w4.ok, false)
  assert.equal(w4.action, 'no_permission')
  await fs.chmod(hostsPath, 0o644)
})

test('生效验证：写块后调用 flushdns → lookup 确认 → HTTPS 验证；失败只告警', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init(); store.generation += 1
  const good = '64.239.109.65'; const bad = '64.239.123.129'
  const calls = []
  const deps = {
    resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: [bad], error: null }, candidates: [bad, good] }),
    resolve6Info: async () => ({ aaaaPresent: false, aaaaUnknown: false }),
    probeCandidates: async (ips) => ({ healthy: ips.filter((i) => i === good), unhealthy: ips.filter((i) => i !== good).map((ip) => ({ ip, error: 'timeout' })) }),
    verifyHttps: async () => { calls.push('https'); return { ok: true, status: 308 } },
    delay: async () => {},
  }
  const monitor = new EgressMonitor({
    config: { probeEnabled: true, writeHosts: true, intervalMinutes: 5, failThreshold: 1 },
    platform: fakePlatform(hostsPath), store, deps,
    flushDns: async () => { calls.push('flush') },
    lookup: async () => { calls.push('lookup'); return [good] },
  })
  await monitor.trigger('manual')
  assert.deepEqual(calls, ['flush', 'lookup', 'https'])
  assert.deepEqual(monitor.snapshot().verify, { lookup: 'ok', https: 'ok' })
  assert.equal(monitor.snapshot().managedBlock.present, true)
  // lookup 不匹配 ⇒ 不跑 HTTPS，只告警
  const calls2 = []
  const good2 = '64.239.123.193'
  const deps2 = {
    ...deps,
    delay: async () => {},
    resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: [bad], error: null }, candidates: [bad, good2] }),
    probeCandidates: async (ips) => ({ healthy: ips.filter((i) => i === good2), unhealthy: ips.filter((i) => i !== good2).map((ip) => ({ ip, error: 'timeout' })) }),
    verifyHttps: async () => { calls2.push('https'); return { ok: true } },
  }
  const m2 = new EgressMonitor({
    config: { probeEnabled: true, writeHosts: true, intervalMinutes: 5, failThreshold: 1 },
    platform: fakePlatform(hostsPath), store, deps: deps2,
    flushDns: async () => { calls2.push('flush') }, lookup: async () => { calls2.push('lookup'); return ['9.9.9.9'] },
  })
  await m2.trigger('manual')
  assert.deepEqual(calls2, ['flush', 'lookup', 'lookup', 'lookup'])
  assert.equal(m2.snapshot().verify.lookup, 'mismatch')
  assert.ok(m2.snapshot().warnings.includes('lookup_mismatch'))
  monitor.dispose(); m2.dispose()
})

test('监控：编码异常不冻结，报 unsupported_hosts_encoding；repair 后无需再探测即恢复', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, Buffer.from('\0'.repeat(100) + '127.0.0.1 localhost\n', 'latin1'))
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  assert.equal(store.frozen, null)
  const monitor = new EgressMonitor({
    config: { probeEnabled: true, writeHosts: true, intervalMinutes: 5, failThreshold: 2 },
    platform: fakePlatform(hostsPath), store, deps: {
      resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: ['1.1.1.1'], error: null }, candidates: ['1.1.1.1'] }),
      resolve6Info: async () => ({ aaaaPresent: false, aaaaUnknown: false }),
      probeCandidates: async () => ({ healthy: ['1.1.1.1'], unhealthy: [] }),
    },
  })
  await monitor.trigger('manual')
  assert.equal(monitor.snapshot().action, 'unsupported_hosts_encoding')
  assert.equal(monitor.snapshot().encodingIssue.kind, 'nul_prefix')
  assert.equal(monitor.snapshot().error, null)
  const rep = await monitor.repair()
  assert.equal(rep.ok, true)
  // 回归：repair 回执后的 snapshot 必须已经干净，不能依赖下一次 trigger
  const snap = monitor.snapshot()
  assert.equal(snap.action, 'repaired')
  assert.notEqual(snap.action, 'unsupported_hosts_encoding')
  assert.equal(snap.encodingIssue, null)
  assert.equal(snap.warnings.includes('unsupported_hosts_encoding'), false)
  assert.equal(snap.error, null)
  assert.equal(snap.frozen, null)
  assert.deepEqual(snap.managedBlock, { present: false, ips: [], preview: '' })
  monitor.dispose()
})

test('监控：repair 成功但 changed=false（hosts 已被外部修好）也立即消除编码异常态', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  const clean = '127.0.0.1 localhost\n'
  await fs.writeFile(hostsPath, Buffer.from('\0'.repeat(16) + clean, 'latin1'))
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  const monitor = new EgressMonitor({
    config: { probeEnabled: true, writeHosts: true, intervalMinutes: 5, failThreshold: 2 },
    platform: fakePlatform(hostsPath), store, deps: {
      resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: ['1.1.1.1'], error: null }, candidates: ['1.1.1.1'] }),
      resolve6Info: async () => ({ aaaaPresent: false, aaaaUnknown: false }),
      probeCandidates: async () => ({ healthy: ['1.1.1.1'], unhealthy: [] }),
    },
  })
  await monitor.trigger('manual')
  assert.equal(monitor.snapshot().action, 'unsupported_hosts_encoding')
  // 模拟用户/外部工具已把 hosts 改回正常，再点修复 ⇒ store.repairHosts 返回 ok/changed=false
  await fs.writeFile(hostsPath, clean)
  const rep = await monitor.repair()
  assert.equal(rep.ok, true)
  assert.equal(rep.changed, false)
  const snap = monitor.snapshot()
  assert.notEqual(snap.action, 'unsupported_hosts_encoding')
  assert.equal(snap.encodingIssue, null)
  assert.equal(snap.warnings.includes('unsupported_hosts_encoding'), false)
  monitor.dispose()
})

test('监控：repair 成功后紧接 readOnly 失败 ⇒ action 降级并记录 error，不声称已确认干净', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  const store = {
    backupPath: path.join(dir, 'hosts.bak'), frozen: null, generation: 0, queue: Promise.resolve(),
    repairHosts: async () => ({ ok: true, changed: true, action: 'repaired' }),
    readOnly: async () => ({ ok: false, action: 'no_permission', error: 'EACCES' }),
  }
  const monitor = new EgressMonitor({
    config: { probeEnabled: true, writeHosts: true, intervalMinutes: 5, failThreshold: 2 },
    platform: fakePlatform(hostsPath), store,
  })
  monitor.status.action = 'unsupported_hosts_encoding'
  monitor.status.encodingIssue = { kind: 'nul_prefix', prefixBytes: 16 }
  monitor.status.warnings = ['unsupported_hosts_encoding']
  const rep = await monitor.repair()
  assert.equal(rep.ok, true)
  const snap = monitor.snapshot()
  assert.equal(snap.action, 'no_permission')
  assert.equal(snap.error, 'EACCES')
  assert.equal(snap.encodingIssue, null)
  assert.ok(snap.warnings.includes('no_permission:EACCES'))
  assert.equal(snap.warnings.includes('unsupported_hosts_encoding'), false)
  monitor.dispose()
})


test('非 Windows：rename 失败回退原地写（保留文件）', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  let renameCalls = 0
  const store = new HostsStore({
    hostsPath, profileRoot: dir, platform: 'linux',
    fs: fsProxy({ rename: async () => { renameCalls += 1; throw Object.assign(new Error('busy'), { code: 'EBUSY' }) } }),
  })
  await store.init(); store.generation += 1
  const w = await store.mutate({ type: 'write', ips: ['64.239.109.65'] }, { kind: 'mutation', generation: store.generation })
  assert.equal(w.ok, true)
  assert.equal(renameCalls, 1)
  assert.match(await fs.readFile(hostsPath, 'utf8'), /64\.239\.109\.65 ai-gateway\.vercel\.sh/)
})

test('热升级：同目标上的旧版 HostsStore 原地升级 prototype，保留队列/generation', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  const ctx = { get: (key) => (key === 'profileContext' ? { dir } : undefined) }
  // 模拟 0.2.0/0.2.1 残留：实例字段齐全，但 prototype 是旧类且没有 version
  const legacy = new HostsStore({ hostsPath, profileRoot: dir, platform: process.platform })
  delete legacy.version
  Object.setPrototypeOf(legacy, Object.prototype)
  legacy.generation = 7
  let release
  const tail = new Promise((resolve) => { release = resolve })
  legacy.queue = tail
  HostsStore.attach(legacy)
  const store = getHostsStore({ hostsPath }, ctx)
  // 原地升级：同一实例、同一 queue，旧 monitor 与新代码共用串行队列和 generation
  assert.equal(store, legacy)
  assert.equal(store.queue, tail)
  assert.equal(store.generation, 7)
  assert.equal(store.version, HOSTS_STORE_VERSION)
  assert.equal(typeof store.repairHosts, 'function')
  assert.equal(typeof store.readOnly, 'function')
  // 旧实例的在途任务未结束前，新排入的任务必须继续等待（真正共享串行队列）
  let ran = false
  const queued = store.enqueue(async () => { ran = true; return 'done' })
  await Promise.resolve()
  assert.equal(ran, false)
  release()
  assert.equal(await queued, 'done')
  assert.equal(ran, true)
  // 同版本同路径的新实例继续复用，不每次重建
  assert.equal(getHostsStore({ hostsPath }, ctx), store)
})

test('热升级：version 不匹配或缺少单个方法时升级；目标路径变化时重建', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  const ctx = { get: (key) => (key === 'profileContext' ? { dir } : undefined) }
  // version 低但方法齐全（老版本可能已有部分能力）
  const oldVersion = new HostsStore({ hostsPath, profileRoot: dir, platform: process.platform })
  oldVersion.version = 2
  HostsStore.attach(oldVersion)
  const upgraded = getHostsStore({ hostsPath }, ctx)
  assert.equal(upgraded, oldVersion)
  assert.equal(upgraded.version, HOSTS_STORE_VERSION)
  // version 正确但缺 readOnly（例如旧模块原型）
  const missing = new HostsStore({ hostsPath, profileRoot: dir, platform: process.platform })
  const proto = Object.create(Object.getPrototypeOf(missing))
  delete proto.readOnly
  Object.setPrototypeOf(missing, proto)
  HostsStore.attach(missing)
  const upgraded2 = getHostsStore({ hostsPath }, ctx)
  assert.equal(upgraded2, missing)
  assert.equal(typeof upgraded2.readOnly, 'function')
  // 目标路径变化 ⇒ 必须新建，不能复用旧文件句柄/路径
  const otherPath = path.join(dir, 'hosts-other')
  const fresh = getHostsStore({ hostsPath: otherPath }, ctx)
  assert.notEqual(fresh, upgraded2)
  assert.equal(fresh.hostsPath, otherPath)
})

test('用户锁定：复核可达后写单 IP hosts 块；锁定决策不被系统健康删块；解锁前保持', async () => {
  const dir = await tmpdir()
  const hostsPath = path.join(dir, 'hosts')
  await fs.writeFile(hostsPath, '127.0.0.1 localhost\n')
  const store = new HostsStore({ hostsPath, profileRoot: dir, platform: 'linux' })
  await store.init()
  const good = '64.239.109.65'
  const other = '64.239.123.65'
  let healthy = [good]
  const config = { probeEnabled: true, writeHosts: false, intervalMinutes: 5, failThreshold: 2, lockedIp: '' }
  const deps = {
    resolveCandidates: async () => ({ resolvers: [], system: { server: 'system', ips: ['9.9.9.9'], error: null }, candidates: [good, other] }),
    resolve6Info: async () => ({ aaaaPresent: false, aaaaUnknown: false }),
    probeCandidates: async (ips) => ({ healthy: ips.filter((i) => healthy.includes(i)), unhealthy: ips.filter((i) => !healthy.includes(i)).map((ip) => ({ ip, error: 'timeout' })), results: ips.map((ip) => ({ ip, ok: healthy.includes(ip), error: healthy.includes(ip) ? null : 'timeout', latencyMs: 12 })) }),
    probeIp: async (ip) => healthy.includes(ip) ? { ok: true, latencyMs: 12 } : { ok: false, error: 'timeout', latencyMs: 3000 },
  }
  const monitor = new EgressMonitor({ config, platform: fakePlatform(hostsPath), store, deps })
  const bad = await monitor.lock('not-an-ip')
  assert.equal(bad.ok, false)
  assert.equal((await monitor.lock('2.2.2.2')).ok, false) // 不在 healthy 名单/探测失败：拒绝锁定
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  const locked = await monitor.lock(good)
  assert.equal(locked.ok, true)
  assert.equal(monitor.snapshot().lockedIp, good)
  assert.deepEqual(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).blockIps, [good])
  // 锁定前重新复核失败：错误反馈会写回该行（不再保持旧的可达状态），且不覆盖既有 hosts 块。
  healthy = []
  const failed = await monitor.lock(good)
  assert.equal(failed.ok, false)
  assert.equal(monitor.snapshot().probe.results.find((r) => r.ip === good).ok, false)
  healthy = [good]
  // locked 时即使写自动开关关闭、系统 DNS 健康，仍保持单 IP 锁定块。
  config.writeHosts = false
  config.lockedIp = good
  await monitor.cleanupPass()
  assert.deepEqual(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).blockIps, [good])
  await monitor.trigger('manual', true)
  assert.deepEqual(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).blockIps, [good])
  assert.equal(monitor.snapshot().action, 'locked')
  assert.equal(monitor.snapshot().probe.results.length, 2) // 候选 + lockedIp 去重后仍在被测列表
  // 解锁：清空锁并显式删除托管块。
  config.lockedIp = ''
  const restored = await monitor.restore({ skipBackupRestore: true })
  assert.equal(restored.ok, true)
  assert.equal(analyzeHosts(await fs.readFile(hostsPath, 'utf8')).hasBlock, false)
  assert.equal(monitor.snapshot().lockedIp, '')
  assert.equal(monitor.snapshot().managedBlock.present, false)
  monitor.dispose()
})

