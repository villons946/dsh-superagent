/**
 * 引用与 subagent 汇聚（P4 §4.4.4）：
 *
 * - `card`：只把目标会话的工作卡（不是历史）注入当前会话（作为工具结果），并落
 *   `plugin:superdsh/reference` 留痕；
 * - `digest`：起一个 `spawn` 子代理，把目标会话的卡片 + 最近对话摘录交给它，
 *   子代理只返回结论，父会话只拿到结论——**汇聚的是结论，不是历史**；
 * - 两种模式都会在**当前会话**记一条 durable 引用痕迹（目标、模式、是否跨目录、子代理 id）。
 *
 * 引用可以跨目录（读别的目录允许）；只读目标会话，不修改它。
 */

import { loadSessionModule } from '../framework.js'
import { log } from '../log.js'
import type { WorkCard } from '../scope/card.js'
import { projectCard } from '../scope/card.js'
import { toMinimalEvents } from '../scope/catalog.js'
import { namespaceOfSession, type Namespace } from '../scope/namespace.js'

export const REFERENCE_RECORD_TYPE = 'plugin:superdsh/reference'
export const DIGEST_CHILD_MARKER = 'superdsh-digest-child'

export type ReferenceMode = 'card' | 'digest'

export interface ReferenceInput {
  readonly currentSession: unknown
  readonly currentCwd?: string
  readonly targetSessionId: string
  readonly mode?: ReferenceMode
  readonly question?: string
  readonly agent?: unknown
  readonly signal?: AbortSignal
}

export interface ReferenceDeps {
  /** 测试注入：通常调用 `appendPluginRecord(session, type, data)`。 */
  readonly record?: (session: unknown, type: string, data: unknown) => void | Promise<void>
}

export interface ReferenceContext {
  get?: (name: string) => unknown
}

export interface ReferenceResult {
  readonly mode: ReferenceMode
  readonly sessionId: string
  readonly namespace: { readonly key: string; readonly root: string }
  readonly crossNamespace: boolean
  readonly recorded: boolean
  readonly title?: string
  readonly firstAsk?: string
  readonly lastAsk?: string
  readonly hotPaths?: readonly { readonly dir: string; readonly hits: number }[]
  readonly state?: string
  readonly lastActiveAt?: number
  readonly conclusion?: string
  readonly question?: string
  readonly subagentId?: string
  readonly stopReason?: string
}

interface TargetSnapshot {
  readonly header: { cwd?: string; origin?: string }
  readonly events: readonly unknown[]
}

interface PersistenceLike {
  open?: (id: string, access: 'read', options?: { signal?: AbortSignal }) => Promise<unknown>
}

interface SessionsLike {
  get?: (id: string) => unknown
}

interface ActivationLike {
  readonly childId?: string
  readonly result?: Promise<{
    readonly output?: unknown
    readonly stopReason?: unknown
    readonly diagnostic?: unknown
  }>
  dispose?: () => Promise<void>
}

interface SubagentsLike {
  startActivation?: (spec: Record<string, unknown>) => Promise<unknown>
}

function serviceOf(ctx: ReferenceContext, name: string): unknown {
  let value: unknown
  try {
    value = ctx.get?.(name)
  } catch {
    value = undefined
  }
  return value
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readTarget(ctx: ReferenceContext, id: string): Promise<TargetSnapshot> {
  const sessions = serviceOf(ctx, 'sessions') as SessionsLike | null
  if (sessions !== null && typeof sessions === 'object' && typeof sessions.get === 'function') {
    let live: unknown
    try {
      live = sessions.get(id)
    } catch {
      live = undefined
    }
    if (typeof live === 'object' && live !== null) {
      const record = live as {
        header?: { cwd?: string; origin?: string }
        snapshotEvents?: () => readonly unknown[]
        ownEvents?: () => readonly unknown[]
      }
      let events: readonly unknown[] = []
      try {
        if (typeof record.snapshotEvents === 'function') events = record.snapshotEvents()
        else if (typeof record.ownEvents === 'function') events = record.ownEvents()
      } catch {
        events = []
      }
      return { header: record.header ?? {}, events }
    }
  }

  const persistence = serviceOf(ctx, 'sessionPersistence') as PersistenceLike | null
  if (persistence === null || typeof persistence !== 'object' || typeof persistence.open !== 'function') {
    throw new Error(`reference: session "${id}" is not live and sessionPersistence is unavailable`)
  }
  const handle = await persistence.open(id, 'read')
  if (typeof handle !== 'object' || handle === null) throw new Error(`reference: cannot open session "${id}"`)
  const reader = handle as {
    header?: { cwd?: string; origin?: string }
    read?: () => Promise<unknown>
    close?: () => Promise<void>
  }
  try {
    const result = typeof reader.read === 'function' ? await reader.read() : undefined
    let events: readonly unknown[] = []
    if (Array.isArray(result)) events = result
    else if (typeof result === 'object' && result !== null) {
      const raw = (result as { events?: unknown }).events
      if (Array.isArray(raw)) events = raw
    }
    return { header: reader.header ?? {}, events }
  } finally {
    if (typeof reader.close === 'function') {
      try {
        await reader.close()
      } catch {
        // 关闭失败不影响已读到的数据
      }
    }
  }
}

function textOfBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const typed = block as { type?: unknown; text?: unknown }
    if (typed.type === 'text' && typeof typed.text === 'string') parts.push(typed.text)
  }
  return parts.join('\n').trim()
}

function messageText(data: unknown): { role: 'user' | 'assistant'; text: string } | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as {
    source?: { kind?: unknown }
    message?: { content?: unknown }
    content?: unknown
  }
  const hasUserText =
    record.source === undefined || (typeof record.source === 'object' && record.source !== null && record.source.kind === 'user')
  const text = hasUserText ? textOfBlocks(record.content) : ''
  if (text.length > 0) return { role: 'user', text }
  return null
}

/** 把会话事件压成一段有界的对话摘录（给 digest 子代理看，不进入父会话历史）。 */
export function renderTranscript(
  events: readonly unknown[],
  options: { readonly maxEvents?: number; readonly maxChars?: number } = {},
): string {
  const maxEvents = options.maxEvents ?? 80
  const maxChars = options.maxChars ?? 6000
  const selected = events.slice(-maxEvents)
  const lines: string[] = []

  for (let index = selected.length - 1; index >= 0; index -= 1) {
    const event = selected[index] as { type?: unknown; data?: unknown } | null
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'user/message') {
      const message = messageText(event.data)
      if (message !== null) lines.push(`用户：${message.text}`)
    } else if (event.type === 'assistant/message') {
      const data = event.data as { message?: { content?: unknown } } | undefined
      const text = textOfBlocks(data?.message?.content)
      if (text.length > 0) lines.push(`助手：${text}`)
    } else if (event.type === 'tool/call') {
      const data = event.data as { name?: unknown; arguments?: unknown } | undefined
      const name = typeof data?.name === 'string' ? data.name : 'tool'
      const args = typeof data?.arguments === 'string' ? data.arguments : JSON.stringify(data?.arguments ?? {})
      lines.push(`[工具调用] ${name}: ${args.slice(0, 160)}`)
    }
  }
  lines.reverse()
  const text = lines.join('\n').trim()
  if (text.length <= maxChars) return text
  return `…${text.slice(-maxChars)}`
}

export interface DigestPromptInput {
  readonly targetSessionId: string
  readonly namespace: Namespace
  readonly card: WorkCard
  readonly transcript: string
  readonly question: string
}

export function buildDigestPrompt(input: DigestPromptInput): string {
  const { card } = input
  const hotPaths = card.hotPaths.length === 0 ? '（无）' : card.hotPaths.map((p) => `${p.dir}(${p.hits})`).join('、')
  return [
    DIGEST_CHILD_MARKER,
    '你是 superdsh 的引用汇聚子代理：只阅读下面的目标会话卡片与最近对话摘录，回答调用方的问题。',
    '只返回简短结论（要点式）；不要复述整段历史，也不要执行改动。',
    '',
    `目标会话：${input.targetSessionId}`,
    `目录命名空间：${input.namespace.key}（${input.namespace.root}）`,
    `标题：${card.title !== undefined && card.title.length > 0 ? card.title : '（无）'}`,
    `首问：${card.firstAsk.length > 0 ? card.firstAsk : '（无）'}`,
    `最近提问：${card.lastAsk.length > 0 ? card.lastAsk : '（无）'}`,
    `热点目录：${hotPaths}`,
    '',
    '最近对话摘录：',
    input.transcript.length > 0 ? input.transcript : '（无）',
    '',
    `调用方的问题：${input.question}`,
  ].join('\n')
}

async function appendTrace(
  session: unknown,
  data: Record<string, unknown>,
  deps: ReferenceDeps,
): Promise<boolean> {
  if (session === undefined || session === null) return false
  try {
    if (deps.record !== undefined) {
      await deps.record(session, REFERENCE_RECORD_TYPE, data)
      return true
    }
    const mod = await loadSessionModule()
    if (typeof mod?.appendPluginRecord !== 'function') {
      log('[superdsh] reference: durable trace unavailable (resolve @deepseek-ai/dsh-session-store on 0.3.0, @deepseek-ai/dsh-session on 0.2.2)')
      return false
    }
    mod.appendPluginRecord(session, REFERENCE_RECORD_TYPE, data)
    return true
  } catch (error) {
    log(`[superdsh] reference: durable trace failed (${errorMessage(error)})`)
    return false
  }
}

/**
 * 引用另一个会话：`card` 只取卡片，`digest` 用子代理取结论。
 * 两种模式都在当前会话写 `plugin:superdsh/reference` 留痕。
 */
export async function referenceSession(
  ctx: ReferenceContext,
  input: ReferenceInput,
  deps: ReferenceDeps = {},
): Promise<ReferenceResult> {
  const targetId = typeof input.targetSessionId === 'string' ? input.targetSessionId.trim() : ''
  if (targetId.length === 0) throw new Error('reference: sessionId is required')
  const mode: ReferenceMode = input.mode ?? 'card'
  if (mode !== 'card' && mode !== 'digest') throw new Error('reference: mode must be card or digest')
  const question = typeof input.question === 'string' && input.question.trim().length > 0 ? input.question.trim() : undefined

  const target = await readTarget(ctx, targetId)
  const cwd = typeof target.header.cwd === 'string' && target.header.cwd.length > 0 ? target.header.cwd : undefined
  if (cwd === undefined) throw new Error(`reference: session "${targetId}" has no working directory (header.cwd)`)
  const targetNamespace = namespaceOfSession(cwd)
  if (targetNamespace === null) throw new Error(`reference: session "${targetId}" has an invalid working directory`)

  const currentNamespace = input.currentCwd === undefined ? null : namespaceOfSession(input.currentCwd)
  const crossNamespace = currentNamespace === null || currentNamespace.key !== targetNamespace.key
  const card = projectCard(toMinimalEvents(target.events), { sessionId: targetId, namespace: targetNamespace })

  const baseTrace = {
    version: 1,
    targetSessionId: targetId,
    targetNamespace: targetNamespace.key,
    crossNamespace,
    mode,
    ...(question === undefined ? {} : { question }),
    createdAt: Date.now(),
  }

  if (mode === 'card') {
    const recorded = await appendTrace(input.currentSession, baseTrace, deps)
    return {
      mode,
      sessionId: targetId,
      namespace: { key: targetNamespace.key, root: targetNamespace.root },
      crossNamespace,
      recorded,
      title: card.title ?? '',
      firstAsk: card.firstAsk,
      lastAsk: card.lastAsk,
      hotPaths: card.hotPaths.map((p) => ({ dir: p.dir, hits: p.hits })),
      state: card.state,
      lastActiveAt: card.lastActiveAt,
    }
  }

  // digest：子代理只带结论回来
  const subagents = serviceOf(ctx, 'subagents') as SubagentsLike | null
  if (subagents === null || typeof subagents !== 'object' || typeof subagents.startActivation !== 'function') {
    const error = 'reference: subagents service unavailable'
    await appendTrace(input.currentSession, { ...baseTrace, error }, deps)
    throw new Error(error)
  }
  if (input.agent === undefined || input.agent === null) {
    const error = 'reference: digest requires the current live agent'
    await appendTrace(input.currentSession, { ...baseTrace, error }, deps)
    throw new Error(error)
  }

  const effectiveQuestion = question ?? '这个会话在做什么？当前结论和待办是什么？'
  const prompt = buildDigestPrompt({
    targetSessionId: targetId,
    namespace: targetNamespace,
    card,
    transcript: renderTranscript(target.events),
    question: effectiveQuestion,
  })

  let activation: ActivationLike | null = null
  let conclusion = ''
  let stopReason = ''
  try {
    const signal = input.signal ?? new AbortController().signal
    const started = await subagents.startActivation({
      provider: 'spawn',
      label: `reference ${targetId.slice(0, 24)}`,
      parent: input.agent,
      prompt: [{ type: 'text', text: prompt }],
      signal,
      delivery: 'caller',
    })
    if (typeof started !== 'object' || started === null) throw new Error('subagents.startActivation returned no activation')
    activation = started as ActivationLike
    const result = await activation.result
    if (result === undefined || result === null) throw new Error('subagent returned no result')
    conclusion = textOfBlocks(result.output)
    stopReason = typeof result.stopReason === 'string' ? result.stopReason : ''
    if (conclusion.length === 0) {
      const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic.length > 0 ? `: ${result.diagnostic}` : ''
      throw new Error(`subagent returned no conclusion (${stopReason || 'unknown'})${diagnostic}`)
    }
  } catch (error) {
    const message = errorMessage(error)
    await appendTrace(
      input.currentSession,
      { ...baseTrace, ...(activation?.childId === undefined ? {} : { subagentId: activation.childId }), error: message },
      deps,
    )
    throw new Error(`reference: digest failed: ${message}`)
  } finally {
    if (activation !== null && typeof activation.dispose === 'function') {
      try {
        await activation.dispose()
      } catch {
        // 释放失败不影响结论
      }
    }
  }

  const trace = {
    ...baseTrace,
    question: effectiveQuestion,
    ...(activation?.childId === undefined ? {} : { subagentId: activation.childId }),
    stopReason,
  }
  const recorded = await appendTrace(input.currentSession, trace, deps)
  return {
    mode,
    sessionId: targetId,
    namespace: { key: targetNamespace.key, root: targetNamespace.root },
    crossNamespace,
    recorded,
    conclusion,
    question: effectiveQuestion,
    ...(activation?.childId === undefined ? {} : { subagentId: activation.childId }),
    stopReason,
  }
}
