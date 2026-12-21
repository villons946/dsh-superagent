/**
 * gate：把 `policy.classify` 挂到 dsh 的执行管线上。
 *
 * 这是整个项目里唯一「碰内核」的地方，所以边界要窄：
 *
 * - 只监听 `tools/pre-execute`，不包装 `tools/execute`，不改结果；
 * - 只判命令型工具（默认 `bash` + `pwsh`；Windows 实际 shell 是 `pwsh`，配置 `tools` 可覆盖）；
 * - `deny` 直接拒绝并给出理由，`ask` 交给 dsh 的审批服务，`allow` 原样放行。
 *
 * 为什么用 `ask` 而不是自己在插件里弹窗：dsh 的审批是**服务**，它的时序、
 * 审计事件、超时语义都已经处理好了（`allowed-once` / `rejected` / `cancelled` /
 * `unavailable` 四种结局）。自己弹窗会绕过审计，而且拿不到那四种区分。
 */

import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

import { classify } from './policy/classify.js'
import type { PolicyOptions } from './policy/types.js'
import { log } from './log.js'

/**
 * 插件的配置 schema。
 *
 * 没有它，加载器不会把 profile 层（以及 `--patch`）的 config 合并进来——
 * 实测表现为：在 profile 的 `cordis.patch.yml` 里按 id 覆盖 `config`，
 * `--dump-config` 里仍然显示旧值。写了 schema 之后覆盖才生效。
 */
export const Config = z.object({
  /** 允许触碰的根；空数组 = 用会话创建时的工作目录。 */
  roots: z.array(z.string()).default([]),
  /** 平台判定；默认取当前进程的平台。 */
  platform: z
    .string()
    .default(process.platform === 'win32' ? 'win32' : 'posix'),
  /**
   * 参与判定的工具名。默认同时包含 `bash` 与 `pwsh`：
   * Windows 上 dsh 实际启用的 shell 工具是 `pwsh`（`tool-bash` 在 win32 被禁用），
   * 只写 `bash` 会让默认安装的 gate 在 Windows 上完全失效。
   */
  tools: z.array(z.string()).default(['bash', 'pwsh']),
  /** 巡检开关与阈值（原 P5 watchdog）。 */
  watchdogEnabled: z.boolean().default(true),
  watchdogLoopThreshold: z.number().default(5),
  watchdogStallMs: z.number().default(15 * 60 * 1000),
  watchdogTimeoutMs: z.number().default(90 * 60 * 1000),
  watchdogIntervalMs: z.number().default(30 * 1000),
})

/** gate 的可配置项，来自 `cordis.patch.yml` 的 `config`。 */
export interface GateConfig {
  /** 允许触碰的根目录；为空时退化为「会话工作目录」。 */
  roots?: readonly string[]
  /** 覆盖平台判定（测试用）。 */
  platform?: string
  /** 只判这些工具（默认 `bash` + `pwsh`）。 */
  tools?: readonly string[]
  /** watchdog 相关配置。 */
  watchdogEnabled?: boolean
  watchdogLoopThreshold?: number
  watchdogStallMs?: number
  watchdogTimeoutMs?: number
  watchdogIntervalMs?: number
}

/** Cordis 传给插件的上下文——只取我们用到的两个方法。 */
export interface GateContext {
  on(
    event: 'tools/pre-execute',
    listener: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>,
  ): void
  effect(setup: () => (() => void) | void): void
}

/** 从工具参数里取执行命令。参数是模型给的 JSON，可能是任何形状。 */
function commandOf(exec: ToolExecution): string | null {
  const args = exec.arguments
  if (typeof args !== 'object' || args === null) return null
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' && command.trim().length > 0 ? command : null
}

/** 本次执行的工作目录：工具参数的 workdir 优先，否则用会话创建时的 cwd。 */
function workdirOf(exec: ToolExecution): string | null {
  const args = exec.arguments
  if (typeof args === 'object' && args !== null) {
    const workdir = (args as { workdir?: unknown }).workdir
    if (typeof workdir === 'string' && workdir.length > 0) return workdir
  }
  const cwd = exec.agent?.session.header.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null
}

function optionsFor(exec: ToolExecution, config: GateConfig): PolicyOptions | null {
  const cwd = workdirOf(exec)
  if (cwd === null) return null
  const fallback = process.platform === 'win32' ? 'win32' : 'posix'
  const platform =
    config.platform === 'win32' || config.platform === 'posix' ? config.platform : fallback
  return {
    cwd,
    roots: config.roots && config.roots.length > 0 ? config.roots : [cwd],
    platform,
  }
}

/**
 * 把判定翻成 dsh 的决策。返回 `null` 表示「不表态，交给后面的监听器」。
 *
 * `allow` 不返回 `{kind:'allow'}` 而是走 `next()`：瀑布里可能还有别的策略
 * （沙箱、其他插件），直接返回 allow 会把它们全部短路。
 */
function toDecision(command: string, options: PolicyOptions): PreToolDecision | null {
  const verdict = classify(command, options)
  if (verdict.level === 'allow') return null

  if (verdict.level === 'deny') {
    return {
      kind: 'deny',
      reason: `superdsh policy: ${verdict.reason}`,
    }
  }

  const outside = verdict.reason.includes('outside the allowed roots')
  return {
    kind: 'ask',
    reason: `superdsh policy: ${verdict.reason}`,
    displayReason: {
      en: outside
        ? `Outside the current directory.\n\n${command}`
        : `${verdict.reason}\n\n${command}`,
      zh: outside ? `目标不在当前目录。\n\n${command}` : `需要确认：${verdict.reason}\n\n${command}`,
    },
  }
}

export function apply(ctx: GateContext, config: GateConfig = {}): void {
  // 与 Config schema 的默认值保持一致。只改一处会让「无配置」与「空配置」行为不同。
  const tools = new Set(config.tools ?? ['bash', 'pwsh'])

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!tools.has(exec.name)) return next()

    const command = commandOf(exec)
    // 没有 command 字段时不猜，直接放行——拦不住的就不假装拦住了。
    if (command === null) return next()

    /**
     * 故障注入：模拟「工具调用已落库、结果还没写」的崩溃。
     *
     * 这是恢复功能的测试基础设施。放在 pre-execute 有两个原因：
     * 1. 此时 `tool/call` 已经提交、`tool/result` 还没有——正好是要复现的形态；
     * 2. 工具还没真正执行，注入崩溃不会产生副作用。
     *
     * 只在显式设置环境变量时生效，正常使用不会触发。
     */
    if (process.env['SUPERDSH_CRASH_AT'] === 'pre-execute') {
      log('[superdsh] crash injected at pre-execute')
      process.exit(137)
    }

    const options = optionsFor(exec, config)
    if (options === null) return next()

    const decision = toDecision(command, options)
    return decision ?? next()
  })
}

export const name = 'superdsh-policy-gate'
export const inject = ['tools']
