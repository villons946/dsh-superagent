/**
 * 巡检（watchdog）：卡住、绕圈、超时三种情况介入。
 *
 * 移植自 `SuperAgent0/superagent/agents/watchdog.py`，但 `observe` 只记录事件、
 * 不做判断（判断全在 `check`，由定时器或事件后的 sweep 驱动），并且只用两种动作：
 * - `nudge`：通过 `agent.inject()` 在下一次请求的轮次边界插话；
 * - `stop`：通过 `agent.cancel({kind:'hook'})` 停掉当前回合。
 *
 * 两条实测教训原样保留：
 * 1. **绕圈判断必须排在「有 job 在跑」之前**——快命令几乎总在跑，先早退会让循环检测永远轮不到；
 * 2. **催促不能直接写进历史**，要排队在轮次边界注入。
 */

export type WatchdogRule = 'loop' | 'stall' | 'timeout'

export interface WatchdogAction {
  readonly kind: 'nudge' | 'stop'
  readonly sessionId: string
  readonly rule: WatchdogRule
  /** nudge 时注入的文本。 */
  readonly text?: string
  /** 人看的说明；stop 时写进 abort cause 的 reason。 */
  readonly reason: string
}

export interface WatchdogConfig {
  readonly loopThreshold?: number
  readonly stallMs?: number
  readonly timeoutMs?: number
}

export const DEFAULT_LOOP_THRESHOLD = 5
export const DEFAULT_STALL_MS = 15 * 60 * 1000
export const DEFAULT_TIMEOUT_MS = 90 * 60 * 1000

export const NUDGE_LOOP =
  '（系统巡检）你连续多次执行了完全相同的调用，这样不会得到不同的结果。换一种做法；如果确实做不下去，说明卡在哪里、需要什么。'
export const NUDGE_STALL =
  '（系统巡检）你已经很久没有进展了。先用一条只读命令确认当前实际状态，说明你在做什么；如果做不下去，说清楚卡在哪里。'

interface TurnState {
  turnStartedAt: number
  lastActivityAt: number
  calls: string[]
  nudged: Set<WatchdogRule>
  nudgedAt: number
  pendingApprovals: number
}

export interface ObservedEvent {
  readonly type?: unknown
  readonly data?: unknown
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** 工具调用的比较签名：名字 + 参数的稳定文本。 */
function callSignature(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as { name?: unknown; arguments?: unknown }
  const name = typeof record.name === 'string' ? record.name : ''
  if (name.length === 0) return null
  const args = record.arguments
  let text: string
  if (typeof args === 'string') text = args
  else {
    try {
      text = JSON.stringify(args ?? null)
    } catch {
      text = String(args)
    }
  }
  return `${name}:${text}`
}

export class Watchdog {
  private readonly loopThreshold: number
  private readonly stallMs: number
  private readonly timeoutMs: number
  private readonly states = new Map<string, TurnState>()

  constructor(config: WatchdogConfig = {}) {
    this.loopThreshold = positiveNumber(config.loopThreshold, DEFAULT_LOOP_THRESHOLD)
    this.stallMs = positiveNumber(config.stallMs, DEFAULT_STALL_MS)
    this.timeoutMs = positiveNumber(config.timeoutMs, DEFAULT_TIMEOUT_MS)
  }

  get activeTurns(): number {
    return this.states.size
  }

  /** 只记录，不做判断、不产生动作（可在 `session/event` 监听器里安全调用）。 */
  observe(sessionId: string, event: ObservedEvent, now: number): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const type = event?.type
    if (typeof type !== 'string') return

    if (type === 'turn/start') {
      this.states.set(sessionId, {
        turnStartedAt: now,
        lastActivityAt: now,
        calls: [],
        nudged: new Set(),
        nudgedAt: 0,
        pendingApprovals: 0,
      })
      return
    }
    if (type === 'turn/end') {
      this.states.delete(sessionId)
      return
    }

    const state = this.states.get(sessionId)
    if (state === undefined) return
    state.lastActivityAt = now

    if (type === 'tool/call') {
      const signature = callSignature(event.data)
      if (signature !== null) {
        state.calls.push(signature)
        const cap = Math.max(this.loopThreshold * 2, 10)
        if (state.calls.length > cap) state.calls.splice(0, state.calls.length - cap)
      }
    } else if (type === 'approval/asked') {
      state.pendingApprovals += 1
    } else if (type === 'approval/decided') {
      state.pendingApprovals = Math.max(0, state.pendingApprovals - 1)
    }
  }

  /** 会话已销毁/不需要再巡检时清掉状态。 */
  forget(sessionId: string): void {
    this.states.delete(sessionId)
  }

  /**
   * 巡检一次，返回要执行的动作。
   * `hasRunningJob` 用于停滞规则：有后台命令在跑就不算停滞（但绕圈判断在它之前）。
   */
  check(now: number, hasRunningJob: (sessionId: string) => boolean = () => false): WatchdogAction[] {
    const actions: WatchdogAction[] = []

    for (const [sessionId, state] of [...this.states.entries()]) {
      // 1. 超时：墙钟超过上限，直接停。
      if (this.timeoutMs > 0 && now - state.turnStartedAt > this.timeoutMs) {
        actions.push({
          kind: 'stop',
          sessionId,
          rule: 'timeout',
          reason: `watchdog: turn exceeded ${Math.round(this.timeoutMs / 60000)}min`,
        })
        this.states.delete(sessionId)
        continue
      }

      // 2. 绕圈：必须排在「有 job 在跑」之前。
      if (this.loopThreshold > 0 && state.calls.length >= this.loopThreshold) {
        const recent = state.calls.slice(-this.loopThreshold)
        const repeated = recent.every((signature) => signature === recent[0])
        if (repeated) {
          if (state.nudged.has('loop')) {
            actions.push({
              kind: 'stop',
              sessionId,
              rule: 'loop',
              reason: 'watchdog: repeated identical tool calls after nudge',
            })
            this.states.delete(sessionId)
            continue
          }
          state.nudged.add('loop')
          state.nudgedAt = now
          actions.push({
            kind: 'nudge',
            sessionId,
            rule: 'loop',
            text: NUDGE_LOOP,
            reason: 'watchdog: repeated identical tool calls',
          })
          continue
        }
      }

      // 3. 有命令正在跑，就不算停滞——它可能只是慢。
      if (hasRunningJob(sessionId)) continue
      // 人正在审批时同样不算停滞。
      if (state.pendingApprovals > 0) continue

      // 4. 停滞：超过阈值无事件且无 job 在跑。
      if (this.stallMs > 0 && now - state.lastActivityAt > this.stallMs) {
        if (state.nudged.has('stall')) {
          // 催促本身可能刷新活动时钟；按催促时刻给一个窗口，窗口过了还没动静才停。
          if (now - state.nudgedAt < this.stallMs) continue
          actions.push({
            kind: 'stop',
            sessionId,
            rule: 'stall',
            reason: 'watchdog: no progress after nudge',
          })
          this.states.delete(sessionId)
          continue
        }
        state.nudged.add('stall')
        state.nudgedAt = now
        actions.push({
          kind: 'nudge',
          sessionId,
          rule: 'stall',
          text: NUDGE_STALL,
          reason: 'watchdog: no progress',
        })
      }
    }

    return actions
  }
}
