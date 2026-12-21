/**
 * 巡检的运行时接线：观察 `session/event`、定时/事件后 sweep、执行 nudge/stop。
 *
 * - 观察只读事件、不同步做动作：`session/event` 是 append 发布期间的回调，
 *   在这里同步 `inject/cancel` 会撞 append 重入；动作放到 setTimeout(0) 后的 sweep。
 * - nudge 用 `agent.inject()`（下一次请求的轮次边界注入，不直接写历史）；
 * - stop 用 `agent.cancel({ kind: 'hook', reason })`（中止当前回合，保留收件箱）。
 */

import { randomUUID } from 'node:crypto'

import { log } from '../log.js'
import {
  DEFAULT_LOOP_THRESHOLD,
  DEFAULT_STALL_MS,
  DEFAULT_TIMEOUT_MS,
  Watchdog,
  type ObservedEvent,
  type WatchdogAction,
} from './watchdog.js'

export const DEFAULT_WATCHDOG_INTERVAL_MS = 30 * 1000

export interface WatchdogSessionLike {
  readonly id: string
}

export interface WatchdogContext {
  on(event: 'session/event', listener: (session: WatchdogSessionLike, event: ObservedEvent) => void): unknown
  on(event: 'session/disposed', listener: (session: WatchdogSessionLike) => void): unknown
  get?: (name: string) => unknown
  effect?: (setup: () => (() => void) | void) => unknown
}

export interface WatchdogOptions {
  readonly enabled?: boolean
  readonly loopThreshold?: number | undefined
  readonly stallMs?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly intervalMs?: number | undefined
}

export interface WatchdogHandle {
  dispose(): void
}

interface AgentLike {
  readonly id?: string
  inject?: (message: unknown) => void
  cancel?: (cause: { readonly kind: 'hook'; readonly reason: string }, options?: { readonly keepInbox?: boolean }) => void
}

interface AgentsServiceLike {
  get?: (id: string) => unknown
}

interface JobsServiceLike {
  list?: (caller?: string) => readonly unknown[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function serviceOf(ctx: WatchdogContext, name: string): unknown {
  let value: unknown
  try {
    value = ctx.get?.(name)
  } catch {
    value = undefined
  }
  if (value === undefined && name === 'agents') {
    try {
      value = (ctx as { agents?: unknown }).agents
    } catch {
      value = undefined
    }
  }
  return value
}

function agentOf(ctx: WatchdogContext, sessionId: string): AgentLike | null {
  const service = serviceOf(ctx, 'agents')
  if (typeof service !== 'object' || service === null) return null
  const get = (service as AgentsServiceLike).get
  if (typeof get !== 'function') return null
  let agent: unknown
  try {
    agent = get.call(service, sessionId)
  } catch {
    agent = undefined
  }
  if (typeof agent !== 'object' || agent === null) return null
  return agent as AgentLike
}

function jobsOf(ctx: WatchdogContext): JobsServiceLike | null {
  const service = serviceOf(ctx, 'jobs')
  if (typeof service !== 'object' || service === null) return null
  if (typeof (service as JobsServiceLike).list !== 'function') return null
  return service as JobsServiceLike
}

function hasRunningJob(jobs: JobsServiceLike | null, sessionId: string): boolean {
  if (jobs === null) return false
  try {
    const views = jobs.list?.(sessionId)
    if (!Array.isArray(views)) return false
    return views.some((view) => {
      if (typeof view !== 'object' || view === null) return false
      const status = (view as { status?: unknown }).status
      return status === 'running' || status === 'stopping'
    })
  } catch {
    return false
  }
}

interface OutgoingNudge {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: { readonly kind: 'superdsh-watchdog'; readonly rule: string }
}

function nudgeMessage(action: WatchdogAction): OutgoingNudge {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: action.text ?? '' }],
    source: { kind: 'superdsh-watchdog', rule: action.rule },
  }
}

function executeAction(ctx: WatchdogContext, action: WatchdogAction): void {
  const agent = agentOf(ctx, action.sessionId)
  if (agent === null) {
    log(`[superdsh] watchdog: ${action.kind} skipped · ${action.rule} · agent unavailable`)
    return
  }

  if (action.kind === 'nudge') {
    if (typeof agent.inject !== 'function') {
      log(`[superdsh] watchdog: nudge skipped · ${action.rule} · agent cannot inject`)
      return
    }
    try {
      agent.inject(nudgeMessage(action))
      log(`[superdsh] watchdog: nudge ${action.sessionId} · ${action.rule} · ${action.reason}`)
    } catch (error) {
      log(`[superdsh] watchdog: nudge failed (${errorMessage(error)})`)
    }
    return
  }

  if (typeof agent.cancel !== 'function') {
    log(`[superdsh] watchdog: stop skipped · ${action.rule} · agent cannot cancel`)
    return
  }
  try {
    // keepInbox：只中止当前回合，不动用户排队中的后续输入。
    agent.cancel({ kind: 'hook', reason: action.reason }, { keepInbox: true })
    log(`[superdsh] watchdog: stop ${action.sessionId} · ${action.rule} · ${action.reason}`)
  } catch (error) {
    log(`[superdsh] watchdog: stop failed (${errorMessage(error)})`)
  }
}

export function installWatchdog(ctx: WatchdogContext, options: WatchdogOptions = {}): WatchdogHandle {
  if (options.enabled === false) {
    log('[superdsh] watchdog disabled')
    return { dispose() {} }
  }

  const loopThreshold = positiveNumber(options.loopThreshold, DEFAULT_LOOP_THRESHOLD)
  const stallMs = positiveNumber(options.stallMs, DEFAULT_STALL_MS)
  const timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const intervalMs = positiveNumber(options.intervalMs, DEFAULT_WATCHDOG_INTERVAL_MS)
  const watchdog = new Watchdog({ loopThreshold, stallMs, timeoutMs })
  const jobs = jobsOf(ctx)

  let disposed = false
  let scheduled: ReturnType<typeof setTimeout> | null = null

  const sweep = (): void => {
    if (disposed) return
    try {
      const actions = watchdog.check(Date.now(), (sessionId) => hasRunningJob(jobs, sessionId))
      for (const action of actions) executeAction(ctx, action)
    } catch (error) {
      log(`[superdsh] watchdog: sweep failed (${errorMessage(error)})`)
    }
  }

  const scheduleSweep = (): void => {
    if (disposed || scheduled !== null) return
    scheduled = setTimeout(() => {
      scheduled = null
      sweep()
    }, 0)
    // 不让巡检定时器拖住 headless 进程退出
    const maybeTimer = scheduled as unknown as { unref?: () => void }
    if (typeof maybeTimer.unref === 'function') maybeTimer.unref()
  }

  ctx.on('session/event', (session, event) => {
    if (disposed) return
    const id = typeof session?.id === 'string' ? session.id : ''
    if (id.length === 0) return
    try {
      watchdog.observe(id, event, Date.now())
    } catch {
      return
    }
    // 事件后异步 sweep：不在 append 回调里同步动作。
    if (event?.type === 'turn/start' || event?.type === 'tool/call') scheduleSweep()
  })

  ctx.on('session/disposed', (session) => {
    const id = typeof session?.id === 'string' ? session.id : ''
    if (id.length > 0) watchdog.forget(id)
  })

  const timer = setInterval(sweep, intervalMs)
  const maybeInterval = timer as unknown as { unref?: () => void }
  if (typeof maybeInterval.unref === 'function') maybeInterval.unref()

  log(
    `[superdsh] watchdog active · interval=${intervalMs}ms · loop=${loopThreshold} · stall=${stallMs}ms · timeout=${timeoutMs}ms`,
  )

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    if (scheduled !== null) {
      clearTimeout(scheduled)
      scheduled = null
    }
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  return { dispose }
}
