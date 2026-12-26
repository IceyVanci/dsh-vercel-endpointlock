/** 平台识别（自动，不需要用户选）：Windows / Linux；WSL/容器/symlink 不支持。 */
import fs from 'node:fs'
import path from 'node:path'

/** Windows 写入实现已补齐（原地写保留 ACL/文件身份 + 备份/校验/冻结 + flushdns/lookup/HTTPS 验证）。 */
export const WIN_WRITE_VERIFIED = true

export function detectPlatform({ platform = process.platform, env = process.env, fsImpl = fs } = {}) {
  const out = {
    os: platform === 'win32' ? 'windows' : platform, supported: false, hostsPath: null, writable: false,
    reason: null, wsl: false, container: false, symlink: false, writeHostsSupported: false,
  }
  if (platform === 'win32') {
    const root = env.SystemRoot || env.windir || 'C:\\Windows'
    out.hostsPath = path.win32.join(root, 'System32', 'drivers', 'etc', 'hosts')
    out.supported = true
    out.writeHostsSupported = WIN_WRITE_VERIFIED
  } else if (platform === 'linux') {
    out.hostsPath = '/etc/hosts'
    out.supported = true
    try {
      const pv = fsImpl.readFileSync('/proc/version', 'utf8')
      if (/microsoft|wsl/i.test(pv) || env.WSL_DISTRO_NAME) {
        out.wsl = true; out.supported = false; out.reason = 'wsl'; return out
      }
    } catch { /* ignore */ }
    let container = false
    try {
      container = Boolean(env.container)
        || (typeof fsImpl.existsSync === 'function' && (fsImpl.existsSync('/.dockerenv') || fsImpl.existsSync('/run/.containerenv') || fsImpl.existsSync('/run/systemd/container')))
        || /docker|kubepods|containerd|lxc/i.test(fsImpl.readFileSync('/proc/1/cgroup', 'utf8'))
    } catch { /* ignore */ }
    if (container) { out.container = true; out.supported = false; out.reason = 'container'; return out }
    try {
      if (fsImpl.lstatSync('/etc/hosts').isSymbolicLink()) {
        out.symlink = true; out.supported = false; out.reason = 'symlink'; return out
      }
    } catch { /* ignore */ }
    out.writeHostsSupported = true
  } else {
    out.reason = 'unsupported_os'
    return out
  }
  // 可写性弱预检（Windows 只看只读属性；以实际写入错误为准）
  try {
    if (typeof fsImpl.accessSync === 'function') {
      fsImpl.accessSync(out.hostsPath, (fs.constants && fs.constants.W_OK) || 2)
      if (typeof fsImpl.statSync === 'function') {
        const st = fsImpl.statSync(out.hostsPath)
        out.writable = !st || typeof st.isFile !== 'function' || st.isFile()
      } else out.writable = true
    } else out.writable = true
  } catch { out.writable = false }
  return out
}
