import { API_KEY_REFS } from './types.js'

/**
 * 解析 Vercel AI Gateway API Key。优先走宿主 credentials 服务（浏览器永远拿不到明文），
 * 其次进程环境变量。返回 `{ ref, value }` 或 undefined。
 */
export async function resolveKey(credentials, env = process.env, refs = API_KEY_REFS) {
  for (const ref of refs) {
    if (credentials !== undefined && credentials !== null) {
      try {
        const hit = await credentials.resolve(ref)
        const value = hit && hit.value
        if (typeof value === 'string' && value.trim().length > 0) {
          return { ref, value: value.trim() }
        }
      } catch {
        // 落到环境变量兜底
      }
    }
    const ambient = env ? env[ref] : undefined
    if (typeof ambient === 'string' && ambient.trim().length > 0) {
      return { ref, value: ambient.trim() }
    }
  }
  return undefined
}
