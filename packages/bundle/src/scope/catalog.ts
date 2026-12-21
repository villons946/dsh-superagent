/**
 * 会话目录：把「同目录的会话」收集成工作卡。
 *
 * `superdsh_sessions` 工具与 `agent/pre-step` 路由共用这一份：
 * - 活会话来自 `ctx.sessions.list()`（事件在内存里，最新）；
 * - 持久化会话来自 `sessionPersistence.list/open`（只读打开、读完关闭、取最近 N 个）；
 * - 活会话已有 id 不再从磁盘读；其它命名空间一律不进入结果；
 * - 已归档会话不进入候选窗口（`workspaceRegistry.archivedSessionIds`；headless 无该服务时跳过过滤）。
 */

import type { MinimalEvent, WorkCard } from './card.js'
import { projectCard } from './card.js'
import { namespaceOfSession, type Namespace } from './namespace.js'

/** 只依赖用到的字段，避免把运行时的 Session 类型带进类型契约。 */
export interface SessionLike {
  readonly id: string
  readonly header?: { readonly cwd?: string; readonly origin?: string }
  snapshotEvents?: () => readonly unknown[]
  ownEvents?: () => readonly unknown[]
}

/** 只取 `get` 的最小上下文契约（工具 ctx 与插件 ctx 都满足）。 */
export interface CatalogContext {
  get?: (name: string) => unknown
}

interface SessionStoreLike {
  list?: () => readonly unknown[]
}

interface SessionPersistenceLike {
  list?: (options?: { signal?: AbortSignal }) => Promise<readonly unknown[]> | readonly unknown[]
  open?: (id: string, access: 'read', options?: { signal?: AbortSignal }) => Promise<unknown>
}

interface SessionHandleLike {
  read?: (
    offset?: number,
    length?: number,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  close?: () => Promise<void>
}

/** 每次最多补读多少个持久化会话：卡片的判别力有限，不值得全量读盘。 */
export const MAX_PERSISTED_SESSIONS = 20

export function asSession(value: unknown): SessionLike | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as { id?: unknown; header?: unknown }
  if (typeof record.id !== 'string' || record.id.length === 0) return null
  return value as SessionLike
}

export function cwdOf(session: SessionLike): string | undefined {
  const header = session.header as { cwd?: unknown } | undefined
  return typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined
}

/** 是否为子代理会话（子代理不参与按目录的路由）。 */
export function isSubagentSession(session: SessionLike): boolean {
  const header = session.header as { origin?: unknown } | undefined
  return header?.origin === 'subagent'
}

export function toMinimalEvents(raw: readonly unknown[]): MinimalEvent[] {
  const events: MinimalEvent[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as { type?: unknown; time?: unknown; data?: unknown }
    if (typeof record.type !== 'string') continue
    events.push({
      type: record.type,
      ...(typeof record.time === 'number' ? { time: record.time } : {}),
      ...(record.data === undefined ? {} : { data: record.data }),
    })
  }
  return events
}

/** 读事件：优先 snapshotEvents，失败或缺失时退回 ownEvents；都不可用就当空日志。 */
function eventsOf(session: SessionLike): MinimalEvent[] {
  let raw: readonly unknown[] | null = null
  if (typeof session.snapshotEvents === 'function') {
    try {
      raw = session.snapshotEvents()
    } catch {
      raw = null
    }
  }
  if (raw === null && typeof session.ownEvents === 'function') {
    try {
      raw = session.ownEvents()
    } catch {
      raw = null
    }
  }
  if (raw === null) return []
  return toMinimalEvents(raw)
}

function storeOf(ctx: CatalogContext): SessionStoreLike | null {
  // 只走 ctx.get：直接读 ctx.sessions 在未 inject 时会被 Cordis 拒绝。
  let value: unknown
  try {
    value = ctx.get?.('sessions')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null || typeof (value as SessionStoreLike).list !== 'function') {
    return null
  }
  return value as SessionStoreLike
}

function persistenceOf(ctx: CatalogContext): SessionPersistenceLike | null {
  let value: unknown
  try {
    value = ctx.get?.('sessionPersistence')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as SessionPersistenceLike
  if (typeof candidate.list !== 'function' || typeof candidate.open !== 'function') return null
  return candidate
}

/**
 * 归档会话 id。归档是 workspace 域的全局状态（`workspaceRegistry.archivedSessionIds`）；
 * headless profile 没有这个服务，读不到就按「无归档」处理，不阻塞候选收集。
 */
function archivedIdsOf(ctx: CatalogContext): ReadonlySet<string> {
  let value: unknown
  try {
    value = ctx.get?.('workspaceRegistry')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return new Set()
  const raw = (value as { archivedSessionIds?: unknown }).archivedSessionIds
  // 0.2.2 的类型以实际跟踪的 getter 为准；同时兼容数组与 Set，避免升级/实现差异时静默失效。
  if (!Array.isArray(raw) && !(raw instanceof Set)) return new Set()
  const ids = new Set<string>()
  for (const id of raw) {
    if (typeof id === 'string' && id.length > 0) ids.add(id)
  }
  return ids
}

/** 活会话；当前会话若不在 store 里（例如极简运行时）也补进来，至少能看到自己。 */
function collectSessions(ctx: CatalogContext, current: SessionLike): SessionLike[] {
  const store = storeOf(ctx)
  const found = new Map<string, SessionLike>()

  if (store !== null) {
    let listed: readonly unknown[] = []
    try {
      listed = store.list?.() ?? []
    } catch {
      listed = []
    }
    for (const value of listed) {
      const session = asSession(value)
      if (session !== null) found.set(session.id, session)
    }
  }

  if (!found.has(current.id)) found.set(current.id, current)
  return [...found.values()]
}

function liveCards(sessions: readonly SessionLike[], namespace: Namespace): WorkCard[] {
  const cards: WorkCard[] = []
  for (const session of sessions) {
    if (isSubagentSession(session)) continue
    const ns = namespaceOfSession(cwdOf(session))
    if (ns === null || ns.key !== namespace.key) continue
    cards.push(projectCard(eventsOf(session), { sessionId: session.id, namespace }))
  }
  return cards
}

interface PersistedTarget {
  readonly id: string
  readonly createdAt: number
}

/** 从快照里挑出「同命名空间、不重复、最近创建」的持久化会话。 */
function persistedTargets(
  snapshots: readonly unknown[],
  namespace: Namespace,
  skipIds: ReadonlySet<string>,
): PersistedTarget[] {
  const targets: PersistedTarget[] = []
  for (const value of snapshots) {
    if (typeof value !== 'object' || value === null) continue
    const header = (value as { header?: unknown }).header
    if (typeof header !== 'object' || header === null) continue
    const record = header as { id?: unknown; cwd?: unknown; createdAt?: unknown; origin?: unknown }
    if (record.origin === 'subagent') continue
    if (typeof record.id !== 'string' || record.id.length === 0 || skipIds.has(record.id)) continue
    const ns = namespaceOfSession(typeof record.cwd === 'string' ? record.cwd : undefined)
    if (ns === null || ns.key !== namespace.key) continue
    const createdAt =
      typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : 0
    targets.push({ id: record.id, createdAt })
  }
  return targets.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_PERSISTED_SESSIONS)
}

/** 只读打开一个持久化会话，读完就关；抛错由调用方决定跳过。 */
async function readPersistedEvents(
  persistence: SessionPersistenceLike,
  id: string,
  signal: AbortSignal | undefined,
): Promise<readonly unknown[]> {
  const options = signal === undefined ? {} : { signal }
  const handle = await persistence.open!(id, 'read', options)
  if (typeof handle !== 'object' || handle === null) return []
  const reader = handle as SessionHandleLike
  try {
    if (typeof reader.read !== 'function') return []
    const result =
      signal === undefined ? await reader.read() : await reader.read(0, undefined, { signal })
    if (Array.isArray(result)) return result
    if (typeof result === 'object' && result !== null) {
      const events = (result as { events?: unknown }).events
      return Array.isArray(events) ? events : []
    }
    return []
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

/**
 * 持久化会话的卡片。
 *
 * - 只读打开（`access: 'read'`），不抢写所有权，正在被别处写的会话也能读；
 * - 跳过已在活会话里的 id（活会话是更新的一份）与其它命名空间；
 * - 单个会话读失败（损坏、格式不支持、正在迁移）就跳过它，不让一张坏日志毁掉整张列表。
 */
async function persistedCards(
  ctx: CatalogContext,
  namespace: Namespace,
  skipIds: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<WorkCard[]> {
  const persistence = persistenceOf(ctx)
  if (persistence === null) return []

  let snapshots: readonly unknown[]
  try {
    const listed = await persistence.list!(signal === undefined ? {} : { signal })
    if (!Array.isArray(listed)) return []
    snapshots = listed
  } catch {
    return []
  }

  const cards: WorkCard[] = []
  for (const target of persistedTargets(snapshots, namespace, skipIds)) {
    try {
      const raw = await readPersistedEvents(persistence, target.id, signal)
      cards.push(projectCard(toMinimalEvents(raw), { sessionId: target.id, namespace }))
    } catch {
      // 单条读失败跳过；活会话与其它持久化会话仍然返回。
    }
  }
  return cards
}

/** 收集当前命名空间下的候选卡片（活会话 + 持久化，排除已归档），包含当前会话自身（未归档时）。 */
export async function collectCards(
  ctx: CatalogContext,
  current: SessionLike,
  namespace: Namespace,
  signal?: AbortSignal,
): Promise<WorkCard[]> {
  const archived = archivedIdsOf(ctx)
  const liveSessions = collectSessions(ctx, current)
  // 已落盘的活会话仍要列入 skipIds：即使它归档了，也不该再从磁盘读一份。
  const liveIds = new Set(liveSessions.map((session) => session.id))
  const cards = liveCards(liveSessions.filter((session) => !archived.has(session.id)), namespace)
  const skipIds = new Set([...liveIds, ...archived])
  cards.push(...(await persistedCards(ctx, namespace, skipIds, signal)))
  return cards
}
