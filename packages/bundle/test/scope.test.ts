/**
 * scope / 路由的纯逻辑测试。
 *
 * 这些用例钉的是「判断依据」，不是「感觉对不对」：
 * 路径命中要比关键词重、打平要反问、没有证据要新开而不是硬选一个。
 */

import { describe, expect, it } from 'vitest'

import { pathsIn, projectCard, type MinimalEvent, type WorkCard } from '../src/scope/card.ts'
import { namespaceOf, sameNamespace } from '../src/scope/namespace.ts'
import { decide, explain, rank } from '../src/scope/route.ts'

const ROOT = 'C:/work/proj'
const NS = namespaceOf(ROOT)
const NOW = 1_000_000_000_000

function card(overrides: Partial<WorkCard> = {}): WorkCard {
  return {
    sessionId: 'session-a',
    namespace: NS,
    firstAsk: '改 auth 中间件',
    lastAsk: '再跑一次测试',
    hotPaths: [{ dir: 'src/auth', hits: 8 }],
    lastActiveAt: NOW - 10 * 60_000,
    state: 'idle',
    ...overrides,
  }
}

describe('命名空间', () => {
  it('同一个目录的不同写法归一到同一 key', () => {
    const a = namespaceOf('C:/work/proj')
    const b = namespaceOf('C:\\work\\proj\\')
    const c = namespaceOf('c:/work/proj/./')
    expect(a.key).toBe(b.key)
    expect(a.key).toBe(c.key)
    expect(sameNamespace(a, b)).toBe(true)
  })

  it('不同目录是不同命名空间', () => {
    expect(sameNamespace(namespaceOf(ROOT), namespaceOf('C:/work/other'))).toBe(false)
  })

  it('key 是稳定短串', () => {
    const { key } = namespaceOf(ROOT)
    expect(key).toHaveLength(8)
    expect(namespaceOf(ROOT).key).toBe(key)
  })
})

describe('路径抽取', () => {
  it('从命令里抽出相对路径', () => {
    expect(pathsIn('cat src/auth/index.ts')).toContain('src/auth/index.ts')
  })

  it('抽出绝对路径', () => {
    expect(pathsIn('type C:\\Windows\\win.ini').length).toBeGreaterThan(0)
  })

  it('普通词不当路径', () => {
    expect(pathsIn('npm install')).toEqual([])
  })
})

describe('工作卡投影', () => {
  const events: MinimalEvent[] = [
    { type: 'turn/start', time: NOW - 5000 },
    { type: 'user/message', time: NOW - 4000, data: { message: { content: [{ type: 'text', text: '把 auth 中间件改一下' }] } } },
    { type: 'tool/call', time: NOW - 3000, data: { name: 'bash', arguments: '{"command":"cat src/auth/a.ts"}' } },
    { type: 'tool/call', time: NOW - 2900, data: { name: 'bash', arguments: '{"command":"cat src/auth/b.ts"}' } },
    { type: 'tool/call', time: NOW - 2800, data: { name: 'bash', arguments: '{"command":"cat src/config/x.ts"}' } },
    { type: 'user/message', time: NOW - 2000, data: { message: { content: [{ type: 'text', text: '跑一下测试' }] } } },
    { type: 'turn/end', time: NOW - 1000, data: { reason: { kind: 'completed' } } },
  ]

  it('首末请求都取到，且被截断', () => {
    const projected = projectCard(events, { sessionId: 'session-x', namespace: NS })
    expect(projected.firstAsk).toContain('auth 中间件')
    expect(projected.lastAsk).toContain('跑一下测试')
  })

  it('热点目录按命中次数排序', () => {
    const projected = projectCard(events, { sessionId: 'session-x', namespace: NS })
    expect(projected.hotPaths[0]).toEqual({ dir: 'src/auth', hits: 2 })
    expect(projected.hotPaths[1]).toEqual({ dir: 'src/config', hits: 1 })
  })

  it('正常结束是 idle，中断是 interrupted', () => {
    expect(projectCard(events, { sessionId: 's', namespace: NS }).state).toBe('idle')
    const broken = [...events.slice(0, -1), { type: 'turn/end', time: NOW, data: { reason: { kind: 'interrupted' } } }]
    expect(projectCard(broken, { sessionId: 's', namespace: NS }).state).toBe('interrupted')
  })

  it('在等状态只认结构化事件，不从文本猜', () => {
    const waiting = [
      ...events,
      { type: 'superdsh/waiting', time: NOW, data: { what: '等你确认要不要删 build' } },
    ]
    expect(projectCard(waiting, { sessionId: 's', namespace: NS }).waitingFor).toContain('删 build')
    // 文本里出现问句也不算「在等」
    const asked = [{ type: 'user/message', time: NOW, data: { message: { content: [{ type: 'text', text: '这样可以吗？' }] } } }]
    expect(projectCard(asked, { sessionId: 's', namespace: NS }).waitingFor).toBeUndefined()
  })

  it('真实事件形状：content 扁平、忽略 runtime-context 注入、投影 session/title', () => {
    const real: MinimalEvent[] = [
      {
        type: 'user/message',
        time: NOW - 5000,
        data: { content: [{ type: 'text', text: '改 auth 登录' }], source: { kind: 'user' }, role: 'user' },
      },
      {
        type: 'user/message',
        time: NOW - 4000,
        data: {
          content: [{ type: 'text', text: '<system-reminder>不该进 firstAsk</system-reminder>' }],
          source: { kind: 'runtime-context', form: 'snapshot' },
        },
      },
      { type: 'session/title', time: NOW - 3000, data: { title: '改 auth 登录', source: { kind: 'fallback' } } },
      { type: 'tool/call', time: NOW - 2000, data: { name: 'bash', arguments: '{"command":"cat src/auth/a.ts"}' } },
      { type: 'turn/end', time: NOW - 1000, data: { reason: { kind: 'completed' } } },
    ]
    const projected = projectCard(real, { sessionId: 'session-real', namespace: NS })
    expect(projected.firstAsk).toBe('改 auth 登录')
    expect(projected.lastAsk).toBe('改 auth 登录')
    expect(projected.title).toBe('改 auth 登录')
    expect(projected.hotPaths[0]?.dir).toBe('src/auth')
  })

  it('畸形事件不抛错', () => {
    expect(() => projectCard([{ type: 'user/message' }, { type: 'tool/call' }], { sessionId: 's', namespace: NS })).not.toThrow()
  })
})

describe('打分', () => {
  it('路径命中比关键词重', () => {
    const byPath = card({ sessionId: 'session-path', firstAsk: '无关内容', hotPaths: [{ dir: 'src/auth', hits: 5 }] })
    const byWord = card({ sessionId: 'session-word', firstAsk: 'auth 相关的事情', hotPaths: [] })
    const [first, second] = rank([byWord, byPath], '改一下 src/auth 里的东西', { now: NOW })
    expect(first!.card.sessionId).toBe('session-path')
    expect(first!.score).toBeGreaterThan(second!.score)
  })

  it('理由是可读的句子', () => {
    const [top] = rank([card()], '改一下 src/auth 的逻辑', { now: NOW })
    expect(top!.because.some((line) => line.includes('命中文件'))).toBe(true)
  })

  it('越新的会话加分越多', () => {
    const fresh = card({ sessionId: 'session-fresh', hotPaths: [], lastActiveAt: NOW - 60_000 })
    const old = card({ sessionId: 'session-old', hotPaths: [], lastActiveAt: NOW - 10 * 86_400_000 })
    const [first] = rank([old, fresh], '随便说点什么', { now: NOW })
    expect(first!.card.sessionId).toBe('session-fresh')
  })
})

describe('路由决定', () => {
  it('没有候选就新开', () => {
    expect(decide([], '做点事').kind).toBe('new')
  })

  it('点名会话直接接续', () => {
    const target = card({ sessionId: 'session-42' })
    const decision = decide([card({ sessionId: 'session-7' }), target], '接着 session-42 继续', { now: NOW })
    expect(decision.kind).toBe('attach')
    if (decision.kind === 'attach') expect(decision.target).toBe('session-42')
  })

  it('唯一候选且证据充分就接续', () => {
    const decision = decide([card()], '把 src/auth 再改改', { now: NOW })
    expect(decision.kind).toBe('attach')
  })

  it('没有证据时新开，而不是硬选一个', () => {
    const blank = card({ sessionId: 'session-blank', hotPaths: [], firstAsk: '完全无关', lastAsk: '也无关', lastActiveAt: NOW - 30 * 86_400_000 })
    expect(decide([blank], '写个全新的脚本', { now: NOW }).kind).toBe('new')
  })

  it('两个都说得通时反问', () => {
    const a = card({ sessionId: 'session-a', hotPaths: [{ dir: 'src/auth', hits: 3 }], lastActiveAt: NOW - 5 * 60_000 })
    const b = card({ sessionId: 'session-b', hotPaths: [{ dir: 'src/auth', hits: 2 }], lastActiveAt: NOW - 6 * 60_000 })
    const decision = decide([a, b], '改一下 src/auth', { now: NOW })
    expect(decision.kind).toBe('ask')
    if (decision.kind === 'ask') expect(decision.candidates.length).toBe(2)
  })

  it('分数明显领先时不反问', () => {
    const strong = card({ sessionId: 'session-strong', hotPaths: [{ dir: 'src/auth', hits: 9 }], lastActiveAt: NOW - 60_000 })
    const weak = card({ sessionId: 'session-weak', hotPaths: [{ dir: 'src/auth', hits: 1 }], lastActiveAt: NOW - 20 * 86_400_000, firstAsk: '无关' })
    expect(decide([strong, weak], '改一下 src/auth 的中间件', { now: NOW }).kind).toBe('attach')
  })

  it('解释能说清「为什么是它」', () => {
    const decision = decide([card()], '改一下 src/auth', { now: NOW })
    expect(explain(decision)).toContain('src/auth')
  })
})

describe('转交记录的路由归属', () => {
  const input = { sessionId: 'source', namespace: NS }
  const title = 'alpha amber atlas arch'
  const forwarded = [
    { type: 'user/message', data: { id: 'id1', content: title } },
    { type: 'session/title', data: { title, source: { kind: 'fallback' } } },
    { type: 'plugin:superdsh/route', data: { attach: { outcome: 'switched' }, forwardedIds: ['id1'] } },
  ]
  it('显示原始任务标题，但不与执行会话竞争同一任务', () => {
    const origin = projectCard(forwarded, input)
    expect(origin.title).toBe(title)
    expect(origin.firstAsk).toBe('')
    expect(rank([origin], title)[0]?.score).toBe(0)
  })
  it('后续真实提问及用户命名保留路由权重', () => {
    const origin = projectCard([...forwarded,
      { type: 'user/message', data: { id: 'id2', content: 'piano' } },
      { type: 'session/title', data: { title: 'custom', source: { kind: 'user' } } },
    ], input)
    expect(origin.firstAsk).toBe('piano')
    expect(rank([origin], 'custom piano')[0]?.score).toBe(8)
  })
})
