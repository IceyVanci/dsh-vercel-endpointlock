/**
 * 常量集中处。客户端另有同名常量（client.js 内），二者必须保持一致。
 */
export const PLUGIN_ID = 'dsh-vercel-endpointlock'
/** 插件自有 JSON 路由前缀（宿主 webServer 注册；默认要求宿主鉴权）。 */
export const ROUTE_PREFIX = '/vercel-endpointlock/api'
/**
 * Vercel AI Gateway 认证引用。DSH 的 vercel-ai-gateway provider 在 cordis 配置里
 * 固定用 VERCEL_AI_GATEWAY_API_KEY；AI_GATEWAY_API_KEY 是官方文档里的通用名，
 * 作为第二个兜底来源。
 */
export const API_KEY_REFS = ['VERCEL_AI_GATEWAY_API_KEY', 'AI_GATEWAY_API_KEY']
/** 官方文档化的额度接口（AI Gateway REST API）。 */
export const CREDITS_URL = 'https://ai-gateway.vercel.sh/v1/credits'
/** 只有当前模型 provider 等于它时才在 UI 上显示用量条。 */
export const PROVIDER = 'vercel-ai-gateway'
/** 客户端读的是 Host 缓存；成功快照在 Host 至少留这么久。 */
export const CACHE_TTL_MS = 45_000
export const FETCH_TIMEOUT_MS = 8_000
