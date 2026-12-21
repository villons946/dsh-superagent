/**
 * watchdogs 测试：纯逻辑（超时 / 绕圈 / 停滞，规则优先级）+ 运行时接线
 * （事件驱动 sweep、inject 催促、cancel hook 停止、jobs 抑制停滞）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  NUDGE_LOOP,
  NUDGE_STALL,
  Watchdog,
  type ObservedEvent,
} from '../src/watchdog/watchdog.ts'
import {
  installWatchdog,
  type WatchdogContext,
} from '../src/watchdog/install.ts'

function toolCall(name: string, args: unknown = { command: 'ls' }): ObservedEvent {
  return {
    type: 'tool/call',
    data: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  }
}

describe('Watchdog 纯逻辑', () => {
  it('健康回合不产生任何动作', () => {
    const w = new Watchdog({ loopThreshold: 5, stallMs: 600, timeoutMs: 3600 })
    w.observe('s1', { type: 'turn/start' }, 0)
    w.observe('s1', toolCall('bash', { command: 'ls' }), 10)
    w.observe('s1', toolCall('bash', { command: 'pwd' }), 20)
    expect(w.check(30)).toEqual([])
    expect(w.activeTurns).toBe(1)
  })

  it('超时：墙钟超过上限直接 stop', () => {
    const w = new Watchdog({ loopThreshold: 99, stallMs: 100000, timeoutMs: 1000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    const actions = w.check(1001)
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: 'stop', rule: 'timeout', sessionId: 's1' })
    expect(actions[0]?.reason).toContain('exceeded')
    expect(w.activeTurns).toBe(0)
    expect(w.check(2000)).toEqual([])
  })

  it('绕圈：先 nudge，再犯则 stop', () => {
    const w = new Watchdog({ loopThreshold: 3, stallMs: 100000, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    for (let i = 0; i < 3; i += 1) w.observe('s1', toolCall('bash', { command: 'ls' }), 10 + i)

    const first = w.check(100)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ kind: 'nudge', rule: 'loop', sessionId: 's1', text: NUDGE_LOOP })

    const second = w.check(200)
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ kind: 'stop', rule: 'loop', sessionId: 's1' })
    expect(second[0]?.reason).toContain('after nudge')
  })

  it('不同的调用不算绕圈', () => {
    const w = new Watchdog({ loopThreshold: 3, stallMs: 100000, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    for (const [i, command] of ['ls', 'pwd', 'whoami'].entries()) {
      w.observe('s1', toolCall('bash', { command }), 10 + i)
    }
    expect(w.check(100)).toEqual([])
  })

  it('中途换了做法（旧调用 + 新调用）不再算绕圈', () => {
    const w = new Watchdog({ loopThreshold: 3, stallMs: 100000, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    for (let i = 0; i < 3; i += 1) w.observe('s1', toolCall('bash', { command: 'ls' }), 10 + i)
    w.observe('s1', toolCall('bash', { command: 'pwd' }), 20)
    expect(w.check(100)).toEqual([])
  })

  it('绕圈判断排在「有 job 在跑」之前', () => {
    const w = new Watchdog({ loopThreshold: 2, stallMs: 100000, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    w.observe('s1', toolCall('bash', { command: 'echo tick' }), 10)
    w.observe('s1', toolCall('bash', { command: 'echo tick' }), 20)
    const actions = w.check(100, () => true)
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: 'nudge', rule: 'loop' })
  })

  it('有 job 在跑时抑制停滞规则', () => {
    const w = new Watchdog({ loopThreshold: 99, stallMs: 100, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    expect(w.check(1000, () => true)).toEqual([])
    const actions = w.check(1000, () => false)
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: 'nudge', rule: 'stall', text: NUDGE_STALL })
  })

  it('等待审批时不算停滞', () => {
    const w = new Watchdog({ loopThreshold: 99, stallMs: 100, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    w.observe('s1', { type: 'approval/asked' }, 10)
    expect(w.check(1000)).toEqual([])
    // 人答复后活动时钟刷新；再等过一个停滞阈值才催促
    w.observe('s1', { type: 'approval/decided' }, 1001)
    expect(w.check(1050)).toEqual([])
    expect(w.check(1102)).toHaveLength(1)
  })

  it('停滞：nudge 后给一个窗口，窗口过了才 stop', () => {
    const w = new Watchdog({ loopThreshold: 99, stallMs: 100, timeoutMs: 100000 })
    w.observe('s1', { type: 'turn/start' }, 0)
    expect(w.check(100)).toEqual([])
    const nudge = w.check(150)
    expect(nudge).toHaveLength(1)
    expect(nudge[0]).toMatchObject({ kind: 'nudge', rule: 'stall', sessionId: 's1' })
    expect(w.check(200)).toEqual([])
    const stop = w.check(260)
    expect(stop).toHaveLength(1)
    expect(stop[0]).toMatchObject({ kind: 'stop', rule: 'stall', sessionId: 's1' })
    expect(w.activeTurns).toBe(0)
  })

  it('turn/end 清掉状态；回合外的事件被忽略', () => {
    const w = new Watchdog({ loopThreshold: 1, stallMs: 1, timeoutMs: 1 })
    w.observe('s1', toolCall('bash'), 0)
    expect(w.check(1000)).toEqual([])
    w.observe('s1', { type: 'turn/start' }, 0)
    w.observe('s1', { type: 'turn/end' }, 10)
    expect(w.activeTurns).toBe(0)
    expect(w.check(1000)).toEqual([])
  })
})

interface FakeAgent {
  readonly id: string
  readonly injections: unknown[]
  readonly cancels: Array<{ cause: unknown; options: unknown }>
  inject(message: unknown): void
  cancel(cause: unknown, options?: unknown): void
}

function fakeAgent(id: string): FakeAgent {
  const injections: unknown[] = []
  const cancels: Array<{ cause: unknown; options: unknown }> = []
  return {
    id,
    injections,
    cancels,
    inject(message) {
      injections.push(message)
    },
    cancel(cause, options) {
      cancels.push({ cause, options })
    },
  }
}

function fakeWatchdogContext(services: Record<string, unknown>) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const disposers: Array<() => void> = []
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    get(name: string) {
      return services[name]
    },
    effect(setup: () => (() => void) | void) {
      const dispose = setup()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  } as unknown as WatchdogContext

  return {
    ctx,
    listeners,
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    disposeAll() {
      for (const dispose of disposers) dispose()
    },
  }
}

describe('installWatchdog 运行时接线', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('绕圈：事件后异步 sweep，先 inject 催促；再犯则 cancel(hook) 停止', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    const agent = fakeAgent('s1')
    const harness = fakeWatchdogContext({ agents: { get: (id: string) => (id === 's1' ? agent : undefined) } })
    const handle = installWatchdog(harness.ctx, {
      loopThreshold: 2,
      stallMs: 100000,
      timeoutMs: 100000,
      intervalMs: 60000,
    })
    expect(logs.some((line) => line.includes('[superdsh] watchdog active'))).toBe(true)

    const session = { id: 's1' }
    harness.emit('session/event', session, { type: 'turn/start' })
    harness.emit('session/event', session, toolCall('bash', { command: 'echo tick' }))
    harness.emit('session/event', session, toolCall('bash', { command: 'echo tick' }))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(agent.injections).toHaveLength(1)
    const injected = agent.injections[0] as {
      role: string
      source: { kind: string }
      content: Array<{ type: string; text: string }>
    }
    expect(injected.role).toBe('user')
    expect(injected.source.kind).toBe('superdsh-watchdog')
    expect(injected.content[0]?.text).toBe(NUDGE_LOOP)
    expect(logs.some((line) => line.includes('watchdog: nudge s1 · loop'))).toBe(true)

    harness.emit('session/event', session, toolCall('bash', { command: 'echo tick' }))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(agent.cancels).toHaveLength(1)
    expect(agent.cancels[0]?.cause).toMatchObject({ kind: 'hook', reason: expect.stringContaining('watchdog') })
    expect(agent.cancels[0]?.options).toEqual({ keepInbox: true })
    expect(logs.some((line) => line.includes('watchdog: stop s1 · loop'))).toBe(true)

    handle.dispose()
  })

  it('定时器驱动停滞：有运行中的 job 不催促，job 结束后才催促', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    const agent = fakeAgent('s1')
    let jobStatus = 'running'
    const harness = fakeWatchdogContext({
      agents: { get: (id: string) => (id === 's1' ? agent : undefined) },
      jobs: { list: () => [{ status: jobStatus }] },
    })
    const handle = installWatchdog(harness.ctx, {
      loopThreshold: 99,
      stallMs: 100,
      timeoutMs: 100000,
      intervalMs: 50,
    })

    harness.emit('session/event', { id: 's1' }, { type: 'turn/start' })
    await vi.advanceTimersByTimeAsync(300)
    expect(agent.injections).toHaveLength(0)

    jobStatus = 'completed'
    await vi.advanceTimersByTimeAsync(100)
    expect(agent.injections).toHaveLength(1)
    expect(logs.some((line) => line.includes('watchdog: nudge s1 · stall'))).toBe(true)

    handle.dispose()
  })

  it('session/disposed 清理状态；disabled 时不注册监听', () => {
    const harness = fakeWatchdogContext({})
    const handle = installWatchdog(harness.ctx, {
      enabled: false,
    })
    expect(harness.listeners.size).toBe(0)
    handle.dispose()

    const harness2 = fakeWatchdogContext({})
    const handle2 = installWatchdog(harness2.ctx, {
      loopThreshold: 1,
      stallMs: 1,
      timeoutMs: 1,
      intervalMs: 60000,
    })
    expect(harness2.listeners.get('session/event')).toHaveLength(1)
    expect(harness2.listeners.get('session/disposed')).toHaveLength(1)
    handle2.dispose()
  })
})
