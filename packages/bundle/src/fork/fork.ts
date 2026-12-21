/**
 * forkSession：复制会话前缀 + 独立工作目录，写 FORK.md，在新会话里落
 * `plugin:superdsh/fork` 事件，然后把子会话 flush 落盘并释放内存里的 agent。
 *
 * 运行时没有静态依赖框架包：构建 seed 用动态解析到的 `buildForkSeed`，
 * 写事件用同源的 `appendPluginRecord`；两步都允许测试注入替代实现。
 */

import { randomUUID } from 'node:crypto'

import { defaultAgentOptions, loadSessionModule } from '../framework.js'
import { log } from '../log.js'
import {
  prepareWorkspace,
  removeWorkspace,
  writeForkMd,
  type CopyMode,
} from './workspace.js'

export const FORK_RECORD_TYPE = 'plugin:superdsh/fork'

export interface ForkSpec {
  /** 源会话 id（可以是活会话或已落盘的持久化会话）。 */
  readonly fromSession: string
  /** fork 点（源日志的 inclusive seq）；省略 = 最近一个 turn/end。 */
  readonly atSeq?: number
  /** 工作目录复制方式；省略 = git 用 worktree、普通目录用过滤复制。 */
  readonly copyDir?: CopyMode
  /** 人类可读：为什么分叉。写进 FORK.md 和 fork 事件。 */
  readonly label: string
}

export interface ForkResult {
  readonly sessionId: string
  readonly dir: string
  readonly copy: CopyMode
  readonly atSeq: number
  readonly turn: number
  readonly parentSessionId: string
  readonly excluded: readonly string[]
  readonly forkMd: string
}

export interface ForkDeps {
  /** 测试注入：通常来自 `@deepseek-ai/dsh-session` 的 `buildForkSeed`。 */
  readonly buildSeed?: (events: readonly unknown[], boundary: number) => readonly unknown[]
  /** 测试注入：通常调用 `appendPluginRecord(session, type, data)`。 */
  readonly record?: (session: unknown, type: string, data: unknown) => void | Promise<void>
}

export interface ForkContext {
  get?: (name: string) => unknown
}

interface SourceSession {
  readonly header: { cwd?: string; origin?: string }
  readonly events: readonly unknown[]
  /** 冷读取时持久化后端返回的已存储事件数；live 会话没有该值。 */
  readonly persistedEventCount?: number
}

interface AgentHandleLike {
  readonly agent?: { readonly session?: unknown }
  dispose?: () => Promise<void>
}

interface AgentsServiceLike {
  create?: (options: Record<string, unknown>) => Promise<unknown>
}

interface SessionsServiceLike {
  get?: (id: string) => unknown
  flush?: (session: unknown) => Promise<unknown>
}

interface PersistenceLike {
  open?: (id: string, access: 'read', options?: { signal?: AbortSignal }) => Promise<unknown>
}

interface SessionDataServiceLike {
  open?: (id: string, options: { mode: 'read'; signal?: AbortSignal }) => Promise<unknown>
}

interface SessionDataLike {
  header?: { cwd?: string; origin?: string }
  snapshotEvents?: () => readonly unknown[]
  persistedEventCount?: number
}

function serviceOf(ctx: ForkContext, name: string): unknown {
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

async function readSourceSession(ctx: ForkContext, id: string): Promise<SourceSession> {
  const sessions = serviceOf(ctx, 'sessions') as SessionsServiceLike | null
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

  // DSH 0.3.0 的 sessionData.open 能给出 persistedEventCount：冷源 fork 的
  // parentSource.endSeq 必须落在父会话已持久化的前缀内；0.2.2 没有该服务，走
  // sessionPersistence 回退（旧版本不消费 parentSource）。
  const sessionData = serviceOf(ctx, 'sessionData') as SessionDataServiceLike | null
  if (sessionData !== null && typeof sessionData === 'object' && typeof sessionData.open === 'function') {
    try {
      const opened = await sessionData.open(id, { mode: 'read' })
      if (typeof opened === 'object' && opened !== null) {
        const data = opened as SessionDataLike
        let events: readonly unknown[] = []
        if (typeof data.snapshotEvents === 'function') events = data.snapshotEvents()
        if (Array.isArray(events)) {
          return {
            header: data.header ?? {},
            events,
            ...(typeof data.persistedEventCount === 'number'
              ? { persistedEventCount: data.persistedEventCount }
              : {}),
          }
        }
      }
    } catch {
      // sessionData 打不开时继续尝试旧 persistence 路径，由后者给出明确错误
    }
  }

  const persistence = serviceOf(ctx, 'sessionPersistence') as PersistenceLike | null
  if (persistence === null || typeof persistence !== 'object' || typeof persistence.open !== 'function') {
    throw new Error(`fork: session "${id}" is not live and neither sessionData nor sessionPersistence is available`)
  }
  const handle = await persistence.open(id, 'read')
  if (typeof handle !== 'object' || handle === null) throw new Error(`fork: cannot open session "${id}"`)
  const reader = handle as {
    header?: { cwd?: string; origin?: string }
    read?: () => Promise<unknown>
    close?: () => Promise<void>
  }
  try {
    const result = typeof reader.read === 'function' ? await reader.read() : undefined
    let events: readonly unknown[] = []
    let persistedEventCount: number | undefined
    if (Array.isArray(result)) events = result
    else if (typeof result === 'object' && result !== null) {
      const raw = (result as { events?: unknown }).events
      if (Array.isArray(raw)) events = raw
      const count = (result as { persistedEventCount?: unknown }).persistedEventCount
      if (typeof count === 'number') persistedEventCount = count
    }
    return {
      header: reader.header ?? {},
      events,
      ...(persistedEventCount === undefined ? {} : { persistedEventCount }),
    }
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

function latestCompletedBoundary(events: readonly unknown[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = (events[index] as { type?: unknown } | null)?.type
    if (type === 'turn/end') return index
  }
  return null
}

function turnNumberAt(events: readonly unknown[], boundary: number): number {
  let turns = 0
  for (let index = 0; index <= boundary; index += 1) {
    if ((events[index] as { type?: unknown } | null)?.type === 'turn/start') turns += 1
  }
  return turns
}

/**
 * fork 一个会话到独立的同级目录。
 * 会话前缀只复制到 `atSeq`（默认最近一个 turn/end）；目录复制方式的预检与回滚见 workspace。
 */
export async function forkSession(ctx: ForkContext, spec: ForkSpec, deps: ForkDeps = {}): Promise<ForkResult> {
  const fromSession = typeof spec.fromSession === 'string' ? spec.fromSession.trim() : ''
  if (fromSession.length === 0) throw new Error('fork: fromSession is required')
  const label = typeof spec.label === 'string' ? spec.label.trim() : ''
  if (label.length === 0) throw new Error('fork: label is required')

  const source = await readSourceSession(ctx, fromSession)
  if (source.header.origin === 'subagent') throw new Error('fork: a subagent session cannot be forked')
  const fromDir = typeof source.header.cwd === 'string' && source.header.cwd.length > 0 ? source.header.cwd : undefined
  if (fromDir === undefined) throw new Error(`fork: session "${fromSession}" has no working directory (header.cwd)`)

  const boundary = spec.atSeq ?? latestCompletedBoundary(source.events)
  if (
    boundary === null ||
    typeof boundary !== 'number' ||
    !Number.isInteger(boundary) ||
    boundary < 0 ||
    boundary >= source.events.length
  ) {
    throw new Error(
      spec.atSeq === undefined
        ? `fork: session "${fromSession}" has no completed turn to fork from`
        : `fork: event ${String(spec.atSeq)} does not exist in session "${fromSession}" (last seq: ${source.events.length - 1})`,
    )
  }
  const turn = turnNumberAt(source.events, boundary)

  const buildSeed = deps.buildSeed ?? (await loadSessionModule())?.buildForkSeed
  if (typeof buildSeed !== 'function') {
    throw new Error('fork: buildForkSeed unavailable (cannot resolve @deepseek-ai/dsh-session)')
  }
  const seed = buildSeed(source.events, boundary)

  const childId = `session-${randomUUID()}`
  const workspace = prepareWorkspace(fromDir, {
    label,
    ...(spec.copyDir === undefined ? {} : { copyDir: spec.copyDir }),
  })
  let handle: AgentHandleLike | null = null

  try {
    const forkMd = writeForkMd({
      dir: workspace.dir,
      copy: workspace.copy,
      excluded: workspace.excluded,
      fromDir,
      fromSession,
      childSessionId: childId,
      atSeq: boundary,
      turn,
      label,
    })

    const agents = serviceOf(ctx, 'agents') as AgentsServiceLike | null
    if (agents === null || typeof agents !== 'object' || typeof agents.create !== 'function') {
      throw new Error('fork: agents service unavailable')
    }
    const selection = defaultAgentOptions(ctx)
    const parentEndSeq = Math.min(boundary + 1, source.persistedEventCount ?? boundary + 1)
    const created = await agents.create({
      sessionId: childId,
      seed,
      inheritedEventCount: boundary + 1,
      // DSH 0.3.0 用它校验（并记录）fork 父前缀；0.2.2 的 agents.create 会忽略未知字段。
      // endSeq 必须落在父会话已持久化前缀内：live 源没有 persistedEventCount，按 seed 边界；
      // 冷源用 sessionData 给出的实际持久化事件数截断。
      parentSource: { sessionId: fromSession, endSeq: parentEndSeq },
      meta: { cwd: workspace.dir, isSeeded: true },
      ...(selection === null ? {} : { agentOptions: selection }),
    })
    if (typeof created !== 'object' || created === null) throw new Error('fork: agents.create returned no handle')
    handle = created as AgentHandleLike
    const session = handle.agent?.session
    if (session === undefined) throw new Error('fork: agents.create returned no session')

    const record = deps.record
    if (record !== undefined) {
      await record(session, FORK_RECORD_TYPE, forkEventData(spec, label, fromSession, fromDir, workspace, boundary, turn))
    } else {
      const mod = await loadSessionModule()
      if (typeof mod?.appendPluginRecord !== 'function') {
        throw new Error('fork: appendPluginRecord unavailable (resolve @deepseek-ai/dsh-session-store on 0.3.0, @deepseek-ai/dsh-session on 0.2.2)')
      }
      mod.appendPluginRecord(
        session,
        FORK_RECORD_TYPE,
        forkEventData(spec, label, fromSession, fromDir, workspace, boundary, turn),
      )
    }

    const sessions = serviceOf(ctx, 'sessions') as SessionsServiceLike | null
    await sessions?.flush?.(session)
    if (typeof handle.dispose === 'function') await handle.dispose()
    handle = null

    log(`[superdsh] fork: ${childId} ← ${fromSession} @seq ${boundary} → ${workspace.dir} (${workspace.copy})`)
    return {
      sessionId: childId,
      dir: workspace.dir,
      copy: workspace.copy,
      atSeq: boundary,
      turn,
      parentSessionId: fromSession,
      excluded: [...workspace.excluded],
      forkMd,
    }
  } catch (error) {
    if (handle !== null && typeof handle.dispose === 'function') {
      try {
        await handle.dispose()
      } catch {
        // 释放失败不覆盖主错误
      }
    }
    removeWorkspace(fromDir, workspace.dir, workspace.copy)
    throw new Error(`fork: ${errorMessage(error)}`)
  }
}

function forkEventData(
  _spec: ForkSpec,
  label: string,
  fromSession: string,
  fromDir: string,
  workspace: { dir: string; copy: CopyMode; excluded: readonly string[] },
  atSeq: number,
  turn: number,
): Record<string, unknown> {
  return {
    version: 1,
    parentSessionId: fromSession,
    atSeq,
    turn,
    fromDir,
    dir: workspace.dir,
    copy: workspace.copy,
    label,
    excluded: [...workspace.excluded],
    createdAt: Date.now(),
  }
}
