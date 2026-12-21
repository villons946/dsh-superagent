/**
 * 会话列表面（superdsh_sessions 工具）的纯逻辑：把工作卡变成可校验的
 * canonical JSON 值，再渲染成给模型看的紧凑文本。
 *
 * 分两层是刻意的：
 * - `buildSessionList` 只做计算，输出要能通过工具的输出 schema 校验；
 * - `formatSessionList` 只负责文案，测试可以注入固定时间，不依赖真实时钟。
 */

import type { HotPath, WorkCard } from './card.js'
import { sameNamespace, type Namespace } from './namespace.js'
import { decide, rank, type Scored } from './route.js'

export interface SessionListEntry {
  readonly sessionId: string
  readonly current: boolean
  readonly state: WorkCard['state']
  readonly firstAsk: string
  readonly lastAsk: string
  readonly hotPaths: readonly HotPath[]
  readonly lastActiveAt: number
  /** 有值时才会输出（省略而不是 null，schema 里是可选项）。 */
  readonly title?: string
  readonly waitingFor?: string
  /** 仅在提供 request 时出现。 */
  readonly score?: number
  readonly because?: readonly string[]
}

export interface SessionListDecision {
  readonly kind: 'attach' | 'new' | 'ask'
  readonly target?: string
  readonly reason: string
}

export interface SessionListValue {
  readonly namespace: Namespace
  readonly currentSessionId: string | null
  readonly sessions: readonly SessionListEntry[]
  readonly decision?: SessionListDecision
}

export interface BuildSessionListInput {
  readonly namespace: Namespace
  readonly currentSessionId: string | null
  readonly cards: readonly WorkCard[]
  readonly request?: string
  /** 注入当前时间以便测试。 */
  readonly now?: number
}

function toEntry(scored: Scored, currentSessionId: string | null, withScore: boolean): SessionListEntry {
  const card = scored.card
  return {
    sessionId: card.sessionId,
    current: card.sessionId === currentSessionId,
    state: card.state,
    firstAsk: card.firstAsk,
    lastAsk: card.lastAsk,
    hotPaths: card.hotPaths.map((hot) => ({ dir: hot.dir, hits: hot.hits })),
    lastActiveAt: card.lastActiveAt,
    ...(card.title !== undefined && card.title.length > 0 ? { title: card.title } : {}),
    ...(card.waitingFor !== undefined ? { waitingFor: card.waitingFor } : {}),
    ...(withScore ? { score: scored.score, because: [...scored.because] } : {}),
  }
}

/**
 * 组装会话列表。
 *
 * 只保留与当前会话**同命名空间**的卡片——不同目录的会话在路由里根本不该出现，
 * 放在这里过滤而不是交给模型判断，是因为模型没有可靠的方式比较路径。
 */
export function buildSessionList(input: BuildSessionListInput): SessionListValue {
  const inScope = input.cards.filter((card) => sameNamespace(card.namespace, input.namespace))
  const request = typeof input.request === 'string' ? input.request.trim() : ''
  const now = input.now ?? Date.now()

  const ranked: Scored[] =
    request.length > 0
      ? rank(inScope, request, { now })
      : [...inScope]
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.sessionId.localeCompare(b.sessionId))
          .map((card) => ({ card, score: 0, because: [] }))

  const sessions = ranked.map((item) => toEntry(item, input.currentSessionId, request.length > 0))

  if (request.length === 0) {
    return {
      namespace: input.namespace,
      currentSessionId: input.currentSessionId,
      sessions,
    }
  }

  const decision = decide(inScope, request, { now })
  return {
    namespace: input.namespace,
    currentSessionId: input.currentSessionId,
    sessions,
    decision: {
      kind: decision.kind,
      ...(decision.kind === 'attach' ? { target: decision.target } : {}),
      reason: decision.reason,
    },
  }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function ageText(at: number, now: number): string {
  if (!Number.isFinite(at) || at <= 0) return '时间未知'
  const delta = Math.max(0, now - at)
  if (delta < MINUTE) return '刚刚'
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} 分钟前`
  if (delta < DAY) return `${Math.floor(delta / HOUR)} 小时前`
  return `${Math.floor(delta / DAY)} 天前`
}

/** 给模型/用户看的文本。信息顺序按「判断路由需要什么」排：先身份，再证据，最后建议。 */
export function formatSessionList(value: SessionListValue, now: number = Date.now()): string {
  const lines: string[] = []
  lines.push(`命名空间：${value.namespace.root}（key ${value.namespace.key}）`)
  lines.push(`当前会话：${value.currentSessionId ?? '（未知）'}`)

  if (value.sessions.length === 0) {
    lines.push('该目录下没有可见会话。')
  } else {
    lines.push(`候选会话（${value.sessions.length}）：`)
    value.sessions.forEach((entry, index) => {
      const tags = [entry.current ? '当前' : null, entry.state].filter(Boolean).join(' · ')
      lines.push(
        `${index + 1}. ${entry.sessionId} [${tags}] · ${ageText(entry.lastActiveAt, now)}${entry.title !== undefined ? ` · ${entry.title}` : ''}`,
      )
      lines.push(`   最近提问：${entry.lastAsk || entry.firstAsk || '（无提问记录）'}`)
      if (entry.hotPaths.length > 0) {
        lines.push(`   热点：${entry.hotPaths.map((hot) => `${hot.dir}(${hot.hits})`).join('、')}`)
      }
      if (entry.waitingFor !== undefined) lines.push(`   等待中：${entry.waitingFor}`)
      if (entry.score !== undefined) {
        const why = entry.because !== undefined && entry.because.length > 0 ? `：${entry.because.join('；')}` : ''
        lines.push(`   得分 ${entry.score}${why}`)
      }
    })
  }

  if (value.decision !== undefined) {
    const target = value.decision.target !== undefined ? ` → ${value.decision.target}` : ''
    lines.push(`路由建议：${value.decision.kind}${target}（${value.decision.reason}）`)
  } else {
    lines.push('路由建议：未提供 request，只列出候选。')
  }
  lines.push('说明：本工具只读，不会切换或修改任何会话；attach 只是建议。')
  return lines.join('\n')
}
