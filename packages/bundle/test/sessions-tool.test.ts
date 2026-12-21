/**
 * superdsh_sessions 的测试：值构建走纯函数，工具定义用框架自己的校验器验。
 *
 * 这里特意不手写一份 JSON Schema 检查——直接调 dsh 的 assertSupportedJsonSchema /
 * validateJsonSchemaValue，能提前抓住「schema 写了框架不认的关键字」这种运行时才炸的错误。
 */

import { describe, expect, it } from 'vitest'
import {
  assertSupportedJsonSchema,
  validateJsonSchemaValue,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'

import type { MinimalEvent, WorkCard } from '../src/scope/card.ts'
import { namespaceOf } from '../src/scope/namespace.ts'
import {
  applySessionsTool,
  MAX_PERSISTED_SESSIONS,
  SESSIONS_TOOL_NAME,
  sessionsToolDefinition,
} from '../src/scope/sessions-tool.ts'
import { buildSessionList, formatSessionList, type SessionListValue } from '../src/scope/view.ts'

const ROOT = 'C:/work/proj'
const NS = namespaceOf(ROOT)
const OTHER = namespaceOf('C:/work/other')
const NOW = 1_000_000_000_000

function card(overrides: Partial<WorkCard> = {}): WorkCard {
  return {
    sessionId: 'session-auth',
    namespace: NS,
    firstAsk: '修复登录 auth 中间件',
    lastAsk: '再跑一次测试',
    hotPaths: [{ dir: 'src/auth', hits: 8 }],
    lastActiveAt: NOW - 10 * 60_000,
    state: 'idle',
    ...overrides,
  }
}

function fakeSession(
  id: string,
  cwd: string,
  events: readonly MinimalEvent[],
  read: 'snapshot' | 'own' = 'snapshot',
) {
  const log = events.map((event, index) => ({ seq: index, ...event }))
  return {
    id,
    header: { cwd },
    ...(read === 'snapshot' ? { snapshotEvents: () => log } : { ownEvents: () => log }),
  }
}

function authEvents(base: number): MinimalEvent[] {
  // 按真实会话日志的形状构造：content 直接在 data 上，带 source.kind；标题是独立事件。
  return [
    {
      type: 'user/message',
      time: base - 60_000,
      data: { content: [{ type: 'text', text: '修复 auth 登录' }], source: { kind: 'user' }, role: 'user' },
    },
    {
      type: 'user/message',
      time: base - 55_000,
      data: {
        content: [{ type: 'text', text: '<system-reminder>runtime context</system-reminder>' }],
        source: { kind: 'runtime-context', form: 'snapshot' },
      },
    },
    { type: 'session/title', time: base - 52_000, data: { title: '修复 auth 登录', source: { kind: 'fallback' } } },
    {
      type: 'tool/call',
      time: base - 50_000,
      data: { name: 'bash', arguments: JSON.stringify({ command: 'cat src/auth/login.ts' }) },
    },
    { type: 'turn/end', time: base - 40_000, data: { reason: { kind: 'completed' } } },
  ]
}

function docsEvents(base: number): MinimalEvent[] {
  return [
    {
      type: 'user/message',
      time: base - 30_000,
      data: { content: [{ type: 'text', text: '更新 docs 发布说明' }], source: { kind: 'user' }, role: 'user' },
    },
    {
      type: 'tool/call',
      time: base - 20_000,
      data: { name: 'bash', arguments: JSON.stringify({ command: 'cat docs/readme.md' }) },
    },
    { type: 'turn/end', time: base - 10_000, data: { reason: { kind: 'completed' } } },
  ]
}

describe('会话列表值', () => {
  it('只保留同命名空间，按最近活动倒序，并标记当前会话', () => {
    const value = buildSessionList({
      namespace: NS,
      currentSessionId: 'session-fresh',
      cards: [
        card({ sessionId: 'session-other', namespace: OTHER, lastActiveAt: NOW }),
        card({ sessionId: 'session-old', lastActiveAt: NOW - 300_000 }),
        card({ sessionId: 'session-fresh', lastActiveAt: NOW - 1000 }),
      ],
      now: NOW,
    })

    expect(value.sessions.map((entry) => entry.sessionId)).toEqual(['session-fresh', 'session-old'])
    expect(value.sessions.map((entry) => entry.current)).toEqual([true, false])
    expect('decision' in value).toBe(false)
    // 没提供 request 时不应该出现评分字段。
    expect('score' in value.sessions[0]!).toBe(false)
    expect('because' in value.sessions[0]!).toBe(false)
  })

  it('提供 request 时带分数、理由与路由建议', () => {
    const value = buildSessionList({
      namespace: NS,
      currentSessionId: 'session-docs',
      cards: [
        card({ sessionId: 'session-auth', lastActiveAt: NOW - 10 * 60_000 }),
        card({
          sessionId: 'session-docs',
          firstAsk: '更新 docs 发布说明',
          lastAsk: '写 README',
          hotPaths: [{ dir: 'docs', hits: 4 }],
          lastActiveAt: NOW - 10 * 60_000,
        }),
      ],
      request: '再改一下 src/auth 的校验',
      now: NOW,
    })

    expect(value.decision?.kind).toBe('attach')
    expect(value.decision?.target).toBe('session-auth')
    expect(value.sessions[0]?.sessionId).toBe('session-auth')
    expect(value.sessions[0]?.score).toBeGreaterThanOrEqual(30)
    expect(value.sessions[0]?.because?.join('；')).toContain('src/auth')
    // docs 只有时间分，不该被选中。
    expect(value.sessions.find((entry) => entry.sessionId === 'session-docs')?.score).toBeLessThan(30)
  })

  it('两个候选都说得通时建议反问，不替用户选', () => {
    const value = buildSessionList({
      namespace: NS,
      currentSessionId: 'session-a',
      cards: [
        card({ sessionId: 'session-a', firstAsk: '改 src/auth 登录', lastActiveAt: NOW - 5 * 60_000 }),
        card({ sessionId: 'session-b', firstAsk: '改 src/auth 鉴权', lastActiveAt: NOW - 6 * 60_000 }),
      ],
      request: '继续 src/auth 的活',
      now: NOW,
    })

    expect(value.decision?.kind).toBe('ask')
    expect(value.decision?.target).toBeUndefined()
  })

  it('没有证据时建议新开而不是硬选一个', () => {
    const value = buildSessionList({
      namespace: NS,
      currentSessionId: 'session-a',
      cards: [card({ sessionId: 'session-a', lastActiveAt: NOW - 2 * 24 * 3600_000 })],
      request: '写一份发布说明',
      now: NOW,
    })

    expect(value.decision?.kind).toBe('new')
    expect(value.decision?.target).toBeUndefined()
  })

  it('空目录不报错', () => {
    const value = buildSessionList({ namespace: NS, currentSessionId: null, cards: [], now: NOW })
    expect(value.sessions).toEqual([])
    expect(formatSessionList(value, NOW)).toContain('没有可见会话')
  })
})

describe('文本渲染', () => {
  it('没有 request 时说明只是列候选', () => {
    const value = buildSessionList({
      namespace: NS,
      currentSessionId: 'session-a',
      cards: [card({ sessionId: 'session-a' })],
      now: NOW,
    })
    const text = formatSessionList(value, NOW)
    expect(text).toContain(`命名空间：${NS.root}`)
    expect(text).toContain('当前会话：session-a')
    expect(text).toContain('[当前 · idle]')
    expect(text).toContain('最近提问：再跑一次测试')
    expect(text).toContain('热点：src/auth(8)')
    expect(text).toContain('路由建议：未提供 request')
    expect(text).toContain('只读')
  })

  it('有 request 时展示路由建议与理由', () => {
    const value = buildSessionList({
      namespace: NS,
      currentSessionId: 'session-docs',
      cards: [
        card({ sessionId: 'session-auth', lastActiveAt: NOW - 10 * 60_000 }),
        card({ sessionId: 'session-docs', firstAsk: '更新 docs', hotPaths: [], lastActiveAt: NOW - 10 * 60_000 }),
      ],
      request: '改 src/auth 登录',
      now: NOW,
    })
    const text = formatSessionList(value, NOW)
    expect(text).toContain('路由建议：attach → session-auth')
    expect(text).toContain('得分 ')
    expect(text).toContain('10 分钟前')
  })
})

describe('工具定义', () => {
  it('注册名正确，参数与输出 schema 都在框架支持的子集内', () => {
    const registered: ToolDefinition[] = []
    let disposed = false
    const ctx = {
      tools: {
        register(definition: ToolDefinition) {
          registered.push(definition)
          return () => {
            disposed = true
          }
        },
      },
      effect(setup: () => (() => void) | void) {
        const dispose = setup()
        if (typeof dispose === 'function') dispose()
      },
    }

    expect(applySessionsTool(ctx)).toBe(true)
    expect(registered).toHaveLength(1)
    expect(disposed).toBe(true)

    const definition = registered[0]!
    expect(definition.name).toBe(SESSIONS_TOOL_NAME)
    expect(definition.description.length).toBeGreaterThan(20)
    expect(() => assertSupportedJsonSchema(definition.output.schema)).not.toThrow()
    expect(() => assertSupportedJsonSchema(definition.parameters)).not.toThrow()
    expect(definition.parameters['type']).toBe('object')
    expect(definition.parameters['additionalProperties']).toBe(false)
  })

  it('工具服务缺席时只跳过，不抛错', () => {
    expect(applySessionsTool({ get: () => undefined })).toBe(false)
  })

  it('执行：只投影同目录活会话，输出通过输出 schema 校验', async () => {
    const base = Date.now()
    const current = fakeSession('session-current', ROOT, authEvents(base))
    // 同一目录的另一种写法（反斜杠 + 尾斜杠）必须归到同一命名空间。
    const older = fakeSession('session-older', 'C:\\work\\proj\\', docsEvents(base - 2 * 3600_000), 'own')
    const outside = fakeSession('session-outside', 'C:/work/other', docsEvents(base))
    const store = { list: () => [current, older, outside] }

    const ctx = { get: (name: string) => (name === 'sessions' ? store : undefined) }
    const definition = sessionsToolDefinition(ctx)
    const exec = { agent: { session: current } } as unknown as ToolRunContext

    const value = (await definition.execute({}, exec)) as SessionListValue

    expect(value.namespace.key).toBe(NS.key)
    expect(value.currentSessionId).toBe('session-current')
    expect(value.sessions.map((entry) => entry.sessionId)).toEqual(['session-current', 'session-older'])
    expect(value.sessions[0]?.current).toBe(true)
    expect(value.sessions[0]?.firstAsk).toBe('修复 auth 登录')
    expect(value.sessions[0]?.title).toBe('修复 auth 登录')
    expect(value.sessions[0]?.hotPaths).toEqual([{ dir: 'src/auth', hits: 1 }])
    expect(value.sessions[0]?.state).toBe('idle')
    expect('decision' in value).toBe(false)
    expect(validateJsonSchemaValue(definition.output.schema, value, '')).toEqual([])
  })

  it('执行：带 request 时返回路由建议，且输出仍合法', async () => {
    const base = Date.now()
    const current = fakeSession('session-current', ROOT, authEvents(base))
    const older = fakeSession('session-older', ROOT, docsEvents(base - 2 * 3600_000))
    const store = { list: () => [current, older] }

    const ctx = { get: (name: string) => (name === 'sessions' ? store : undefined) }
    const definition = sessionsToolDefinition(ctx)
    const exec = { agent: { session: current } } as unknown as ToolRunContext

    const value = (await definition.execute({ request: '继续改 src/auth 登录' }, exec)) as SessionListValue

    expect(value.decision?.kind).toBe('attach')
    expect(value.decision?.target).toBe('session-current')
    expect(validateJsonSchemaValue(definition.output.schema, value, '')).toEqual([])

    const blocks = definition.output.render({ request: '继续改 src/auth 登录' }, value as never) as Array<{
      type: string
      text?: string
    }>
    expect(blocks[0]?.type).toBe('text')
    expect(blocks[0]?.text).toContain('当前会话：session-current')
    expect(blocks[0]?.text).toContain('路由建议：attach')
  })

  it('执行：拿不到会话服务时至少返回当前会话', async () => {
    const current = fakeSession('session-current', ROOT, authEvents(Date.now()))
    const definition = sessionsToolDefinition({})
    const exec = { agent: { session: current } } as unknown as ToolRunContext

    const value = (await definition.execute({}, exec)) as SessionListValue
    expect(value.sessions.map((entry) => entry.sessionId)).toEqual(['session-current'])
    expect(validateJsonSchemaValue(definition.output.schema, value, '')).toEqual([])
  })

  it('执行：会话没有 header.cwd 时明确报错，不瞎猜命名空间', async () => {
    const definition = sessionsToolDefinition({})
    const exec = { agent: { session: { id: 'session-no-cwd', header: {} } } } as unknown as ToolRunContext
    await expect(definition.execute({}, exec)).rejects.toThrow(/header\.cwd/)
  })

  describe('持久化会话枚举', () => {
    interface PersistedEntry {
      readonly id: string
      readonly cwd: string
      readonly createdAt: number
      readonly events: readonly MinimalEvent[]
      readonly failRead?: boolean
    }

    function fakePersistence(entries: readonly PersistedEntry[]) {
      const opened: Array<{ id: string; access: string }> = []
      const closed: string[] = []
      const service = {
        list: async () =>
          entries.map((entry) => ({ header: { id: entry.id, cwd: entry.cwd, createdAt: entry.createdAt } })),
        open: async (id: string, access: string) => {
          opened.push({ id, access })
          const entry = entries.find((item) => item.id === id)
          if (entry === undefined) throw new Error('session not found')
          return {
            id,
            read: async () => {
              if (entry.failRead === true) throw new Error('corrupted log')
              return { eventState: 'owned', events: entry.events.map((event, index) => ({ seq: index, ...event })) }
            },
            close: async () => {
              closed.push(id)
            },
          }
        },
      }
      return { service, opened, closed }
    }

    it('补进同目录的持久化会话；跳过活会话重复项、其它目录，且只读打开后关闭', async () => {
      const base = Date.now()
      const current = fakeSession('session-current', ROOT, authEvents(base))
      const oldAuth: MinimalEvent[] = [
        {
          type: 'user/message',
          time: base - 3 * 3600_000,
          data: { content: [{ type: 'text', text: '以前修过登录' }], source: { kind: 'user' }, role: 'user' },
        },
        { type: 'session/title', time: base - 3 * 3600_000 + 1000, data: { title: '旧登录修复' } },
        {
          type: 'tool/call',
          time: base - 3 * 3600_000 + 2000,
          data: { name: 'bash', arguments: JSON.stringify({ command: 'cat src/auth/old.ts' }) },
        },
        { type: 'turn/end', time: base - 3 * 3600_000 + 3000, data: { reason: { kind: 'completed' } } },
      ]
      const persistence = fakePersistence([
        // 活跃会话也已落库：必须被跳过，不能重复出现，也不该被 open。
        { id: 'session-current', cwd: ROOT, createdAt: base, events: authEvents(base) },
        // 同一目录的另一种写法：应补进结果。
        { id: 'session-persisted', cwd: 'C:\\work\\proj\\', createdAt: base - 4000, events: oldAuth },
        // 其它目录：不在命名空间内。
        { id: 'session-elsewhere', cwd: 'C:/work/other', createdAt: base - 1000, events: docsEvents(base) },
      ])

      const store = { list: () => [current] }
      const ctx = {
        get: (name: string) => {
          if (name === 'sessions') return store
          if (name === 'sessionPersistence') return persistence.service
          return undefined
        },
      }
      const definition = sessionsToolDefinition(ctx)
      const exec = { agent: { session: current } } as unknown as ToolRunContext

      const value = (await definition.execute({}, exec)) as SessionListValue

      expect(value.sessions.map((entry) => entry.sessionId)).toEqual(['session-current', 'session-persisted'])
      const persisted = value.sessions.find((entry) => entry.sessionId === 'session-persisted')
      expect(persisted?.current).toBe(false)
      expect(persisted?.firstAsk).toBe('以前修过登录')
      expect(persisted?.title).toBe('旧登录修复')
      expect(persisted?.hotPaths).toEqual([{ dir: 'src/auth', hits: 1 }])
      expect(persisted?.state).toBe('idle')
      expect(persistence.opened).toEqual([{ id: 'session-persisted', access: 'read' }])
      expect(persistence.closed).toEqual(['session-persisted'])
      expect(validateJsonSchemaValue(definition.output.schema, value, '')).toEqual([])
    })

    it('排除已归档会话：活会话与持久化候选都不出现，也不读盘', async () => {
      const base = Date.now()
      const current = fakeSession('session-current', ROOT, authEvents(base))
      const archivedLive = fakeSession('session-live-archived', ROOT, docsEvents(base - 1000))
      const persistence = fakePersistence([
        {
          id: 'session-persisted-archived',
          cwd: ROOT,
          createdAt: base - 2000,
          events: authEvents(base - 2000),
        },
        { id: 'session-kept', cwd: ROOT, createdAt: base - 3000, events: docsEvents(base - 3000) },
      ])
      const ctx = {
        get: (name: string) => {
          if (name === 'sessions') return { list: () => [current, archivedLive] }
          if (name === 'sessionPersistence') return persistence.service
          if (name === 'workspaceRegistry') {
            return { archivedSessionIds: ['session-live-archived', 'session-persisted-archived'] }
          }
          return undefined
        },
      }
      const definition = sessionsToolDefinition(ctx)
      const exec = { agent: { session: current } } as unknown as ToolRunContext

      const value = (await definition.execute({}, exec)) as SessionListValue
      const ids = value.sessions.map((entry) => entry.sessionId)

      expect(new Set(ids)).toEqual(new Set(['session-current', 'session-kept']))
      expect(ids).not.toContain('session-live-archived')
      expect(ids).not.toContain('session-persisted-archived')
      // 归档的持久化会话不应被只读打开；归档的活会话也不该再从磁盘读一份。
      expect(persistence.opened).toEqual([{ id: 'session-kept', access: 'read' }])
      expect(validateJsonSchemaValue(definition.output.schema, value, '')).toEqual([])
    })

    it('单条读失败只跳过它，并仍然关闭句柄；list 失败则退回活会话', async () => {
      const base = Date.now()
      const current = fakeSession('session-current', ROOT, authEvents(base))
      const persistence = fakePersistence([
        { id: 'session-bad', cwd: ROOT, createdAt: base - 1000, events: [], failRead: true },
        { id: 'session-good', cwd: ROOT, createdAt: base - 2000, events: docsEvents(base - 3 * 3600_000) },
      ])

      const ctx = {
        get: (name: string) =>
          name === 'sessions' ? { list: () => [current] } : name === 'sessionPersistence' ? persistence.service : undefined,
      }
      const definition = sessionsToolDefinition(ctx)
      const exec = { agent: { session: current } } as unknown as ToolRunContext

      const value = (await definition.execute({}, exec)) as SessionListValue
      expect(value.sessions.map((entry) => entry.sessionId)).toEqual(['session-current', 'session-good'])
      expect(persistence.closed).toContain('session-bad')
      expect(persistence.closed).toContain('session-good')

      // 整个 list 失败：不抛错，只返回活会话。
      const brokenCtx = {
        get: (name: string) =>
          name === 'sessions'
            ? { list: () => [current] }
            : name === 'sessionPersistence'
              ? { list: async () => { throw new Error('storage offline') }, open: async () => ({}) }
              : undefined,
      }
      const broken = sessionsToolDefinition(brokenCtx)
      const fallback = (await broken.execute({}, exec)) as SessionListValue
      expect(fallback.sessions.map((entry) => entry.sessionId)).toEqual(['session-current'])
    })

    it('持久化会话很多时只读最近创建的 MAX_PERSISTED_SESSIONS 个', async () => {
      const base = Date.now()
      const current = fakeSession('session-current', ROOT, authEvents(base))
      const entries: PersistedEntry[] = Array.from({ length: MAX_PERSISTED_SESSIONS + 5 }, (_, index) => ({
        id: `session-old-${String(index).padStart(2, '0')}`,
        cwd: ROOT,
        // index 越大越旧：index 0 最新。
        createdAt: base - 60_000 - index * 1000,
        events: docsEvents(base - 120_000 - index * 1000),
      }))
      const persistence = fakePersistence(entries)
      const ctx = {
        get: (name: string) =>
          name === 'sessions' ? { list: () => [current] } : name === 'sessionPersistence' ? persistence.service : undefined,
      }
      const definition = sessionsToolDefinition(ctx)
      const exec = { agent: { session: current } } as unknown as ToolRunContext

      const value = (await definition.execute({}, exec)) as SessionListValue

      expect(persistence.opened).toHaveLength(MAX_PERSISTED_SESSIONS)
      expect(value.sessions).toHaveLength(1 + MAX_PERSISTED_SESSIONS)
      const ids = value.sessions.map((entry) => entry.sessionId)
      expect(ids).toContain('session-old-00')
      expect(ids).not.toContain(`session-old-${String(MAX_PERSISTED_SESSIONS).padStart(2, '0')}`)
    })
  })
})
