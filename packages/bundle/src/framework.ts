/**
 * 动态解析 dsh 自己加载的那份会话框架包。
 *
 * 自包含 bundle 不能静态 import 框架包（profile 里没有；装第二份又会打乱 Cordis 服务身份）。
 * 从 `process.argv[1]`（dsh 入口）解析，命中的是同一路径，ESM 缓存返回同一个模块实例。
 *
 * DSH 0.2.2：`@deepseek-ai/dsh-session` 同时导出 `buildForkSeed` 和 `appendPluginRecord`。
 * DSH 0.3.0：前者仍在 `dsh-session`，后者迁到 `@deepseek-ai/dsh-session-store`。
 * 因此分开解析、按能力合并：`buildForkSeed` 优先 `dsh-session`，`appendPluginRecord`
 * 优先 `dsh-session-store`，缺失时回退到旧包（兼容 0.2.2）。
 * 解析不到（例如非 CLI 宿主）时返回 null，由调用方降级。
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export interface SessionModuleLike {
  appendPluginRecord?: (session: unknown, type: string, data: unknown) => unknown
  buildForkSeed?: (events: readonly unknown[], boundary: number) => readonly unknown[]
}

type ModuleRecord = Record<string, unknown>

const SESSION_PACKAGE = '@deepseek-ai/dsh-session'
const STORE_PACKAGE = '@deepseek-ai/dsh-session-store'

let resolved: SessionModuleLike | null | undefined

function tryResolve(require: NodeRequire, specifier: string): string | null {
  try {
    return require.resolve(specifier)
  } catch {
    return null
  }
}

/**
 * 构造解析函数。主解析从 dsh 入口出发；若入口处解析不到（例如依赖嵌套在
 * `dsh-base` 下），再以 `dsh-base`/`dsh` 为基准重试。返回的每个 specifier
 * 都从同一份安装里解析，避免拿到第二份框架包。
 */
function createResolver(entry: string): (specifier: string) => string | null {
  const resolvers: Array<(specifier: string) => string | null> = []
  const addResolver = (base: string): NodeRequire | null => {
    try {
      const require = createRequire(base)
      resolvers.push((specifier) => tryResolve(require, specifier))
      return require
    } catch {
      return null
    }
  }

  const entryRequire = addResolver(entry)
  if (entryRequire !== null) {
    for (const pkg of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh']) {
      const baseEntry = tryResolve(entryRequire, pkg) ?? tryResolve(entryRequire, `${pkg}/package.json`)
      if (baseEntry !== null) addResolver(baseEntry)
    }
  }

  return (specifier) => {
    for (const resolve of resolvers) {
      const path = resolve(specifier)
      if (path !== null) return path
    }
    return null
  }
}

async function importModule(resolve: (specifier: string) => string | null, specifier: string): Promise<ModuleRecord | null> {
  const path = resolve(specifier)
  if (path === null) return null
  try {
    return (await import(pathToFileURL(path).href)) as ModuleRecord
  } catch {
    return null
  }
}

function functionOf(module: ModuleRecord | null, name: string): ((...args: never[]) => unknown) | null {
  if (module === null) return null
  const value = module[name]
  return typeof value === 'function' ? (value as (...args: never[]) => unknown) : null
}

export async function loadSessionModule(entry: string | undefined = process.argv[1]): Promise<SessionModuleLike | null> {
  if (resolved !== undefined) return resolved
  resolved = null

  if (typeof entry !== 'string' || entry.length === 0) return resolved
  const resolve = createResolver(entry)
  const [sessionModule, storeModule] = await Promise.all([
    importModule(resolve, SESSION_PACKAGE),
    importModule(resolve, STORE_PACKAGE),
  ])

  const buildForkSeed = functionOf(sessionModule, 'buildForkSeed') ?? functionOf(storeModule, 'buildForkSeed')
  const appendPluginRecord =
    functionOf(storeModule, 'appendPluginRecord') ?? functionOf(sessionModule, 'appendPluginRecord')
  if (buildForkSeed === null && appendPluginRecord === null) return resolved

  resolved = {
    ...(buildForkSeed === null
      ? {}
      : {
          buildForkSeed: (events: readonly unknown[], boundary: number) =>
            (buildForkSeed as (events: readonly unknown[], boundary: number) => readonly unknown[])(events, boundary),
        }),
    ...(appendPluginRecord === null
      ? {}
      : {
          appendPluginRecord: (session: unknown, type: string, data: unknown) =>
            (appendPluginRecord as (session: unknown, type: string, data: unknown) => unknown)(session, type, data),
        }),
  }
  return resolved
}

/** 重置缓存（测试用）。 */
export function resetSessionModuleCache(): void {
  resolved = undefined
}

/** 默认模型兜底（与 headless runner 同源）；取不到就返回 null。 */
export function defaultAgentOptions(ctx: { get?: (name: string) => unknown }): Record<string, unknown> | null {
  let value: unknown
  try {
    value = ctx.get?.('agentDefaultModel')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return null
  const currentSelection = (value as { currentSelection?: unknown }).currentSelection
  if (typeof currentSelection !== 'function') return null
  try {
    const selection = (currentSelection as () => unknown).call(value)
    if (typeof selection === 'object' && selection !== null) {
      return { ...(selection as Record<string, unknown>) }
    }
  } catch {
    // 默认模型不可用时交给调用方处理
  }
  return null
}
