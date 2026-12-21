/**
 * route-gate 测试：在 pre-step 的 step 1 做路由判定、写 durable 记录、对 ask 弹审批卡片。
 *
 * 用假的 ctx / 会话 / 审批服务驱动真实监听器；durable 写入用注入的 writer 捕获，
 * 不碰框架模块（真实写入路径留给真机 e2e 验证）。
 */

import { describe, expect, it } from 'vitest'

import type { MinimalEvent, WorkCard } from '../src/scope/card.ts'
import type { Scored } from '../src/scope/route.ts'
import {
  applyRouteGate,
  buildRouteQuestion,
  ROUTE_APPROVAL_TOOL,
  requestFromMessages,
  type ApprovalRequestLike,
  type AskUserQuestionAnswerLike,
  type AskUserQuestionItemLike,
  type PreStepPayload,
  type RouteGateContext,
  type RouteRecord,
  type RouteRecordWriter,
} from '../src/scope/route-gate.ts'

const ROOT = 'C:/work/proj'
const NOW = 1_000_000_000_000

function sessionEvents(base: number, ask: string, files: string[], title?: string): MinimalEvent[] {
  const events: MinimalEvent[] = [
    {
      type: 'user/message',
      time: base - 50_000,
      data: { content: [{ type: 'text', text: ask }], source: { kind: 'user' }, role: 'user' },
    },
  ]
  if (title !== undefined) {
    events.push({ type: 'session/title', time: base - 49_000, data: { title } })
  }
  files.forEach((file, index) => {
    events.push({
      type: 'tool/call',
      time: base - 40_000 + index,
      data: { name: 'bash', arguments: JSON.stringify({ command: `cat ${file}` }) },
    })
  })
  events.push({ type: 'turn/end', time: base - 10_000, data: { reason: { kind: 'completed' } } })
  return events
}

function fakeSession(
  id: string,
  cwd: string | undefined,
  events: readonly MinimalEvent[] = [],
  header: Record<string, unknown> = {},
) {
  return {
    id,
    header: { ...(cwd === undefined ? {} : { cwd }), ...header },
    snapshotEvents: () => events.map((event, index) => ({ seq: index, ...event })),
  }
}

function userMessage(text: string, source: Record<string, unknown> = { kind: 'user' }) {
  return { role: 'user', source, content: [{ type: 'text', text }] }
}

interface PersistedEntry {
  readonly id: string
  readonly cwd: string
  readonly createdAt: number
  readonly events: readonly MinimalEvent[]
}

interface ApprovalImpl {
  request(req: ApprovalRequestLike): Promise<string>
}

interface FakeAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly followups: unknown[]
  followup(message: unknown): void
  /** 可选：真实运行时提供；缺省用于模拟旧/简化运行时（交接立刻返回）。 */
  whenIdle?(): Promise<void>
}

function fakeAgent(id: string): FakeAgent {
  const followups: unknown[] = []
  return {
    id,
    session: { id },
    followups,
    followup(message) {
      followups.push(message)
    },
    async whenIdle() {},
  }
}

interface QuestionRequest {
  readonly questions: readonly AskUserQuestionItemLike[]
  readonly agent?: unknown
  readonly signal?: AbortSignal
}

/** 假问答通道：`ask` 由用例决定返回哪个选项/自定义文本/抛哪个 code。 */
interface UserQuestionsImpl {
  ask(request: QuestionRequest): Promise<AskUserQuestionAnswerLike>
}

interface HarnessOptions {
  readonly controller?: unknown
  readonly sessions?: unknown[]
  readonly persisted?: readonly PersistedEntry[]
  /** 模拟 workspaceRegistry.archivedSessionIds。 */
  readonly archived?: readonly string[]
  /** undefined = 默认返回 unavailable；null = 服务缺席。 */
  readonly approval?: ApprovalImpl | null
  /** undefined/null = 问答服务缺席（走旧 approval 路径）；给了就按 impl 应答并记录请求。 */
  readonly userQuestions?: UserQuestionsImpl | null
  readonly record?: RouteRecordWriter
  readonly now?: number
  /** resume() 要抛的错误；不给则返回一个记录 followup 的假 agent。 */
  readonly resumeError?: Error
  /** 预先活着的目标 agent（agents.get 直接返回）。 */
  readonly liveAgents?: readonly FakeAgent[]
  /** 自定义 resume() 返回的 agent（默认只记录 followup、立刻空闲）。 */
  readonly agentFactory?: (id: string) => FakeAgent
}

function install(options: HarnessOptions = {}) {
  type Listener = (payload: PreStepPayload, next: () => Promise<unknown>) => Promise<unknown>
  let listener: Listener | undefined
  const records: Array<{ session: unknown; record: RouteRecord }> = []
  const approvalRequests: ApprovalRequestLike[] = []
  const userQuestionRequests: QuestionRequest[] = []
  const userQuestionsImpl = options.userQuestions ?? null
  const persisted = options.persisted ?? []
  const resumed: Array<{ resumeSessionId: string; agentOptions?: Record<string, unknown> }> = []
  const flushed: unknown[] = []
  const agentsById = new Map<string, FakeAgent>()
  for (const agent of options.liveAgents ?? []) agentsById.set(agent.id, agent)

  const approvalImpl = options.approval === undefined ? null : options.approval
  const services: Record<string, unknown> = {
    sessions: {
      list: () => options.sessions ?? [],
      flush: async (session: unknown) => {
        flushed.push(session)
        return true
      },
    },
    agents: {
      get: (id: string) => agentsById.get(id),
      resume: async (request: { resumeSessionId: string; agentOptions?: Record<string, unknown> }) => {
        resumed.push(request)
        if (options.resumeError !== undefined) throw options.resumeError
        const agent = options.agentFactory?.(request.resumeSessionId) ?? fakeAgent(request.resumeSessionId)
        agentsById.set(request.resumeSessionId, agent)
        return { agent }
      },
    },
    workspaceRegistry: {
      archivedSessionIds: options.archived ?? [],
    },
    sessionPersistence: {
      list: async () =>
        persisted.map((entry) => ({
          header: { id: entry.id, cwd: entry.cwd, createdAt: entry.createdAt },
        })),
      open: async (id: string) => {
        const entry = persisted.find((item) => item.id === id)
        if (entry === undefined) throw new Error('session not found')
        return {
          id,
          read: async () => ({ eventState: 'owned', events: entry.events }),
          close: async () => {},
        }
      },
    },
    approval:
      approvalImpl === null && options.approval !== undefined
        ? undefined
        : {
            request: async (req: ApprovalRequestLike) => {
              approvalRequests.push(req)
              if (approvalImpl === null) return 'unavailable'
              return approvalImpl.request(req)
            },
          },
    ...(userQuestionsImpl === null
      ? {}
      : {
          userQuestions: {
            ask: async (request: QuestionRequest) => {
              userQuestionRequests.push(request)
              return userQuestionsImpl.ask(request)
            },
          },
        }),
  }

  const ctx: RouteGateContext = {
    on(event, fn) {
      if (event === 'agent/pre-step') listener = fn as unknown as Listener
    },
    get(name) {
      if (name === 'sessionController') return options.controller
      return services[name]
    },
  }

  applyRouteGate(ctx, {
    now: () => options.now ?? NOW,
    record:
      options.record ??
      ((session, record) => {
        records.push({ session, record })
      }),
  })

  async function run(
    payload: PreStepPayload,
    nextDecision: unknown = { kind: 'enter', messages: [] },
  ): Promise<unknown> {
    if (listener === undefined) throw new Error('no pre-step listener registered')
    return listener(payload, async () => nextDecision)
  }

  return { run, records, approvalRequests, userQuestionRequests, resumed, flushed, agentsById }
}

function payload(agent: unknown, messages: unknown[], extra: Partial<PreStepPayload> = {}): PreStepPayload {
  return {
    agent,
    messages,
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    ...extra,
  }
}

// --------------------------------------------------------------------------
// 选择题（userQuestions）测试辅助：与 route-gate.ts 的卡片契约对应
// --------------------------------------------------------------------------

const ROOT_NS = { key: 'ns', root: ROOT }

/** 与安装版 QuestionComposer.tsx 的 parseRecommendedLabel 同一 regex（中/英、全角/半角括号）。 */
const RECOMMENDED_SUFFIX_PATTERN = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  const inRecommendation = RECOMMENDED_SUFFIX_PATTERN.exec(label)
  if (inRecommendation === null) return { label, recommended: false }
  return { label: label.slice(0, inRecommendation.index), recommended: true }
}

function questionOf(request: QuestionRequest): AskUserQuestionItemLike {
  const item = request.questions[0]
  if (item === undefined) throw new Error('no question in request')
  return item
}

function labelAt(item: AskUserQuestionItemLike, index: number): string {
  const option = item.options?.[index]
  if (option === undefined) throw new Error(`no option at ${index}`)
  return option.label
}

function stayLabel(item: AskUserQuestionItemLike): string {
  const option = item.options?.[item.options.length - 1]
  if (option === undefined) throw new Error('no stay option')
  return option.label
}

function answering(
  select: (item: AskUserQuestionItemLike) => { selected?: readonly string[]; custom?: string },
): UserQuestionsImpl {
  return {
    ask: async (request) => {
      const item = questionOf(request)
      const picked = select(item)
      const selected = picked.selected ?? []
      return {
        answers: [
          { id: item.id, selected, ...(picked.custom === undefined ? {} : { custom: picked.custom }) },
        ],
      }
    },
  }
}

/** 假错误：带 `code` 字段，形态同服务层 UserQuestionError 在 route-gate 里可辨识的部分。 */
function questionError(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function scoredCard(
  sessionId: string,
  title: string,
  score = 30,
  because: readonly string[] = ['命中文件：src/auth'],
): Scored {
  const card: WorkCard = {
    sessionId,
    namespace: ROOT_NS,
    title,
    firstAsk: '修复登录',
    lastAsk: '修复登录',
    hotPaths: [],
    lastActiveAt: NOW,
    state: 'idle',
  }
  return { card, score, because }
}

describe('requestFromMessages', () => {
  it('只取用户来源的文本块，忽略其它来源', () => {
    const messages = [
      userMessage('把 auth 改一下'),
      userMessage('<system-reminder>ignore me</system-reminder>', { kind: 'runtime-context' }),
      { role: 'developer', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'no' }] },
    ]
    expect(requestFromMessages(messages)).toBe('把 auth 改一下')
  })

  it('没有用户文本时返回空串', () => {
    expect(requestFromMessages(undefined)).toBe('')
    expect(requestFromMessages([])).toBe('')
    expect(requestFromMessages([userMessage('x', { kind: 'skill-catalog' })])).toBe('')
  })
})

describe('pre-step 路由判定', () => {
  const current = fakeSession('session-current', ROOT)

  const authEntry: PersistedEntry = {
    id: 'session-auth',
    cwd: ROOT,
    createdAt: NOW - 1000,
    events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], '登录修复'),
  }

  it('attach：恢复目标会话、转交用户消息、等目标空闲并 flush；当前回合静默收尾', async () => {
    const h = install({ persisted: [authEntry] })
    const message = userMessage('再改一下 src/auth 的登录')
    const nextDecision = { kind: 'enter', messages: [{ mock: true }] }
    const result = await h.run(payload({ session: current }, [message]), nextDecision)

    // 消息交给目标后，当前回合没有消息可处理（不调模型），但保留 decision 其它字段。
    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.records).toHaveLength(1)

    const record = h.records[0]!.record
    expect(record.version).toBe(1)
    expect(record.kind).toBe('attach')
    expect(record.target).toBe('session-auth')
    expect(record.currentSessionId).toBe('session-current')
    expect(record.request).toBe('再改一下 src/auth 的登录')
    expect(record.candidates[0]?.sessionId).toBe('session-auth')
    expect(record.candidates[0]?.score).toBeGreaterThanOrEqual(30)
    expect(record.candidates[0]?.because.join('；')).toContain('src/auth')
    expect(record.approval).toBeUndefined()
    expect(record.attach).toEqual({ outcome: 'switched' })

    // resume → followup(原始消息) → whenIdle → flush
    expect(h.resumed).toHaveLength(1)
    expect(h.resumed[0]?.resumeSessionId).toBe('session-auth')
    expect(h.agentsById.get('session-auth')?.followups).toEqual([message])
    expect(h.flushed).toEqual([{ id: 'session-auth' }])
  })

  it('已归档会话不参与路由：唯一强匹配被归档时按 new 处理', async () => {
    const h = install({ persisted: [authEntry], archived: ['session-auth'] })
    const result = await h.run(payload({ session: current }, [userMessage('再改一下 src/auth 的登录')]))

    expect(result).toEqual({ kind: 'enter', messages: [] })
    const record = h.records[0]!.record
    expect(record.kind).toBe('new')
    expect(record.target).toBeUndefined()
    expect(record.candidates.map((candidate) => candidate.sessionId)).not.toContain('session-auth')
    expect(h.resumed).toHaveLength(0)
  })

  it('attach 失败：错误记进记录，退回当前会话继续（返回值原样）', async () => {
    const h = install({ persisted: [authEntry], resumeError: new Error('cannot resume: ownership lost') })
    const next = { kind: 'enter', messages: [{ mock: true }] }
    const result = await h.run(payload({ session: current }, [userMessage('再改一下 src/auth 的登录')]), next)

    expect(result).toBe(next)
    expect(h.records[0]?.record.attach?.outcome).toBe('failed')
    expect(h.records[0]?.record.attach?.error).toContain('ownership lost')
    expect(h.agentsById.size).toBe(0)
  })

  it('目标就是当前会话时不做转交，继续当前回合', async () => {
    const self = fakeSession('session-current', ROOT, sessionEvents(NOW - 30_000, '修登录', ['src/auth/me.ts']))
    const h = install({ persisted: [] })
    const next = { kind: 'enter', messages: [{ mock: true }] }
    const result = await h.run(payload({ session: self }, [userMessage('再改 src/auth')]), next)

    expect(result).toBe(next)
    expect(h.resumed).toHaveLength(0)
    expect(h.records[0]?.record.kind).toBe('attach')
    expect(h.records[0]?.record.target).toBe('session-current')
    expect(h.records[0]?.record.attach).toEqual({ outcome: 'self' })
  })

  it('new：没有候选证据时记录 new，不弹审批', async () => {
    const h = install({ persisted: [] })
    const result = await h.run(payload({ session: current }, [userMessage('写一份发布说明')]))

    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.records[0]?.record.kind).toBe('new')
    expect(h.records[0]?.record.target).toBeUndefined()
  })

  it('ask：弹审批卡片，文案包含候选与推荐；批准后记录 chosen', async () => {
    const two = [
      { ...authEntry, id: 'session-auth-a', createdAt: NOW - 1000 },
      {
        ...authEntry,
        id: 'session-auth-b',
        createdAt: NOW - 2000,
        events: sessionEvents(NOW - 120_000, '修复登录', ['src/auth/token.ts'], '登录修复 2'),
      },
    ]
    const h = install({ persisted: two, approval: { request: async () => 'allowed-once' } })
    const signal = new AbortController().signal
    const agent = { session: current }
    const message = userMessage('再改一下 src/auth 的登录')
    const result = await h.run(payload(agent, [message], { signal }), { kind: 'enter', messages: [message] })

    expect(h.approvalRequests).toHaveLength(1)
    const request = h.approvalRequests[0]!
    expect(request.agent).toBe(agent)
    expect(request.toolName).toBe(ROUTE_APPROVAL_TOOL)
    expect(request.signal).toBe(signal)
    expect(request.reason).toContain('ambiguous')
    expect(request.displayReason?.zh).toContain('session-auth-a')
    expect(request.displayReason?.zh).toContain('session-auth-b')
    expect(request.displayReason?.zh).toContain('是否接续推荐会话')
    expect(request.displayReason?.en).toContain('Continue the recommended session')

    const record = h.records[0]!.record
    expect(record.kind).toBe('ask')
    expect(record.candidates.length).toBeGreaterThanOrEqual(2)
    expect(record.approval?.outcome).toBe('allowed-once')
    expect(record.approval?.chosen).toBe(record.candidates[0]?.sessionId)

    // 批准后同样执行 attach：转交给 chosen，当前回合静默收尾。
    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(h.resumed[0]?.resumeSessionId).toBe(record.approval?.chosen)
    expect(h.agentsById.get(record.approval!.chosen!)?.followups).toEqual([message])
  })

  it('ask：拒绝时记录 rejected 且没有 chosen', async () => {
    const two = [
      { ...authEntry, id: 'session-auth-a' },
      { ...authEntry, id: 'session-auth-b', createdAt: NOW - 2000 },
    ]
    const h = install({ persisted: two, approval: { request: async () => 'rejected' } })
    await h.run(payload({ session: current }, [userMessage('再改一下 src/auth 的登录')]))

    const record = h.records[0]!.record
    expect(record.approval?.outcome).toBe('rejected')
    expect(record.approval?.chosen).toBeUndefined()
    expect(record.attach).toBeUndefined()
    expect(h.resumed).toHaveLength(0)
  })

  it('ask：审批服务缺席或抛错时 fail-closed 记录 unavailable，不阻断回合', async () => {
    const two = [
      { ...authEntry, id: 'session-auth-a' },
      { ...authEntry, id: 'session-auth-b', createdAt: NOW - 2000 },
    ]

    const missing = install({ persisted: two, approval: null })
    const next = { kind: 'enter', messages: [] }
    const returned = await missing.run(payload({ session: current }, [userMessage('再改一下 src/auth 的登录')]), next)
    expect(returned).toBe(next)
    expect(missing.records[0]?.record.approval?.outcome).toBe('unavailable')
    expect(missing.records[0]?.record.approval?.error).toContain('approval service unavailable')

    const throwing = install({
      persisted: two,
      approval: { request: async () => { throw new Error('outside an open turn') } },
    })
    const returned2 = await throwing.run(payload({ session: current }, [userMessage('再改一下 src/auth 的登录')]), next)
    expect(returned2).toBe(next)
    expect(throwing.records[0]?.record.approval?.outcome).toBe('unavailable')
    expect(throwing.records[0]?.record.approval?.error).toContain('outside an open turn')
  })

  it('只处理 step 1 的普通会话用户回合', async () => {
    const h = install({ persisted: [authEntry] })
    const ask = '再改一下 src/auth 的登录'

    await h.run(payload({ session: current }, [userMessage(ask)], { step: 2 }))
    await h.run(payload({ session: current }, [userMessage(ask)]), { kind: 'reject' } as never)

    // 子代理、无 cwd、只有注入上下文：都跳过。
    const subagent = fakeSession('session-sub', ROOT, [], { origin: 'subagent' })
    await h.run(payload({ session: subagent }, [userMessage(ask)]))
    const noCwd = fakeSession('session-nocwd', undefined)
    await h.run(payload({ session: noCwd }, [userMessage(ask)]))
    await h.run(payload({ session: current }, [userMessage('ctx', { kind: 'runtime-context' })]))

    expect(h.records).toHaveLength(0)
    expect(h.approvalRequests).toHaveLength(0)
  })

  it('durable 写入失败只打日志，返回值仍原样', async () => {
    const h = install({
      persisted: [authEntry],
      record: () => {
        throw new Error('log is read-only')
      },
    })
    const next = { kind: 'enter', messages: [] }
    const result = await h.run(payload({ session: current }, [userMessage('写一份发布说明')]), next)
    expect(result).toBe(next)
  })
})

// --------------------------------------------------------------------------
// 交接后的目标回合：不再重复路由（回归：目标 pre-step 曾二次弹审批）
// --------------------------------------------------------------------------

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function handoffAgent(
  id: string,
  hooks: { followup?: (message: unknown) => void; whenIdle?: () => Promise<void> } = {},
): FakeAgent {
  const followups: unknown[] = []
  return {
    id,
    session: { id },
    followups,
    followup(message) {
      followups.push(message)
      hooks.followup?.(message)
    },
    ...(hooks.whenIdle === undefined ? {} : { whenIdle: hooks.whenIdle }),
  }
}

describe('交接后的目标回合不重复路由', () => {
  const targetEntry: PersistedEntry = {
    id: 'session-auth-a',
    cwd: ROOT,
    createdAt: NOW - 1000,
    events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], '登录修复'),
  }
  const otherEntry: PersistedEntry = {
    ...targetEntry,
    id: 'session-auth-b',
    createdAt: NOW - 2000,
    events: sessionEvents(NOW - 120_000, '修复登录', ['src/auth/token.ts'], '登录修复 2'),
  }
  /** 目标会话自己（活会话、有 src/auth 证据，作为候选时排第一）。 */
  const liveTarget = () =>
    fakeSession('session-auth-a', ROOT, sessionEvents(NOW - 30_000, '修登录', ['src/auth/me.ts'], '登录修复'))
  const ask = '再改一下 src/auth 的登录'

  it('目标 pre-step 在交接期间执行：不再 decide / 审批 / 交接（旧逻辑会二次弹审批）', async () => {
    let h!: ReturnType<typeof install>
    let targetPreStep: Promise<unknown> = Promise.resolve()
    const target = liveTarget()
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        targetPreStep = h.run(payload({ session: target }, [message], { turn: 2 }), {
          kind: 'enter',
          messages: [message],
        })
      },
      whenIdle: async () => {
        await targetPreStep
      },
    })
    h = install({
      persisted: [targetEntry, otherEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    const result = await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    // 旧逻辑：目标 pre-step 会再做一次 ask（approvalRequests=2），并写第二条 route（attach=self）。
    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.approvalRequests).toHaveLength(1)
    expect(h.approvalRequests[0]?.agent).toEqual({ session: source })
    expect(h.records).toHaveLength(1)
    const record = h.records[0]!.record
    expect(record.kind).toBe('ask')
    expect(record.currentSessionId).toBe('session-current')
    expect(record.approval?.chosen).toBe('session-auth-a')
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(targetAgent.followups).toEqual([message])
    expect(h.flushed).toEqual([{ id: 'session-auth-a' }])
  })

  it('目标 pre-step 晚于 whenIdle 返回：消息标记仍在，不重复触发', async () => {
    const target = liveTarget()
    let forwarded: unknown
    // whenIdle 立刻返回（旧/简化运行时）：交接与守卫清理都早于目标 pre-step。
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        forwarded = message
      },
    })
    const h = install({
      persisted: [targetEntry, otherEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    // 交接已收尾；目标回合这时才执行 pre-step，仍是同一批被转交的消息。
    const next = { kind: 'enter', messages: [forwarded] }
    const result = await h.run(payload({ session: target }, [forwarded], { turn: 2 }), next)

    expect(result).toBe(next)
    expect(h.approvalRequests).toHaveLength(1)
    expect(h.records).toHaveLength(1)
    expect(h.records[0]?.record.currentSessionId).toBe('session-current')
  })

  it('桌面冷恢复使用宿主的工具预设，不重复 resume', async () => {
    let delivered = 0
    const target = handoffAgent('session-auth-a', { followup: () => { delivered++ } })
    const h = install({
      persisted: [targetEntry, otherEntry],
      controller: { resolveAgent: async () => ({ agent: target }) },
      approval: { request: async () => 'allowed-once' },
    })
    const message = userMessage(ask)
    await h.run(payload({ session: fakeSession('session-current', ROOT) }, [message]), { kind: 'enter', messages: [message] })
    expect(delivered).toBe(1)
    expect(h.resumed).toHaveLength(0)
  })

  it('目标接收后等待失败不会让源重复执行', async () => {
    const target = liveTarget()
    const targetAgent = handoffAgent('session-auth-a', {
      whenIdle: async () => { throw new Error('wait failed') },
    })
    const h = install({
      persisted: [targetEntry, otherEntry], sessions: [target], liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })
    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    const result = await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })
    expect(result).toMatchObject({ messages: [] })
    expect(h.records[0]?.record.attach).toEqual({ outcome: 'switched', error: 'wait failed' })
  })

  it('目标没有 whenIdle（可选能力缺席）：交接后目标 pre-step 仍被识别并跳过', async () => {
    const target = liveTarget()
    let forwarded: unknown
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        forwarded = message
      },
    })
    const h = install({
      persisted: [targetEntry, otherEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    const next = { kind: 'enter', messages: [forwarded] }
    const result = await h.run(payload({ session: target }, [forwarded], { turn: 2 }), next)

    expect(result).toBe(next)
    expect(h.approvalRequests).toHaveLength(1)
    expect(h.records).toHaveLength(1)
    expect(h.records[0]?.record.attach).toEqual({ outcome: 'switched' })
  })

  it('交接期间目标自己的新消息仍正常路由（不按会话 id 误伤）', async () => {
    let h!: ReturnType<typeof install>
    let targetPreStep: Promise<unknown> = Promise.resolve()
    const target = liveTarget()
    const ownMessage = userMessage('写一份发布说明')
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        targetPreStep = (async () => {
          // 目标在交接在途时自己收到的新消息：无证据，应正常判成 new 并记录。
          await h.run(payload({ session: target }, [ownMessage], { turn: 1 }), {
            kind: 'enter',
            messages: [ownMessage],
          })
          // 随后处理被转交的消息：应跳过。
          await h.run(payload({ session: target }, [message], { turn: 2 }), {
            kind: 'enter',
            messages: [message],
          })
        })()
      },
      whenIdle: async () => {
        await targetPreStep
      },
    })
    h = install({
      persisted: [targetEntry, otherEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    expect(h.approvalRequests).toHaveLength(1)
    const targetRecords = h.records.filter((item) => item.record.currentSessionId === 'session-auth-a')
    expect(targetRecords).toHaveLength(1)
    expect(targetRecords[0]?.record.kind).toBe('new')
    expect(targetRecords[0]?.record.request).toBe('写一份发布说明')
    expect(targetRecords[0]?.record.attach).toBeUndefined()
    expect(h.records.filter((item) => item.record.currentSessionId === 'session-current')).toHaveLength(1)
    expect(targetAgent.followups).toEqual([message])
  })

  it('两个源会话并发交接同一目标：转发回合都不重复触发', async () => {
    const target = liveTarget()
    const idleWaiters: Array<() => void> = []
    const bothWaiting = deferred()
    const targetAgent = handoffAgent('session-auth-a', {
      whenIdle: () =>
        new Promise<void>((resolve) => {
          idleWaiters.push(resolve)
          if (idleWaiters.length === 2) bothWaiting.resolve()
        }),
    })
    const h = install({
      persisted: [targetEntry, otherEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const sourceA = fakeSession('session-source-a', ROOT)
    const sourceB = fakeSession('session-source-b', ROOT)
    const msgA = userMessage(ask)
    const msgB = userMessage(ask)
    const runA = h.run(payload({ session: sourceA }, [msgA]), { kind: 'enter', messages: [msgA] })
    const runB = h.run(payload({ session: sourceB }, [msgB]), { kind: 'enter', messages: [msgB] })
    await bothWaiting.promise

    // 两边都已在途。先让 A 的交接收尾（旧 Set 方案会在这里把目标守卫删掉），
    // 再触发 B 的转发回合：它仍必须被识别并跳过。
    await h.run(payload({ session: target }, [msgA], { turn: 1 }), { kind: 'enter', messages: [msgA] })
    idleWaiters[0]!()
    await runA
    await h.run(payload({ session: target }, [msgB], { turn: 2 }), { kind: 'enter', messages: [msgB] })
    idleWaiters[1]!()
    await runB

    expect(targetAgent.followups).toEqual([msgA, msgB])
    expect(h.approvalRequests).toHaveLength(2)
    expect(h.records).toHaveLength(2)
    expect(h.records.every((item) => item.record.currentSessionId.startsWith('session-source-'))).toBe(true)
    expect(h.records.every((item) => item.record.attach?.outcome === 'switched')).toBe(true)
    expect(h.records.filter((item) => item.record.currentSessionId === 'session-auth-a')).toHaveLength(0)
  })

  it('guarded：目标自己在交接期间发起的 attach 仍被防链守卫拦下', async () => {
    let h!: ReturnType<typeof install>
    let targetPreStep: Promise<unknown> = Promise.resolve()
    const target = liveTarget()
    const otherSessionEntry: PersistedEntry = {
      id: 'session-other',
      cwd: ROOT,
      createdAt: NOW - 3000,
      events: sessionEvents(NOW - 300_000, '别的活', ['src/other/page.ts'], '别的会话'),
    }
    const ownMessage = userMessage('接续 session-other 的活')
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        targetPreStep = (async () => {
          await h.run(payload({ session: target }, [ownMessage], { turn: 5 }), {
            kind: 'enter',
            messages: [ownMessage],
          })
          await h.run(payload({ session: target }, [message], { turn: 6 }), {
            kind: 'enter',
            messages: [message],
          })
        })()
      },
      whenIdle: async () => {
        await targetPreStep
      },
    })
    h = install({
      persisted: [targetEntry, otherEntry, otherSessionEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    const targetRecords = h.records.filter((item) => item.record.currentSessionId === 'session-auth-a')
    const ownRecord = targetRecords.find((item) => item.record.request === '接续 session-other 的活')?.record
    expect(ownRecord?.kind).toBe('attach')
    expect(ownRecord?.target).toBe('session-other')
    expect(ownRecord?.attach).toEqual({ outcome: 'guarded' })
    expect(targetRecords.some((item) => item.record.request === ask)).toBe(false)
    expect(h.approvalRequests).toHaveLength(1)
    expect(h.resumed).toHaveLength(0)
    expect(h.agentsById.has('session-other')).toBe(false)
  })

  it('resume 的目标会话：转发回合同样跳过路由', async () => {
    let h!: ReturnType<typeof install>
    let targetPreStep: Promise<unknown> = Promise.resolve()
    const target = liveTarget()
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        targetPreStep = h.run(payload({ session: target }, [message], { turn: 2 }), {
          kind: 'enter',
          messages: [message],
        })
      },
      whenIdle: async () => {
        await targetPreStep
      },
    })
    h = install({
      persisted: [targetEntry, otherEntry],
      agentFactory: (id) => (id === 'session-auth-a' ? targetAgent : fakeAgent(id)),
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    expect(h.resumed.map((item) => item.resumeSessionId)).toEqual(['session-auth-a'])
    expect(h.approvalRequests).toHaveLength(1)
    expect(h.records).toHaveLength(1)
    expect(h.records[0]?.record.attach).toEqual({ outcome: 'switched' })
    expect(targetAgent.followups).toEqual([message])
  })

  it('目标自己的消息与转发消息同批被 claim：整批按转发回合跳过路由，消息仍交付', async () => {
    let h!: ReturnType<typeof install>
    let targetPreStep: Promise<unknown> = Promise.resolve()
    const target = liveTarget()
    const otherSessionEntry: PersistedEntry = {
      id: 'session-other',
      cwd: ROOT,
      createdAt: NOW - 3000,
      events: sessionEvents(NOW - 300_000, '别的活', ['src/other/page.ts'], '别的会话'),
    }
    // 这句如果参与路由会显式 attach 到 session-other（旧逻辑就会写一条目标记录并转交）。
    const ownMessage = userMessage('接续 session-other 的活')
    const targetAgent = handoffAgent('session-auth-a', {
      followup: (message) => {
        targetPreStep = (async () => {
          // inbox.claim('next-turn') 会先取 next-step 再取 next-turn 头：与转发消息同一批。
          await h.run(payload({ session: target }, [ownMessage, message], { turn: 1 }), {
            kind: 'enter',
            messages: [ownMessage, message],
          })
        })()
      },
      whenIdle: async () => {
        await targetPreStep
      },
    })
    h = install({
      persisted: [targetEntry, otherEntry, otherSessionEntry],
      sessions: [target],
      liveAgents: [targetAgent],
      approval: { request: async () => 'allowed-once' },
    })

    const source = fakeSession('session-current', ROOT)
    const message = userMessage(ask)
    await h.run(payload({ session: source }, [message]), { kind: 'enter', messages: [message] })

    expect(h.approvalRequests).toHaveLength(1)
    expect(h.records).toHaveLength(1)
    expect(h.records[0]?.record.currentSessionId).toBe('session-current')
    expect(h.resumed).toHaveLength(0)
    expect(h.agentsById.has('session-other')).toBe(false)
    expect(targetAgent.followups).toEqual([message])
  })
})

// --------------------------------------------------------------------------
// buildRouteQuestion：单选卡片的纯构造（候选标签 / 推荐后缀 / 唯一性 / ≤5）
//
// decide() 的 ask 候选上限是 3（route.ts），1 个 / 6 个候选的场景从 decide 进不来，
// 因此把纯构造单独导出、直接测；流程级用例见下一个 describe。
// --------------------------------------------------------------------------

describe('buildRouteQuestion（单选卡片的纯构造）', () => {
  function ask(candidates: Scored[]): ReturnType<typeof buildRouteQuestion> {
    return buildRouteQuestion({ kind: 'ask', candidates, reason: '测试' })
  }

  it('没有候选时返回 null（不发只有「留在当前」的空卡）', () => {
    expect(ask([])).toBeNull()
  })

  it('1 个候选：候选（推荐）+ 留在当前；证据为空时回退为得分；不手写序号', () => {
    const item = ask([scoredCard('session-auth-a', '唯一候选', 30, [])])
    expect(item).not.toBeNull()
    const labels = (item!.options ?? []).map((option) => option.label)
    expect(labels).toEqual(['唯一候选（auth-a）（推荐）', '留在当前会话（不转交）'])
    expect(labels.some((label) => /^\s*\d+\s*[.、)）]/.test(label))).toBe(false)
    expect(labels.map((label) => parseRecommendedLabel(label).recommended)).toEqual([true, false])
    expect(parseRecommendedLabel(labels[0]!).label).toBe('唯一候选（auth-a）')
    expect(item!.options?.[0]?.description).toContain('得分 30')
    expect(item!.options?.[0]?.description).toContain('会话 session-auth-a')
    expect(item!.options?.[1]?.description).toContain('不切换会话')
  })

  it('6 个候选只取前 5 个 + 留在当前：第 6 个不出现，仅首项推荐', () => {
    const candidates = Array.from({ length: 6 }, (_, index) =>
      scoredCard(`session-cand-${String(index + 1).padStart(3, '0')}`, `候选${index + 1}`),
    )
    const labels = (ask(candidates)?.options ?? []).map((option) => option.label)
    expect(labels).toHaveLength(6)
    expect(labels[0]).toBe('候选1（nd-001）（推荐）')
    expect(labels[4]).toBe('候选5（nd-005）')
    expect(labels[5]).toBe('留在当前会话（不转交）')
    expect(labels.some((label) => label.includes('候选6'))).toBe(false)
    expect(labels.map((label) => parseRecommendedLabel(label).recommended)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ])
    expect(new Set(labels).size).toBe(labels.length)
  })

  it('会话名过长时截断到 18 字并加省略号', () => {
    const title = '这是一个非常非常非常非常非常长的会话标题超过十八个字'
    const labels = (ask([scoredCard('session-auth-a', title)])?.options ?? []).map((option) => option.label)
    expect(labels[0]!.startsWith(`${title.slice(0, 18)}…`)).toBe(true)
    expect(labels[0]!.includes('会话标题')).toBe(false)
  })

  it('同名 + 同短 ID：后项回退为完整 sessionId，label 唯一', () => {
    const labels = (
      ask([scoredCard('session-x-auth-a', '登录修复'), scoredCard('session-y-auth-a', '登录修复')])?.options ?? []
    ).map((option) => option.label)
    expect(labels).toEqual(['登录修复（auth-a）（推荐）', '登录修复（session-y-auth-a）', '留在当前会话（不转交）'])
  })
})

// --------------------------------------------------------------------------
// ask：userQuestions 单选卡片（推荐 / 次选 / 留在当前 / 跳过 / 自定义 / 关闭 / 中止 / 回退）
// --------------------------------------------------------------------------

describe('ask：多选项问答卡片（userQuestions）', () => {
  const current = fakeSession('session-current', ROOT)
  const entryA: PersistedEntry = {
    id: 'session-auth-a',
    cwd: ROOT,
    createdAt: NOW - 1000,
    events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], '登录修复'),
  }
  const entryB: PersistedEntry = {
    id: 'session-auth-b',
    cwd: ROOT,
    createdAt: NOW - 2000,
    events: sessionEvents(NOW - 120_000, '修复登录', ['src/auth/token.ts'], '登录修复 2'),
  }
  const ask = '再改一下 src/auth 的登录'
  const two = [entryA, entryB]

  interface AskRunOptions {
    readonly userQuestions: UserQuestionsImpl | null
    readonly approval?: ApprovalImpl | null
    readonly signal?: AbortSignal
    readonly persisted?: readonly PersistedEntry[]
  }

  async function runAsk(opts: AskRunOptions) {
    const h = install({
      persisted: opts.persisted ?? two,
      userQuestions: opts.userQuestions,
      ...(opts.approval === undefined ? {} : { approval: opts.approval }),
    })
    const agent = { session: current }
    const message = userMessage(ask)
    const next = { kind: 'enter' as const, messages: [message] }
    const signal = opts.signal ?? new AbortController().signal
    const result = await h.run(payload(agent, [message], { signal }), next)
    return { h, agent, message, next, signal, result }
  }

  it('推荐项（selected=[首项]）→ 直接转交到推荐会话，不调 approval', async () => {
    const { h, agent, message, signal, result } = await runAsk({
      userQuestions: answering((item) => ({ selected: [labelAt(item, 0)] })),
      approval: { request: async () => 'allowed-once' },
    })

    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.userQuestionRequests).toHaveLength(1)
    const request = h.userQuestionRequests[0]!
    expect(Object.keys(request).sort()).toEqual(['agent', 'questions', 'signal'])
    expect(request.agent).toBe(agent)
    expect(request.signal).toBe(signal)
    expect(request.questions).toHaveLength(1)

    const item = questionOf(request)
    expect(item.id).toBe('route-target')
    expect(item.header).toBe('路由确认')
    expect(item.question).toContain('要转到哪个会话继续')
    expect(item.detail).toContain('留在当前会话（不转交）')
    expect(item.multiSelect).toBe(false)
    expect(item.options?.map((option) => option.label)).toEqual([
      '登录修复（auth-a）（推荐）',
      '登录修复 2（auth-b）',
      '留在当前会话（不转交）',
    ])
    expect(item.options?.[0]?.description).toContain('会话 session-auth-a')
    expect(item.options?.[0]?.description).toContain('src/auth')

    // 推荐只在第一项，中文推荐后缀能被客户端 parseRecommendedLabel 的 regex 识别；没有手写序号。
    const labels = (item.options ?? []).map((option) => option.label)
    expect(labels.some((label) => /^\s*\d+\s*[.、)）]/.test(label))).toBe(false)
    expect(labels.map((label) => parseRecommendedLabel(label).recommended)).toEqual([true, false, false])
    expect(parseRecommendedLabel(labels[0]!).label).toBe('登录修复（auth-a）')

    expect(h.approvalRequests).toHaveLength(0)
    expect(h.records).toHaveLength(1)
    const record = h.records[0]!.record
    expect(record.kind).toBe('ask')
    expect(record.version).toBe(1)
    expect(record.question).toEqual({
      outcome: 'answered',
      chosen: 'session-auth-a',
      selected: ['登录修复（auth-a）（推荐）'],
    })
    expect(record.approval).toBeUndefined()
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(h.resumed.map((entry) => entry.resumeSessionId)).toEqual(['session-auth-a'])
    expect(h.agentsById.get('session-auth-a')?.followups).toEqual([message])
    expect(h.flushed).toEqual([{ id: 'session-auth-a' }])
  })

  it('选第 2 个候选 → 按 label 查表转交到候选 2（不解析前缀）', async () => {
    const { h, result } = await runAsk({
      userQuestions: answering((item) => ({ selected: [labelAt(item, 1)] })),
    })

    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.approvalRequests).toHaveLength(0)
    const record = h.records[0]!.record
    expect(record.question).toEqual({
      outcome: 'answered',
      chosen: 'session-auth-b',
      selected: ['登录修复 2（auth-b）'],
    })
    expect(record.approval).toBeUndefined()
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(h.resumed.map((entry) => entry.resumeSessionId)).toEqual(['session-auth-b'])
  })

  it('选「留在当前会话（不转交）」→ 不转交、不回落 approval，当前回合继续', async () => {
    const { h, next, message, result } = await runAsk({
      userQuestions: answering((item) => ({ selected: [stayLabel(item)] })),
      // 即便旧 approval 服务在且会批准，也不该再弹它。
      approval: { request: async () => 'allowed-once' },
    })

    expect(result).toBe(next)
    expect(h.resumed).toHaveLength(0)
    expect(h.approvalRequests).toHaveLength(0)
    const record = h.records[0]!.record
    expect(record.question).toEqual({ outcome: 'stay', selected: ['留在当前会话（不转交）'] })
    expect(record.approval).toBeUndefined()
    expect(record.attach).toBeUndefined()
    expect(next.messages).toEqual([message])
  })

  it('跳过（selected=[]）→ 留在当前', async () => {
    const { h, next, result } = await runAsk({ userQuestions: answering(() => ({ selected: [] })) })

    expect(result).toBe(next)
    expect(h.resumed).toHaveLength(0)
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.records[0]?.record.question).toEqual({ outcome: 'stay' })
    expect(h.records[0]?.record.attach).toBeUndefined()
  })

  it('自定义文本（selected=[], custom）→ 留在当前并记录 custom', async () => {
    const custom = '先别转，我想改支付模块'
    const { h, next, result } = await runAsk({
      userQuestions: answering(() => ({ selected: [], custom })),
    })

    expect(result).toBe(next)
    expect(h.resumed).toHaveLength(0)
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.records[0]?.record.question).toEqual({ outcome: 'custom', custom })
  })

  it('关闭卡片（ASK_CANCELLED）→ 留在当前，且不回落 approval（避免关了又问）', async () => {
    const { h, next, result } = await runAsk({
      userQuestions: {
        ask: async () => {
          throw questionError('ASK_CANCELLED', 'the user cancelled ask_user_question')
        },
      },
      approval: { request: async () => 'allowed-once' },
    })

    expect(result).toBe(next)
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.resumed).toHaveLength(0)
    expect(h.records[0]?.record.question).toEqual({ outcome: 'cancelled', error: 'ASK_CANCELLED' })
    expect(h.records[0]?.record.approval).toBeUndefined()
    expect(h.records[0]?.record.attach).toBeUndefined()
  })

  it('回合中止（ASK_ABORTED）→ 留在当前 / cancelled，且不回落 approval', async () => {
    const { h, next, result } = await runAsk({
      userQuestions: {
        ask: async () => {
          throw questionError('ASK_ABORTED')
        },
      },
      approval: { request: async () => 'allowed-once' },
    })

    expect(result).toBe(next)
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.resumed).toHaveLength(0)
    expect(h.records[0]?.record.question).toEqual({ outcome: 'cancelled', error: 'ASK_ABORTED' })
  })

  it('NO_PROVIDER → 回退旧 approval：allowed-once 按推荐候选转交，记录 fallback=approval + approval', async () => {
    const providerError = 'no user-questions answerer accepted the request'
    const { h, agent, result } = await runAsk({
      userQuestions: {
        ask: async () => {
          throw questionError('NO_PROVIDER', providerError)
        },
      },
      approval: { request: async () => 'allowed-once' },
    })

    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.userQuestionRequests).toHaveLength(1)
    expect(h.approvalRequests).toHaveLength(1)
    const approvalRequest = h.approvalRequests[0]!
    expect(approvalRequest.agent).toBe(agent)
    expect(approvalRequest.toolName).toBe(ROUTE_APPROVAL_TOOL)
    expect(approvalRequest.displayReason?.zh).toContain('是否接续推荐会话')
    // 回退走旧 approval 文案：当前会话仍在候选/文案里（旧行为保留），拒绝按「新开」处理。
    expect(approvalRequest.displayReason?.zh).toContain('选择拒绝')

    const record = h.records[0]!.record
    expect(record.question).toEqual({ outcome: 'failed', error: providerError, fallback: 'approval' })
    expect(record.approval).toEqual({ outcome: 'allowed-once', chosen: 'session-auth-a' })
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(h.resumed[0]?.resumeSessionId).toBe('session-auth-a')
  })

  it('NO_PROVIDER 回退后 approval 拒绝 / 也缺席 → 留在当前；fallback 记为 approval / none', async () => {
    const rejected = await runAsk({
      userQuestions: {
        ask: async () => {
          throw questionError('NO_PROVIDER')
        },
      },
      approval: { request: async () => 'rejected' },
    })
    expect(rejected.result).toBe(rejected.next)
    expect(rejected.h.resumed).toHaveLength(0)
    expect(rejected.h.records[0]?.record.question).toMatchObject({ outcome: 'failed', fallback: 'approval' })
    expect(rejected.h.records[0]?.record.approval).toEqual({ outcome: 'rejected' })
    expect(rejected.h.records[0]?.record.attach).toBeUndefined()

    const none = await runAsk({
      userQuestions: {
        ask: async () => {
          throw questionError('NO_PROVIDER')
        },
      },
      approval: null,
    })
    expect(none.result).toBe(none.next)
    expect(none.h.approvalRequests).toHaveLength(0)
    expect(none.h.records[0]?.record.question).toMatchObject({ outcome: 'failed', fallback: 'none' })
    expect(none.h.records[0]?.record.approval).toEqual({
      outcome: 'unavailable',
      error: 'approval service unavailable',
    })
    expect(none.h.resumed).toHaveLength(0)
  })

  it('其它异常 → error 截断后记入记录并回退 approval；approval 缺席时留在当前', async () => {
    const long = 'x'.repeat(300)
    const withApproval = await runAsk({
      userQuestions: {
        ask: async () => {
          throw new Error(long)
        },
      },
      approval: { request: async () => 'allowed-once' },
    })
    expect(withApproval.result).toEqual({ kind: 'enter', messages: [] })
    expect(withApproval.h.approvalRequests).toHaveLength(1)
    const truncated = withApproval.h.records[0]?.record.question
    expect(truncated?.outcome).toBe('failed')
    expect(truncated?.fallback).toBe('approval')
    expect(truncated?.error).toHaveLength(201)
    expect(truncated?.error?.endsWith('…')).toBe(true)
    expect(withApproval.h.records[0]?.record.approval?.chosen).toBe('session-auth-a')
    expect(withApproval.h.records[0]?.record.attach).toEqual({ outcome: 'switched' })

    const noApproval = await runAsk({
      userQuestions: {
        ask: async () => {
          throw new Error('boom')
        },
      },
      approval: null,
    })
    expect(noApproval.result).toBe(noApproval.next)
    expect(noApproval.h.records[0]?.record.question).toMatchObject({
      outcome: 'failed',
      error: 'boom',
      fallback: 'none',
    })
    expect(noApproval.h.resumed).toHaveLength(0)
  })

  it('userQuestions 缺席 → 旧 approval 路径原样保留（记录 fallback + approval）', async () => {
    const { h, result } = await runAsk({
      userQuestions: null,
      approval: { request: async () => 'allowed-once' },
    })

    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.userQuestionRequests).toHaveLength(0)
    expect(h.approvalRequests).toHaveLength(1)
    const record = h.records[0]!.record
    expect(record.approval).toEqual({ outcome: 'allowed-once', chosen: 'session-auth-a' })
    expect(record.question).toEqual({
      outcome: 'unavailable',
      error: 'userQuestions service unavailable',
      fallback: 'approval',
    })
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(h.resumed[0]?.resumeSessionId).toBe('session-auth-a')
  })

  it('同名 + 同短 ID：label 唯一（次项退回完整 sessionId），每个 label 都映射回各自候选', async () => {
    const xEntry: PersistedEntry = {
      id: 'session-x-auth-a',
      cwd: ROOT,
      createdAt: NOW - 1000,
      events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], '登录修复'),
    }
    const yEntry: PersistedEntry = {
      id: 'session-y-auth-a',
      cwd: ROOT,
      createdAt: NOW - 2000,
      events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], '登录修复'),
    }
    const entries = [xEntry, yEntry]

    const first = await runAsk({
      persisted: entries,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 0)] })),
    })
    const firstItem = questionOf(first.h.userQuestionRequests[0]!)
    const firstLabels = (firstItem.options ?? []).map((option) => option.label)
    expect(firstLabels[0]).toBe('登录修复（auth-a）（推荐）')
    expect(new Set(firstLabels).size).toBe(firstLabels.length)
    const firstRecord = first.h.records[0]!.record
    const candidateIds = firstRecord.candidates.map((candidate) => candidate.sessionId)
    // record.candidates 保留 decide 的全部候选（含当前会话），但卡片选项里不含当前会话。
    expect(candidateIds.slice(0, 2)).toEqual(['session-x-auth-a', 'session-y-auth-a'])
    expect(candidateIds[2]).toBe('session-current')
    expect(firstLabels).toHaveLength(3)
    expect(firstLabels[1]).toBe(`登录修复（${candidateIds[1]}）`)
    expect(firstRecord.question?.chosen).toBe(candidateIds[0])
    expect(first.h.resumed[0]?.resumeSessionId).toBe(candidateIds[0])

    const second = await runAsk({
      persisted: entries,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 1)] })),
    })
    const secondRecord = second.h.records[0]!.record
    expect(secondRecord.candidates.map((candidate) => candidate.sessionId)).toEqual(candidateIds)
    expect(secondRecord.question?.chosen).toBe(candidateIds[1])
    expect(second.h.resumed[0]?.resumeSessionId).toBe(candidateIds[1])
    expect(new Set([firstRecord.question?.chosen, secondRecord.question?.chosen]).size).toBe(2)
  })

  it('当前会话不作为选项：选当前会话等于留在当前，由显式 stay 代表；推荐项永远是其它会话', async () => {
    const self = fakeSession(
      'session-current',
      ROOT,
      sessionEvents(NOW - 30_000, '修登录', ['src/auth/me.ts'], '当前会话'),
    )
    const h = install({
      persisted: two,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 0)] })),
      approval: { request: async () => 'allowed-once' },
    })
    const message = userMessage(ask)
    const result = await h.run(payload({ session: self }, [message]), { kind: 'enter', messages: [message] })

    const item = questionOf(h.userQuestionRequests[0]!)
    const labels = (item.options ?? []).map((option) => option.label)
    // 当前会话得分与 a、b 同为 50（命中 src/auth + 一小时内活动），lastActiveAt 最高、排候选第 1，
    // 但不出现在选项里；推荐项是第一个其它会话，直接提交=转交到它。
    expect(labels).toEqual(['登录修复（auth-a）（推荐）', '登录修复 2（auth-b）', '留在当前会话（不转交）'])
    expect(labels.slice(0, -1).some((label) => label.includes('当前会话'))).toBe(false)
    expect(labels.some((label) => label.includes('（urrent）'))).toBe(false)

    const record = h.records[0]!.record
    expect(record.candidates.map((candidate) => candidate.sessionId)).toEqual([
      'session-current',
      'session-auth-a',
      'session-auth-b',
    ])
    expect(record.question).toEqual({ outcome: 'answered', chosen: 'session-auth-a', selected: ['登录修复（auth-a）（推荐）'] })
    expect(record.attach).toEqual({ outcome: 'switched' })
    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.approvalRequests).toHaveLength(0)
    expect(h.resumed[0]?.resumeSessionId).toBe('session-auth-a')
  })

  it('3 个候选 → 3 候选 + 留在当前；record.candidates 保留 3 个；选第 3 个转到候选 3', async () => {
    const entryC: PersistedEntry = {
      id: 'session-auth-c',
      cwd: ROOT,
      createdAt: NOW - 3000,
      events: sessionEvents(NOW - 180_000, '修复登录', ['src/auth/session.ts'], '登录修复 3'),
    }
    const opened = await runAsk({
      persisted: [entryA, entryB, entryC],
      userQuestions: answering((item) => ({ selected: [labelAt(item, 2)] })),
    })

    const item = questionOf(opened.h.userQuestionRequests[0]!)
    expect(item.options?.map((option) => option.label)).toEqual([
      '登录修复（auth-a）（推荐）',
      '登录修复 2（auth-b）',
      '登录修复 3（auth-c）',
      '留在当前会话（不转交）',
    ])
    const record = opened.h.records[0]!.record
    expect(record.candidates.map((candidate) => candidate.sessionId)).toEqual([
      'session-auth-a',
      'session-auth-b',
      'session-auth-c',
    ])
    expect(record.question).toEqual({
      outcome: 'answered',
      chosen: 'session-auth-c',
      selected: ['登录修复 3（auth-c）'],
    })
    expect(opened.result).toEqual({ kind: 'enter', messages: [] })
    expect(opened.h.resumed[0]?.resumeSessionId).toBe('session-auth-c')
  })

  it('6 个候选：ask 只列前 3 个（decide 契约），record.candidates 同步截为 3 条', async () => {
    const entries: PersistedEntry[] = Array.from({ length: 6 }, (_, index) => ({
      id: `session-cand-${String(index + 1).padStart(3, '0')}`,
      cwd: ROOT,
      createdAt: NOW - 1000 - index,
      events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], `登录修复 ${index + 1}`),
    }))
    const opened = await runAsk({
      persisted: entries,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 0)] })),
    })

    const item = questionOf(opened.h.userQuestionRequests[0]!)
    const labels = (item.options ?? []).map((option) => option.label)
    expect(labels).toEqual([
      '登录修复 1（nd-001）（推荐）',
      '登录修复 2（nd-002）',
      '登录修复 3（nd-003）',
      '留在当前会话（不转交）',
    ])
    expect(labels.some((label) => label.includes('登录修复 4'))).toBe(false)

    const record = opened.h.records[0]!.record
    expect(record.candidates.map((candidate) => candidate.sessionId)).toEqual([
      'session-cand-001',
      'session-cand-002',
      'session-cand-003',
    ])
    expect(record.question?.chosen).toBe('session-cand-001')
  })

  it('custom 超过 200 字：记录截断为 200 字 + 省略号', async () => {
    const custom = 'x'.repeat(300)
    const { h, next, result } = await runAsk({
      userQuestions: answering(() => ({ selected: [], custom })),
    })

    expect(result).toBe(next)
    expect(h.resumed).toHaveLength(0)
    expect(h.records[0]?.record.question).toEqual({
      outcome: 'custom',
      custom: `${'x'.repeat(200)}…`,
    })
  })

  it('3 个同名且同短 ID：label 唯一，每个 label 都映射回各自候选', async () => {
    const ids = ['session-x-auth-a', 'session-y-auth-a', 'session-z-auth-a']
    const entries: PersistedEntry[] = ids.map((id) => ({
      id,
      cwd: ROOT,
      createdAt: NOW - 1000,
      events: sessionEvents(NOW - 60_000, '修复登录', ['src/auth/login.ts'], '登录修复'),
    }))

    const first = await runAsk({
      persisted: entries,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 0)] })),
    })
    const item = questionOf(first.h.userQuestionRequests[0]!)
    expect((item.options ?? []).map((option) => option.label)).toEqual([
      '登录修复（auth-a）（推荐）',
      '登录修复（session-y-auth-a）',
      '登录修复（session-z-auth-a）',
      '留在当前会话（不转交）',
    ])
    const record = first.h.records[0]!.record
    expect(record.candidates.slice(0, 3).map((candidate) => candidate.sessionId)).toEqual(ids)
    expect(record.question).toEqual({
      outcome: 'answered',
      chosen: ids[0],
      selected: ['登录修复（auth-a）（推荐）'],
    })
    expect(first.h.resumed[0]?.resumeSessionId).toBe(ids[0])

    const second = await runAsk({
      persisted: entries,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 1)] })),
    })
    expect(second.h.records[0]?.record.question?.chosen).toBe(ids[1])
    expect(second.h.resumed[0]?.resumeSessionId).toBe(ids[1])

    const third = await runAsk({
      persisted: entries,
      userQuestions: answering((item) => ({ selected: [labelAt(item, 2)] })),
    })
    expect(third.h.records[0]?.record.question?.chosen).toBe(ids[2])
    expect(third.h.resumed[0]?.resumeSessionId).toBe(ids[2])
  })

  it('selected 多选且同时带 custom：按首个命中 label 转交，selected 原样记录', async () => {
    const custom = '先别转'
    const { h, result } = await runAsk({
      userQuestions: answering((item) => ({
        selected: [labelAt(item, 1), labelAt(item, 0)],
        custom,
      })),
    })

    expect(result).toEqual({ kind: 'enter', messages: [] })
    expect(h.resumed[0]?.resumeSessionId).toBe('session-auth-b')
    const question = h.records[0]?.record.question
    expect(question).toEqual({
      outcome: 'answered',
      chosen: 'session-auth-b',
      selected: ['登录修复 2（auth-b）', '登录修复（auth-a）（推荐）'],
    })
    expect(question !== undefined && 'custom' in question).toBe(false)
  })

  it('selected 未命中且带 custom：按 custom 留当前，并保留原始 selected', async () => {
    const custom = '转到支付模块'
    const { h, next, result } = await runAsk({
      userQuestions: answering(() => ({ selected: ['不存在的候选（zzzzzz）'], custom })),
    })

    expect(result).toBe(next)
    expect(h.resumed).toHaveLength(0)
    expect(h.records[0]?.record.question).toEqual({
      outcome: 'custom',
      custom,
      selected: ['不存在的候选（zzzzzz）'],
    })
  })

  it('两次 run 独立：按调用序号返回不同答案，followup 不串会话', async () => {
    let calls = 0
    const userQuestions: UserQuestionsImpl = {
      ask: async (request) => {
        const item = questionOf(request)
        calls += 1
        return { answers: [{ id: item.id, selected: [labelAt(item, calls === 1 ? 0 : 1)] }] }
      },
    }
    const h = install({ persisted: two, userQuestions })
    const sourceA = fakeSession('session-source-a', ROOT)
    const sourceB = fakeSession('session-source-b', ROOT)
    const msgA = userMessage(ask)
    const msgB = userMessage(ask)
    const nextA = { kind: 'enter', messages: [msgA] }
    const nextB = { kind: 'enter', messages: [msgB] }

    const resultA = await h.run(payload({ session: sourceA }, [msgA]), nextA)
    const resultB = await h.run(payload({ session: sourceB }, [msgB]), nextB)

    expect(calls).toBe(2)
    expect(resultA).toEqual({ kind: 'enter', messages: [] })
    expect(resultB).toEqual({ kind: 'enter', messages: [] })
    expect(h.userQuestionRequests).toHaveLength(2)
    expect(h.records).toHaveLength(2)
    const recordA = h.records.find((item) => item.record.currentSessionId === 'session-source-a')!.record
    const recordB = h.records.find((item) => item.record.currentSessionId === 'session-source-b')!.record
    expect(recordA.question).toEqual({
      outcome: 'answered',
      chosen: 'session-auth-a',
      selected: ['登录修复（auth-a）（推荐）'],
    })
    expect(recordB.question).toEqual({
      outcome: 'answered',
      chosen: 'session-auth-b',
      selected: ['登录修复 2（auth-b）'],
    })
    expect(h.agentsById.get('session-auth-a')?.followups).toEqual([msgA])
    expect(h.agentsById.get('session-auth-b')?.followups).toEqual([msgB])
  })
})

// --------------------------------------------------------------------------
// record.candidates 始终最多 5 条（与卡片最多 5 个候选一致）
// --------------------------------------------------------------------------

describe('route record 候选截断', () => {
  it('new 决策写日志时只保留前 5 条候选', async () => {
    const old = NOW - 2 * 24 * 3600_000
    const entries: PersistedEntry[] = Array.from({ length: 6 }, (_, index) => ({
      id: `session-old-${String(index + 1).padStart(3, '0')}`,
      cwd: ROOT,
      createdAt: old - 1000 - index,
      events: sessionEvents(old, `旧任务 ${index + 1}`, [], `旧会话 ${index + 1}`),
    }))
    const h = install({ persisted: entries })
    const message = userMessage('一个完全无关的新话题')
    const next = { kind: 'enter' as const, messages: [message] }

    const result = await h.run(payload({ session: fakeSession('session-current', ROOT) }, [message]), next)

    expect(result).toBe(next)
    expect(h.userQuestionRequests).toHaveLength(0)
    const record = h.records[0]!.record
    expect(record.kind).toBe('new')
    expect(record.candidates).toHaveLength(5)
    expect(record.candidates.map((candidate) => candidate.sessionId)).toEqual([
      'session-old-001',
      'session-old-002',
      'session-old-003',
      'session-old-004',
      'session-old-005',
    ])
  })
})
