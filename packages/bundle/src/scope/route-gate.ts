import { delivery, history, publish } from './delivery.js'
/**
 * 路由判定：在 `agent/pre-step` 的每个回合第一步，对用户请求做一次同目录路由。
 *
 * 三件事，按设计 §4.4.2 / §4.4.3：
 * 1. **decide**：用 `route.decide` 判断 attach / new / ask；
 * 2. **durable 记录**：写一条 `plugin:superdsh/route` 事件（候选、分数、理由、结果）；
 * 3. **反问卡片**：`ask` 时优先用 `ctx.userQuestions.ask` 出一张单选卡片（候选 + 推荐 + 留在当前会话），
 *    用户选定后把请求交接给目标会话；问答通道不可用（服务缺席 / NO_PROVIDER / 异常）时降级
 *    `approval.request` 二选一。关闭卡片/中止回合按「留在当前会话」处理，不二次弹审批。
 *
 * 边界：判定失败、记录失败或反问服务缺席都不能拖垮回合——最差是留在当前会话继续。
 */

import { defaultAgentOptions, loadSessionModule } from '../framework.js'

import { asSession, collectCards, cwdOf, isSubagentSession } from './catalog.js'
import { log } from '../log.js'
import { namespaceOfSession } from './namespace.js'
import { decide, explain, type RouteDecision, type Scored } from './route.js'

export const ROUTE_RECORD_TYPE = 'plugin:superdsh/route'
export const ROUTE_APPROVAL_TOOL = 'superdsh_route'

const MAX_REQUEST_CHARS = 400

// 选择题（`userQuestions.ask`）的常量与契约类型：与模型工具 `ask_user_question` 走同一个
// `ctx.userQuestions.ask` 通道。推荐项放第一位并追加 `（推荐）` 后缀——Web 端
// `QuestionComposer` 用全角/半角正则识别它，显示「推荐」徽标并预选第一项。
const ROUTE_QUESTION_ID = 'route-target'
const ROUTE_QUESTION_HEADER = '路由确认'
const ROUTE_QUESTION_TEXT = '这条请求可能接续多个已有会话，无法自动确定。要转到哪个会话继续？'
const ROUTE_QUESTION_DETAIL =
  '选任一候选项会转到对应会话继续；选「留在当前会话（不转交）」、点「跳过」或关闭卡片，都按当前会话继续处理。'
const STAY_LABEL = '留在当前会话（不转交）'
const RECOMMENDED_SUFFIX = '（推荐）'
const MAX_QUESTION_OPTIONS = 5
const MAX_CUSTOM_CHARS = 200
const MAX_ERROR_CHARS = 200

export interface PreStepPayload {
  readonly agent?: unknown
  readonly messages?: readonly unknown[]
  readonly turn?: number
  readonly step?: number
  readonly signal?: AbortSignal
}

export interface ApprovalRequestLike {
  readonly agent: unknown
  readonly toolName: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
}

export interface ApprovalServiceLike {
  request(req: ApprovalRequestLike): Promise<string>
}

/** `userQuestions` 通道的结构子集：不 import 框架包，0.2.2 / 0.3.0 都能编译。 */
export interface AskUserQuestionOptionLike {
  readonly label: string
  readonly description?: string
}

export interface AskUserQuestionItemLike {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly AskUserQuestionOptionLike[]
  readonly multiSelect?: boolean
}

export interface AskUserQuestionAnswerItemLike {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export interface AskUserQuestionAnswerLike {
  readonly answers: readonly AskUserQuestionAnswerItemLike[]
}

export interface UserQuestionsServiceLike {
  ask(request: {
    readonly questions: readonly AskUserQuestionItemLike[]
    readonly agent?: unknown
    readonly signal?: AbortSignal
  }): Promise<AskUserQuestionAnswerLike>
}

interface AgentLike {
  readonly id: string
  readonly session?: unknown
  followup?: (message: unknown) => void
  whenIdle?: () => Promise<void>
}

export interface AgentsServiceLike {
  get?(id: string): unknown
  resume?(options: {
    resumeSessionId: string
    agentOptions?: Record<string, unknown>
    signal?: AbortSignal
  }): Promise<unknown>
}

interface SessionsServiceLike {
  flush?: (session: unknown) => Promise<unknown>
}

export interface RouteGateContext {
  on(
    event: 'agent/pre-step',
    listener: (payload: PreStepPayload, next: () => Promise<unknown>) => Promise<unknown>,
  ): void
  get?: (name: string) => unknown
}

export interface RouteCandidateRecord {
  readonly sessionId: string
  readonly score: number
  readonly because: readonly string[]
}

/** 选择题通道的问答结果：正常路径只写 `question`；回退旧审批时 `question` 与 `approval` 都写。 */
export interface RouteQuestionRecord {
  readonly outcome: 'answered' | 'stay' | 'custom' | 'cancelled' | 'failed' | 'unavailable'
  readonly chosen?: string
  readonly selected?: readonly string[]
  readonly custom?: string
  readonly fallback?: 'approval' | 'none'
  readonly error?: string
}

export interface RouteRecord {
  readonly version: 1
  readonly kind: 'attach' | 'new' | 'ask'
  readonly reason: string
  readonly request: string
  readonly currentSessionId: string
  readonly forwardedIds?: readonly string[]
  readonly target?: string
  readonly candidates: readonly RouteCandidateRecord[]
  readonly approval?: {
    readonly outcome: string
    readonly chosen?: string
    readonly error?: string
  }
  /** ask 的问答结果（多选项卡片）；`version` 仍是 1，旧记录没有该字段也兼容。 */
  readonly question?: RouteQuestionRecord
  /** attach 的落地结果：self=目标即当前会话；switched=已转交并完成；failed=转交失败退回当前会话；guarded=防递归跳过。 */
  readonly attach?: {
    readonly outcome: 'self' | 'switched' | 'failed' | 'guarded'
    readonly error?: string
  }
}

export type RouteRecordWriter = (session: unknown, record: RouteRecord) => Promise<void> | void

export interface RouteGateOptions {
  /** 换掉 durable 写入（测试用）。默认写 `plugin:superdsh/route`。 */
  readonly record?: RouteRecordWriter
  /** 注入时钟（测试用）。 */
  readonly now?: () => number
}

// --------------------------------------------------------------------------
// 请求文本
// --------------------------------------------------------------------------

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const typed = block as { type?: unknown; text?: unknown }
    if (typed.type === 'text' && typeof typed.text === 'string') parts.push(typed.text)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** 筛出用户本人发的消息（可转发给目标会话；运行时上下文注入不算）。 */
function userAuthoredMessages(messages: readonly unknown[] | undefined): unknown[] {
  if (!Array.isArray(messages)) return []
  const result: unknown[] = []
  for (const item of messages) {
    if (typeof item !== 'object' || item === null) continue
    const message = item as { role?: unknown; source?: unknown }
    if (message.role !== undefined && message.role !== 'user') continue
    const source = message.source as { kind?: unknown } | undefined
    if (typeof source === 'object' && source !== null) {
      if (typeof source.kind === 'string' && source.kind !== 'user') continue
    }
    result.push(item)
  }
  return result
}

/**
 * 从 pre-step 的待接纳消息里取用户请求文本。
 * 只认 `source.kind === 'user'`（或没标 source 的旧形状）；运行时上下文注入不算用户提问。
 */
export function requestFromMessages(messages: readonly unknown[] | undefined): string {
  const parts: string[] = []
  for (const item of userAuthoredMessages(messages)) {
    const text = blocksText((item as { content?: unknown }).content)
    if (text.length > 0) parts.push(text)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

// --------------------------------------------------------------------------
// 反问卡片文案
// --------------------------------------------------------------------------

function candidateLine(index: number, scored: Scored): string {
  const card = scored.card
  const name =
    card.title !== undefined && card.title.length > 0
      ? card.title
      : card.lastAsk || card.firstAsk || '（无提问记录）'
  const evidence = scored.because.length > 0 ? scored.because.join('；') : `得分 ${scored.score}`
  return `${index + 1}. ${card.sessionId} — ${name}（${evidence}）`
}

interface ApprovalCopy {
  readonly target?: string
  readonly reason: string
  readonly displayReason: { readonly en: string; readonly zh: string }
}

function buildApproval(decision: RouteDecision): ApprovalCopy {
  const top = decision.candidates[0]
  const target = top?.card.sessionId
  const zh = [
    '这个请求可能属于多个会话，无法自动确定接续哪个：',
    ...decision.candidates.map((scored, index) => `  ${candidateLine(index, scored)}`),
    '',
    target === undefined ? '没有可推荐的候选。' : `是否接续推荐会话 ${target}？选择拒绝将按「新开」处理。`,
  ].join('\n')
  const en = [
    'This request could belong to more than one session:',
    ...decision.candidates.map((scored, index) => `  ${candidateLine(index, scored)}`),
    '',
    target === undefined
      ? 'No candidate to recommend.'
      : `Continue the recommended session ${target}? Rejecting treats it as a new session.`,
  ].join('\n')

  return {
    ...(target === undefined ? {} : { target }),
    reason: `superdsh route: ambiguous among ${decision.candidates.length} candidate sessions`,
    displayReason: { en, zh },
  }
}

/** 选择题里的会话短名：优先标题，其次首末提问，折叠空白并截到 18 字（避免选项过长/换行）。 */
function candidateName(card: Scored['card']): string {
  const raw =
    card.title !== undefined && card.title.trim().length > 0
      ? card.title
      : card.lastAsk || card.firstAsk || '未命名会话'
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return '未命名会话'
  return flat.length > 18 ? `${flat.slice(0, 18)}…` : flat
}

interface RouteQuestion {
  readonly item: AskUserQuestionItemLike
  /** 最终 label → 候选：`selected` 回传的是 label 本身，必须用 Map 唯一映射，不能解析/前缀匹配。 */
  readonly byLabel: Map<string, Scored>
}

/**
 * 把路由候选构造成一张单选题：前 5 个候选 + 末项「留在当前会话（不转交）」。
 * 首项 label 追加 `（推荐）` 后缀（客户端据此显示徽标并预选）；label 里不写序号
 * （客户端单选自己加 `1.`/`2.`），同名 + 同短 ID 时退回完整 sessionId 保证唯一。
 */
function buildQuestion(decision: RouteDecision): RouteQuestion | null {
  const candidates = decision.candidates.slice(0, MAX_QUESTION_OPTIONS)
  if (candidates.length === 0) return null
  const byLabel = new Map<string, Scored>()
  const usedBases = new Set<string>()
  const options: AskUserQuestionOptionLike[] = []

  for (const [index, scored] of candidates.entries()) {
    const card = scored.card
    const name = candidateName(card)
    const shortId = card.sessionId.length > 8 ? card.sessionId.slice(-6) : card.sessionId
    let base = `${name}（${shortId}）`
    // 冲突（同名 + 同短 ID）时退回完整 sessionId；仍只保证 label 唯一，不依赖解析。
    if (usedBases.has(base)) base = `${name}（${card.sessionId}）`
    usedBases.add(base)
    // 后缀加在最终 label 上；byLabel 的 key 也必须用它——回传的是带后缀的原始 label。
    const label = index === 0 ? `${base}${RECOMMENDED_SUFFIX}` : base
    byLabel.set(label, scored)
    const evidence = scored.because.length > 0 ? scored.because.join('；') : `得分 ${scored.score}`
    options.push({ label, description: `${evidence} · 会话 ${card.sessionId}` })
  }
  options.push({ label: STAY_LABEL, description: '不切换会话，按当前会话继续处理。' })

  return {
    item: {
      id: ROUTE_QUESTION_ID,
      header: ROUTE_QUESTION_HEADER,
      question: ROUTE_QUESTION_TEXT,
      detail: ROUTE_QUESTION_DETAIL,
      options,
      multiSelect: false,
    },
    byLabel,
  }
}

/**
 * 路由选择题的纯构造函数（导出供测试/诊断；生产只经 `ask` 分支走 `userQuestions.ask`）。
 * 没有候选时返回 null —— 不发一张只有「留在当前会话」的怪卡。
 */
export function buildRouteQuestion(decision: RouteDecision): AskUserQuestionItemLike | null {
  return buildQuestion(decision)?.item ?? null
}

/** 把决定的候选压到前 5 条再落日志：记录要能一眼看完，不是完整转储。 */
function toRecord(
  decision: RouteDecision,
  info: {
    request: string
    currentSessionId: string
    approval?: RouteRecord['approval']
    question?: RouteRecord['question']
    attach?: RouteRecord['attach']
  },
): RouteRecord {
  const candidates = decision.candidates.slice(0, 5).map((scored) => ({
    sessionId: scored.card.sessionId,
    score: scored.score,
    because: [...scored.because],
  }))
  const request =
    info.request.length > MAX_REQUEST_CHARS ? `${info.request.slice(0, MAX_REQUEST_CHARS)}…` : info.request
  return {
    version: 1,
    kind: decision.kind,
    reason: decision.reason,
    request,
    currentSessionId: info.currentSessionId,
    ...(decision.kind === 'attach' ? { target: decision.target } : {}),
    candidates,
    ...(info.approval === undefined ? {} : { approval: info.approval }),
    ...(info.question === undefined ? {} : { question: info.question }),
    ...(info.attach === undefined ? {} : { attach: info.attach }),
  }
}

// --------------------------------------------------------------------------
// durable 写入
// --------------------------------------------------------------------------

let warnedMissing = false

async function defaultRecord(session: unknown, record: RouteRecord): Promise<void> {
  const mod = await loadSessionModule()
  const append = mod?.appendPluginRecord
  if (typeof append !== 'function') {
    if (!warnedMissing) {
      warnedMissing = true
      log(
        '[superdsh] route: durable record unavailable (resolve @deepseek-ai/dsh-session-store on 0.3.0, @deepseek-ai/dsh-session on 0.2.2); logging decisions only',
      )
    }
    return
  }
  append(session, ROUTE_RECORD_TYPE, record)
}

// --------------------------------------------------------------------------
// 主逻辑
// --------------------------------------------------------------------------

function approvalServiceOf(ctx: RouteGateContext): ApprovalServiceLike | null {
  // 只能走 ctx.get：Cordis 的 Context 代理在直接读未 inject 的服务属性时会抛
  // 「cannot get property "approval" without inject」。approval 是可选能力，
  // 我们不想把它写进 inject（缺了它 profile 就不该起不来）。
  let value: unknown
  try {
    value = ctx.get?.('approval')
  } catch {
    value = undefined
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as ApprovalServiceLike).request !== 'function'
  ) {
    return null
  }
  return value as ApprovalServiceLike
}

function userQuestionServiceOf(ctx: RouteGateContext): UserQuestionsServiceLike | null {
  // 与 approvalServiceOf 同理：可选能力只能走 ctx.get，不能直接读未 inject 的属性。
  let value: unknown
  try {
    value = ctx.get?.('userQuestions')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return null
  const service = value as Partial<UserQuestionsServiceLike>
  return typeof service.ask === 'function' ? (service as UserQuestionsServiceLike) : null
}

// --------------------------------------------------------------------------
// attach：把请求交给目标会话（resume + followup + flush）
// --------------------------------------------------------------------------

/**
 * 正在交接给目标会话的计数器：防止目标回合的 pre-step 再次触发 handoff 形成链。
 * 按目标计数而不是简单 Set：两个源会话并发交接同一目标时，先收尾的一方不能把另一方的守卫一起清掉。
 */
const handoffInProgress = new Map<string, number>()

function beginHandoff(targetId: string): void {
  handoffInProgress.set(targetId, (handoffInProgress.get(targetId) ?? 0) + 1)
}

function endHandoff(targetId: string): void {
  const remaining = (handoffInProgress.get(targetId) ?? 0) - 1
  if (remaining > 0) handoffInProgress.set(targetId, remaining)
  else handoffInProgress.delete(targetId)
}

function handoffInProgressFor(sessionId: string): boolean {
  return (handoffInProgress.get(sessionId) ?? 0) > 0
}

/**
 * 已被转交给目标会话的消息：目标回合的 pre-step 看到它们就跳过路由判定。
 *
 * 为什么按消息标记而不是只按目标会话 id 守卫：
 * - 同一目标可能被多个源会话并发交接，按 id 的守卫会互相覆盖；
 * - 目标会话自己也可能在这期间收到新消息，按 id 跳过会误伤它自己的正常路由；
 * - `whenIdle` 是可选能力，交接的 finally 可能早于目标 pre-step 执行（或 whenIdle 缺席），
 *   而消息标记不随 finally 清除，能兜住这个窗口。
 *
 * 识别以对象身份为主：inbox 按引用存储并按引用 claim，`agent/pre-step` 收到的就是转交时的原对象。
 * 另以 message id 兜底：消息被重建或克隆时对象身份会变，但 id 仍稳定（inbox 本就按 id 去重）。
 * id 兜底只在交接在途期间有意义，由 handoff 的 finally 清理；对象标记是弱引用，随消息自然回收。
 */
interface ForwardedTurn {
  readonly from: string
  readonly to: string
}

const forwardedMessages = new WeakMap<object, ForwardedTurn>()
const forwardedMessageIds = new Map<string, ForwardedTurn>()

function messageIdOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function markForwarded(message: unknown, turn: ForwardedTurn): void {
  if (typeof message !== 'object' || message === null) return
  forwardedMessages.set(message, turn)
  const id = messageIdOf(message)
  if (id !== undefined) forwardedMessageIds.set(id, turn)
}

function clearForwardedId(message: unknown): void {
  const id = messageIdOf(message)
  if (id !== undefined) forwardedMessageIds.delete(id)
}

/** 本步待接纳的消息是否来自一次转交；命中即返回它的来源与去向。 */
function forwardedTurnOf(messages: readonly unknown[] | undefined): ForwardedTurn | null {
  if (!Array.isArray(messages)) return null
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const byObject = forwardedMessages.get(message)
    if (byObject !== undefined) return byObject
    const id = messageIdOf(message)
    if (id === undefined) continue
    const byId = forwardedMessageIds.get(id)
    if (byId !== undefined) {
      forwardedMessageIds.delete(id)
      return byId
    }
  }
  return null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `UserQuestionError` 的 `code`（ASK_CANCELLED / ASK_ABORTED / NO_PROVIDER / …）。 */
function errorCodeOf(thrown: unknown): string | undefined {
  if (typeof thrown !== 'object' || thrown === null || !('code' in thrown)) return undefined
  const code = (thrown as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** 问答失败原因要进 durable 记录：截断，避免整段报错/堆栈塞进会话日志。 */
function briefError(thrown: unknown): string {
  const message = errorMessage(thrown)
  return message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message
}

function asAgent(value: unknown): AgentLike | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as { id?: unknown }
  if (typeof record.id !== 'string' || record.id.length === 0) return null
  return value as AgentLike
}

function agentsServiceOf(ctx: RouteGateContext): AgentsServiceLike | null {
  let value: unknown
  try {
    value = ctx.get?.('agents')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as AgentsServiceLike
  if (typeof candidate.get !== 'function' && typeof candidate.resume !== 'function') return null
  return candidate
}

function sessionsServiceOf(ctx: RouteGateContext): SessionsServiceLike | null {
  let value: unknown
  try {
    value = ctx.get?.('sessions')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return null
  return value as SessionsServiceLike
}

async function resolveTargetAgent(
  ctx: RouteGateContext,
  targetId: string,
  signal: AbortSignal | undefined,
): Promise<AgentLike> {
  // Desktop owns preset installation, tools, single-flight startup and session
  // ownership. Do not fall back to a bare agent after a controller rejection.
  let controller: { resolveAgent?(id: string): Promise<{ agent?: unknown; error?: unknown }> } | undefined
  try { controller = ctx.get?.('sessionController') as typeof controller } catch { /* headless */ }
  if (controller?.resolveAgent) {
    signal?.throwIfAborted()
    const resolved = await controller.resolveAgent(targetId)
    signal?.throwIfAborted()
    const target = asAgent(resolved.agent)
    if (!target || target.id !== targetId || resolved.error) throw new Error('session controller could not open target')
    return target
  }
  const agents = agentsServiceOf(ctx)
  if (agents === null) throw new Error('agents service unavailable')
  const live = asAgent(agents.get?.(targetId))
  if (live !== null) return live
  if (typeof agents.resume !== 'function') throw new Error('agents.resume unavailable')

  const agentOptions = defaultAgentOptions(ctx)
  const handle = await agents.resume({
    resumeSessionId: targetId,
    ...(agentOptions === null ? {} : { agentOptions }),
    ...(signal === undefined ? {} : { signal }),
  })
  const agent = asAgent((handle as { agent?: unknown } | null)?.agent)
  if (agent === null) throw new Error(`agents.resume("${targetId}") returned no agent`)
  return agent
}

interface HandoffResult {
  readonly result?: ReturnType<typeof delivery>
  readonly outcome: 'self' | 'switched' | 'failed' | 'guarded'
  readonly error?: string
}

/**
 * 把用户消息转交给目标会话：
 * 1. 目标会话活着就复用，否则 `agents.resume()`（agent factory）恢复；
 * 2. `followup()` 投递原始用户消息并启动目标回合；
 * 3. 等目标回合空闲并 flush 它的会话日志（否则 headless 进程退出会丢尾巴）；
 * 4. 调用方据此让**当前**回合静默结束（不再调模型）。
 * 只有尚未投递时才能退回当前会话执行。
 */
async function handoff(
  ctx: RouteGateContext,
  currentSessionId: string,
  targetId: string,
  messages: readonly unknown[],
  signal: AbortSignal | undefined,
): Promise<HandoffResult> {
  if (targetId === currentSessionId) return { outcome: 'self' }
  if (handoffInProgressFor(currentSessionId)) return { outcome: 'guarded' }

  const forwardable = userAuthoredMessages(messages)
  if (forwardable.length === 0) return { outcome: 'failed', error: 'no user message to forward' }

  let target: AgentLike
  try {
    target = await resolveTargetAgent(ctx, targetId, signal)
  } catch (error) {
    return { outcome: 'failed', error: errorMessage(error) }
  }
  if (typeof target.followup !== 'function') {
    return { outcome: 'failed', error: 'target agent cannot accept followup' }
  }

  let offset: number | undefined
  try { offset = history(target.session).length } catch { log('[superdsh] cannot snapshot target') }
  let accepted = false
  beginHandoff(targetId)
  try {
    for (const message of forwardable) {
      // 先登记再投递：目标回合的 pre-step 可能就在 followup 内（或紧随其后）发生。
      markForwarded(message, { from: currentSessionId, to: targetId })
      target.followup(message)
      accepted = true
    }
    if (typeof target.whenIdle === 'function') await target.whenIdle()
    const sessions = sessionsServiceOf(ctx)
    if (sessions !== null) {
      try {
        await sessions.flush?.(target.session)
      } catch {
        // flush 失败不把已完成的转交判成失败
      }
    }
    // Publication failures must never re-execute a delivered request.
    try {
      const id = (forwardable[0] as { id?: unknown }).id
      const result = offset === undefined ? undefined : delivery(history(target.session).slice(offset), id)
      if (result) return { outcome: 'switched', result }
    } catch { log('[superdsh] cannot read delivered turn') }
    return { outcome: 'switched' }
  } catch (error) {
    // A failed wait must not re-run an already accepted task in A.
    return { outcome: accepted ? 'switched' : 'failed', error: errorMessage(error) }
  } finally {
    // 对象标记（WeakMap）保留到消息被处理，覆盖 whenIdle 缺席/提前返回的窗口；id 兜底只在交接在途需要。
    for (const message of forwardable) clearForwardedId(message)
    endHandoff(targetId)
  }
}

type AskResult =
  | { readonly action: 'handoff'; readonly target: string; readonly record: RouteQuestionRecord }
  | { readonly action: 'stay'; readonly record: RouteQuestionRecord }
  | { readonly action: 'failed'; readonly record: RouteQuestionRecord }

/**
 * 用一张单选卡片问用户「这次接续哪个会话」。
 *
 * 结果映射（按 `byLabel` 查表，不解析 label）：
 * - `selected` 命中候选 label → handoff 到该候选；
 * - 选「留在当前会话」/ 跳过（selected 为空）/ 自定义文本 / 未知 label → 留在当前，不回退；
 * - 关闭卡片（ASK_CANCELLED）/ 回合中止（ASK_ABORTED）→ 留在当前且**不**回退 approval
 *   （否则关掉卡片又弹审批卡，体验很差；取消本身就是「先不决定」）；
 * - 无 answerer（NO_PROVIDER）/ 其它异常 → failed，由调用方降级旧 approval 卡。
 */
async function askRouteTarget(
  service: UserQuestionsServiceLike,
  payload: PreStepPayload,
  decision: RouteDecision,
): Promise<AskResult> {
  const built = buildQuestion(decision)
  if (built === null) {
    // 防御：decide 的 ask 至少 2 个候选；万一为空也不发只有「留在当前」的卡。
    return { action: 'stay', record: { outcome: 'unavailable', error: 'no route candidate to ask' } }
  }
  const { item, byLabel } = built
  try {
    const answer = await service.ask({
      questions: [item],
      ...(payload.agent === undefined ? {} : { agent: payload.agent }),
      ...(payload.signal === undefined ? {} : { signal: payload.signal }),
    })
    const entry = answer.answers.find((candidate) => candidate.id === item.id) ?? answer.answers[0]
    const selected = entry?.selected ?? []
    const custom = entry?.custom
    const picked = selected
      .map((label) => byLabel.get(label))
      .find((candidate): candidate is Scored => candidate !== undefined)
    if (picked !== undefined) {
      const chosen = picked.card.sessionId
      return { action: 'handoff', target: chosen, record: { outcome: 'answered', chosen, selected: [...selected] } }
    }
    if (custom !== undefined && custom.trim().length > 0) {
      return {
        action: 'stay',
        record: {
          outcome: 'custom',
          custom: custom.length > MAX_CUSTOM_CHARS ? `${custom.slice(0, MAX_CUSTOM_CHARS)}…` : custom,
          ...(selected.length > 0 ? { selected: [...selected] } : {}),
        },
      }
    }
    return { action: 'stay', record: { outcome: 'stay', ...(selected.length > 0 ? { selected: [...selected] } : {}) } }
  } catch (thrown) {
    const code = errorCodeOf(thrown)
    if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED') {
      return { action: 'stay', record: { outcome: 'cancelled', error: code } }
    }
    return { action: 'failed', record: { outcome: 'failed', error: briefError(thrown) } }
  }
}

async function observeRoute(
  ctx: RouteGateContext,
  payload: PreStepPayload,
  options: RouteGateOptions,
): Promise<boolean> {
  if (payload.step !== 1) return false
  if (payload.agent === undefined || payload.agent === null) return false

  // 目标会话正在接收转交给它的消息：源会话已经完成交接并写了 route 记录，
  // 这里不再 decide / 弹审批 / 二次交接，也不重复写记录（schema 与 attach/ask/new 语义保持不变）。
  const forwarded = forwardedTurnOf(payload.messages)
  if (forwarded !== null) {
    log(`[superdsh] route: skipped forwarded turn (${forwarded.from} → ${forwarded.to})`)
    return false
  }

  const session = asSession((payload.agent as { session?: unknown }).session)
  if (session === null) return false
  if (isSubagentSession(session)) return false

  const namespace = namespaceOfSession(cwdOf(session))
  if (namespace === null) return false

  const request = requestFromMessages(payload.messages)
  if (request.length === 0) return false

  const now = options.now?.() ?? Date.now()
  const cards = await collectCards(ctx, session, namespace, payload.signal)
  const decision = decide(cards, request, { now })

  let approval: RouteRecord['approval']
  let question: RouteRecord['question']
  let attachResult: RouteRecord['attach']
  let handoffDone = false
  let forwardedIds: string[] = []

  const attemptHandoff = async (targetId: string): Promise<void> => {
    const result = await handoff(ctx, session.id, targetId, payload.messages ?? [], payload.signal)
    attachResult = {
      outcome: result.outcome,
      ...(result.error === undefined ? {} : { error: result.error }),
    }
    if (result.outcome === 'switched') {
      handoffDone = true
      if (result.result && payload.turn !== undefined) {
        try {
          const originals = userAuthoredMessages(payload.messages)
          publish(session, targetId, payload.turn, 1, result.result, originals)
          forwardedIds = originals.map(messageIdOf).filter((id): id is string => !!id)
        }
        catch (error) { log('[superdsh] delivery failed: ' + errorMessage(error)) }
      }
    }
  }

  if (decision.kind === 'ask') {
    // 当前会话不作为选项：它出现在候选里时选它等于「留在当前」（handoff 为 self），
    // 与显式的「留在当前会话（不转交）」重复；过滤后推荐项一定是可转交的其它会话，
    // 保证「直接提交 = 按推荐转交；留在当前需点 stay/跳过/关闭」的语义。
    // 只影响卡片选项；record.candidates 仍保留 decide 的全部候选，fallback approval 文案不变。
    const questionDecision: RouteDecision = {
      ...decision,
      candidates: decision.candidates.filter((candidate) => candidate.card.sessionId !== session.id),
    }
    const questionService = userQuestionServiceOf(ctx)
    let asked: AskResult
    if (questionService !== null) {
      asked = await askRouteTarget(questionService, payload, questionDecision)
    } else {
      asked = { action: 'failed', record: { outcome: 'unavailable', error: 'userQuestions service unavailable' } }
    }

    if (asked.action === 'handoff') {
      question = asked.record
      await attemptHandoff(asked.target)
    } else if (asked.action === 'stay') {
      question = asked.record
    } else {
      // 问答通道不可用（服务缺席 / NO_PROVIDER / 其它异常）：退回旧 approval 二选一。
      // 关闭卡片与用户中止已按「留在当前」处理，不会走到这里（避免关了又问）。
      const copy = buildApproval(decision)
      const service = approvalServiceOf(ctx)
      let outcome = 'unavailable'
      let approvalError: string | undefined

      if (service !== null) {
        try {
          outcome = await service.request({
            agent: payload.agent,
            toolName: ROUTE_APPROVAL_TOOL,
            reason: copy.reason,
            displayReason: copy.displayReason,
            ...(payload.signal === undefined ? {} : { signal: payload.signal }),
          })
        } catch (thrown) {
          approvalError = errorMessage(thrown)
        }
      } else {
        approvalError = 'approval service unavailable'
      }

      const chosen = outcome === 'allowed-once' ? copy.target : undefined
      approval = {
        outcome,
        ...(chosen === undefined ? {} : { chosen }),
        ...(approvalError === undefined ? {} : { error: approvalError }),
      }
      question = { ...asked.record, fallback: service === null ? 'none' : 'approval' }
      if (chosen !== undefined) await attemptHandoff(chosen)
    }
  } else if (decision.kind === 'attach') {
    await attemptHandoff(decision.target)
  }

  const record = toRecord(decision, {
    request,
    currentSessionId: session.id,
    ...(approval === undefined ? {} : { approval }),
    ...(question === undefined ? {} : { question }),
    ...(attachResult === undefined ? {} : { attach: attachResult }),
  })

  const writer = options.record ?? defaultRecord
  try {
    await writer(session, forwardedIds.length ? { ...record, forwardedIds } : record)
  } catch (error) {
    const message = errorMessage(error)
    log(`[superdsh] route: durable record failed (${message})`)
  }

  const target = decision.kind === 'attach' ? ` → ${decision.target}` : ''
  const questionText =
    question === undefined
      ? ''
      : ` · question=${question.outcome}${question.chosen === undefined ? '' : `(${question.chosen})`}${
          question.error === undefined ? '' : `(${question.error})`
        }${question.fallback === undefined ? '' : ` → fallback=${question.fallback}`}`
  const approvalText = approval === undefined ? '' : ` · approval=${approval.outcome}`
  const attachText =
    attachResult === undefined
      ? ''
      : ` · attach=${attachResult.outcome}${attachResult.error === undefined ? '' : `(${attachResult.error})`}`
  log(
    `[superdsh] route: ${decision.kind}${target} · ${explain(decision)} · candidates=${cards.length}${questionText}${approvalText}${attachText}`,
  )
  return handoffDone
}

export function applyRouteGate(ctx: RouteGateContext, options: RouteGateOptions = {}): void {
  // Presets install time-context with prepend during agent setup. Wrap the
  // completed chain after setup, including agents already live during HMR.
  // Provide file guidance only for the receiving session, never change the user's text.
  try {
    const prompt = ctx.get?.('systemPrompt') as {
      section(spec: { name: string; order: number; text: (input: {scope?: {session?: {id?: string}}}) => string }): unknown
    } | undefined
    prompt?.section({
      name: 'superdsh:handoff-files', order: 1201,
      text: ({scope}) => {
        const id = scope?.session?.id
        return id && handoffInProgressFor(id)
          ? 'For delegated file tasks prefer built-in read and write when available. For a new report, write creates missing parent directories. Do not run a shell just to create the parent. Report the actual output path only after successful writing. Respect permissions and report failures.'
          : ''
      },
    })
  } catch { log('[superdsh] file guidance unavailable') }
  const switched = new WeakSet<object>()
  type Hooks = { on(event: string, fn: (...args: any[]) => unknown, options?: { prepend: boolean }): () => void }
  const installed = new WeakMap<object, () => void>()
  const removers = new Set<() => void>()
  const runtime = ctx as unknown as Hooks & { effect?: (setup: () => () => void) => void }
  runtime.effect?.(() => () => { for (const dispose of removers) dispose() })
  runtime.on('agent/disposed', ({ agent }) => {
    const dispose = installed.get(agent)
    if (dispose) { removers.delete(dispose); installed.delete(agent); dispose() }
  })
  const wrap = (agent: { ctx?: Hooks }) => {
    if (!agent.ctx || installed.has(agent)) return
    const dispose = agent.ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => Promise<any>) => {
      const decision = await next()
      if (payload.agent !== agent || !switched.delete(payload)) return decision
      return { ...decision, messages: [] }
    }, { prepend: true })
    installed.set(agent, dispose)
    removers.add(dispose)
  }
  runtime.on('agent/created', ({ agent }) => { wrap(agent) })
  const agents = ctx.get?.('agents') as { list?: () => Parameters<typeof wrap>[0][] } | undefined
  for (const agent of agents?.list?.() ?? []) wrap(agent)
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const kind = typeof decision === 'object' && decision !== null ? (decision as { kind?: unknown }).kind : undefined
      if (kind !== 'reject') {
        const handoffDone = await observeRoute(ctx, payload, options)
        // 消息已转交给目标会话：当前回合没有要处理的消息，按 completed 静默收尾（不调模型）。
        if (handoffDone && typeof decision === 'object' && decision !== null) {
          switched.add(payload)
          return { ...(decision as Record<string, unknown>), messages: [] }
        }
      }
    } catch (error) {
      const message = errorMessage(error)
      log(`[superdsh] route: skipped (${message})`)
    }
    return decision
  })
  log('[superdsh] route gate active')
}
