/**
 * superdsh bundle 的入口。
 *
 * profile 的 patch 只需要指向包根，这里决定「装进运行时的是什么」。
 * 一行装五件东西：policy gate（拦截）、superdsh_sessions（只读候选）、
 * route gate（pre-step 路由判定与反问）、redaction（日志/遥测脱敏）、watchdog（巡检）。
 * 后四者失效都不影响 gate。
 */

import { apply as applyGate } from './gate.js'
import type { GateConfig, GateContext } from './gate.js'
import { applyForkTool, type ForkToolContext } from './fork/tool.js'
import { log } from './log.js'
import { installRedaction, type RedactionContext } from './redaction/install.js'
import { applyReferenceTool, type ReferenceToolContext } from './reference/tool.js'
import { applyRouteGate, type RouteGateContext } from './scope/route-gate.js'
import { applySessionsTool, type RouteToolContext } from './scope/sessions-tool.js'
import { installWatchdog, type WatchdogContext } from './watchdog/install.js'

export { inject, name } from './gate.js'
export type { GateConfig } from './gate.js'
export { scrub, scrubFields } from './redaction/redact.js'

export function apply(ctx: GateContext, config: GateConfig = {}): void {
  // 一行启动日志：出问题时先确认「插件真的被装载了」，再谈规则对不对。
  log('[superdsh] policy gate active')
  applyGate(ctx, config)

  applySessionsTool(ctx as unknown as RouteToolContext)
  applyForkTool(ctx as unknown as ForkToolContext)
  applyReferenceTool(ctx as unknown as ReferenceToolContext)
  applyRouteGate(ctx as unknown as RouteGateContext)
  installRedaction(ctx as unknown as RedactionContext)
  installWatchdog(ctx as unknown as WatchdogContext, {
    enabled: config.watchdogEnabled !== false,
    loopThreshold: config.watchdogLoopThreshold,
    stallMs: config.watchdogStallMs,
    timeoutMs: config.watchdogTimeoutMs,
    intervalMs: config.watchdogIntervalMs,
  })

  // 卸载时留痕，便于确认热更新没有留下悬挂监听器。
  ctx.effect(() => {
    return () => log('[superdsh] policy gate disposed')
  })
}
