import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

const reactStub = {
  createElement: () => null,
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useRef: (v) => ({ current: v }),
  useCallback: (fn) => fn,
  useEffect: () => {},
  useId: () => 'id',
  useSyncExternalStore: () => ({}),
}

function loadClient() {
  let definition
  const window = { __ModuleLoader__: { load(def) { definition = def } } }
  // 用 Function 包一层，模拟浏览器全局 window + require（不执行渲染）
  const runner = new Function('window', 'require', SRC)
  runner(window, (id) => {
    if (id === 'react') return reactStub
    throw new Error('unexpected require: ' + id)
  })
  return definition
}

test('客户端模块：id 与注册格式正确', () => {
  const def = loadClient()
  assert.equal(def.id, 'dsh-vercel-endpointlock')
  assert.equal(typeof def.factory, 'function')
  const exports = def.factory((id) => (id === 'react' ? reactStub : {}))
  assert.deepEqual(exports.inject, ['slots'])
  assert.equal(typeof exports.apply, 'function')
})

test('客户端 apply：把用量条注册进 conversation.input.right，并注入当前会话的模型目录', () => {
  const def = loadClient()
  const exports = def.factory((id) => (id === 'react' ? reactStub : {}))

  let injected = undefined
  let registered = undefined
  const directoryStore = { subscribe() {}, getSnapshot() { return {} } }
  const modelDirectories = { directoryFor(sessionId) { return { store: directoryStore, sessionId } } }
  const slots = {
    inject(name, fn) {
      injected = name
      return fn()
    },
    register(options, component) {
      registered = { options, component }
      return () => {}
    },
  }
  const scope = { slots, modelDirectories }
  const ctx = {
    inject(deps, fn) {
      assert.deepEqual(deps, ['slots', 'modelDirectories'])
      return fn(scope)
    },
  }

  exports.apply(ctx)
  assert.equal(injected, 'conversation.input.right')
  assert.equal(registered.options.name, 'conversation.input.right')
  assert.equal(registered.options.id, 'vercel-endpointlock')
  assert.equal(typeof registered.component, 'function')
  assert.equal(typeof registered.options.inject, 'function')
  const props = registered.options.inject('session-1')
  assert.equal(props.directory, directoryStore)
})

test('客户端源码约定：只读插件路由；不出现密钥字段或自动写入', () => {
  assert.match(SRC, /\/status/)
  assert.match(SRC, /\/refresh/)
  assert.match(SRC, /vercel-ai-gateway/)
  assert.equal(/VERCEL_AI_GATEWAY_API_KEY|Authorization|Bearer/.test(SRC), false)
  assert.equal(/localStorage|sessionStorage/.test(SRC), false)
})

test('客户端 hooks 顺序：条件 return 之前已调用完所有 hooks（含 useId）', () => {
  // 只对 VercelUsageIndicator 做静态守卫：它的条件 return 必须在最后一个 hook 之后
  const start = SRC.indexOf('function VercelUsageIndicator(props)')
  const end = SRC.indexOf('function apply(ctx)', start)
  assert.ok(start > 0 && end > start)
  const body = SRC.slice(start, end)
  const guard = body.indexOf('if (!enabled) return null;')
  assert.ok(guard > 0)
  const hooks = [...body.matchAll(/react\.use(?:State|Ref|Callback|Effect|SyncExternalStore|Id)\(/g)].map((m) => m.index)
  assert.ok(hooks.length >= 4)
  assert.ok(Math.max(...hooks) < guard, '所有 hook 调用必须在条件 return 之前')
  assert.equal(/react\.use/.test(body.slice(guard)), false, '条件 return 之后不能再调用 hook')
})
