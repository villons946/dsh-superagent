/**
 * 路由：在**同一命名空间**内决定「接续哪个会话」，或者新开，或者反问。
 *
 * 三级判定（顺序是契约）：
 *   ① gate     显式指代（会话号 / 「刚才」）——零成本，命中即定
 *   ② evidence 路径命中、关键词重合、时间邻近——零成本，算分
 *   ③ 打分打平时 **反问**，不猜
 *
 * 为什么默认反问：选错的代价（污染上下文、改错文件、改错项目）远大于打断一次。
 * 原型 dsh-superagent 把「用关联去路由」列为被否决的概念，同理——相似度只能当证据，
 * 不能当机制本身。
 */

import type { WorkCard } from './card.js'

export interface Scored {
  readonly card: WorkCard
  readonly score: number
  /** 为什么给它这个分。给用户看，也是路由可解释性的来源。 */
  readonly because: readonly string[]
}

export type RouteDecision =
  | { readonly kind: 'attach'; readonly target: string; readonly candidates: readonly Scored[]; readonly reason: string }
  | { readonly kind: 'new'; readonly candidates: readonly Scored[]; readonly reason: string }
  | { readonly kind: 'ask'; readonly candidates: readonly Scored[]; readonly reason: string }

export interface RouteOptions {
  /** 当前时间，注入以便测试。 */
  readonly now?: number
  /** 低于这个分数视为「没有证据」。 */
  readonly minScore?: number
  /** 最高分与第二名的差距小于它就视为打平。 */
  readonly tieDelta?: number
}

const HOUR = 3600_000
const DAY = 24 * HOUR

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter((token) => token.length >= 2)
}

/** 请求里的路径是否落在卡片的某个热点目录下。 */
function pathHits(card: WorkCard, request: string): string[] {
  const lower = request.toLowerCase()
  return card.hotPaths
    .filter((hot) => hot.dir !== '(root)' && lower.includes(hot.dir.toLowerCase()))
    .map((hot) => hot.dir)
}

function keywordHits(card: WorkCard, request: string): string[] {
  const asked = tokens(`${card.firstAsk} ${card.lastAsk} ${card.forwardedTitle ? '' : card.title ?? ''}`)
  const wanted = new Set(tokens(request))
  return [...new Set(asked.filter((token) => wanted.has(token)))]
}

function recency(now: number, at: number): { score: number; because?: string } {
  if (at <= 0) return { score: 0 }
  const age = now - at
  if (age < HOUR) return { score: 15, because: '一小时内活动过' }
  if (age < DAY) return { score: 8, because: '今天活动过' }
  if (age < 7 * DAY) return { score: 2, because: '本周活动过' }
  return { score: 0 }
}

/**
 * 给候选会话打分。分数是**可加的、可解释的**：每一项都对应一句 `because`。
 * 不用相似度模型——那会产生「看起来有道理但说不出为什么」的决定。
 */
export function rank(
  cards: readonly WorkCard[],
  request: string,
  options: RouteOptions = {},
): Scored[] {
  const now = options.now ?? Date.now()

  const scored = cards.map((card) => {
    const because: string[] = []
    let score = 0

    const dirs = pathHits(card, request)
    if (dirs.length > 0) {
      score += 30 + Math.min(dirs.length, 3) * 5
      because.push(`命中文件：${dirs.slice(0, 3).join('、')}`)
    }

    const words = keywordHits(card, request)
    if (words.length > 0) {
      score += Math.min(words.length, 5) * 4
      because.push(`关键词重合：${words.slice(0, 4).join('、')}`)
    }

    const fresh = recency(now, card.lastActiveAt)
    score += fresh.score
    if (fresh.because !== undefined) because.push(fresh.because)

    if (card.state === 'running') {
      score += 3
      because.push('仍在运行')
    }
    if (card.state === 'waiting') {
      score += 5
      because.push(card.waitingFor ? `在等：${card.waitingFor}` : '在等人')
    }

    return { card, score, because }
  })

  return scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    // 同分时新的在前，保证结果稳定可复现。
    return b.card.lastActiveAt - a.card.lastActiveAt
  })
}

/**
 * 请求里直接点名了会话 id 吗（`session-abc…`）。
 *
 * 必须限制最小长度：`includes` 对短 id 会误命中——比如 id 是 `a`，
 * 请求里的 `auth` 就会把它当成一次点名。真实的 session id 形如
 * `session-<uuid>`，长度远大于 8，所以这个下限不会误伤。
 */
const MIN_EXPLICIT_ID = 8

function explicitTarget(cards: readonly WorkCard[], request: string): WorkCard | null {
  const lower = request.toLowerCase()
  return (
    cards.find(
      (card) =>
        card.sessionId.length >= MIN_EXPLICIT_ID &&
        lower.includes(card.sessionId.toLowerCase()),
    ) ?? null
  )
}

/**
 * 做出路由决定。
 *
 * 判定顺序：空 → new；点名 → attach；唯一候选 → attach；分高且领先 → attach；
 * 打平 → ask；全无证据 → new。
 */
export function decide(
  cards: readonly WorkCard[],
  request: string,
  options: RouteOptions = {},
): RouteDecision {
  const minScore = options.minScore ?? 30
  const tieDelta = options.tieDelta ?? 15

  if (cards.length === 0) {
    return { kind: 'new', candidates: [], reason: '这个目录里还没有会话，新开一个' }
  }

  const named = explicitTarget(cards, request)
  if (named !== null) {
    const candidates = rank(cards, request, options)
    return {
      kind: 'attach',
      target: named.sessionId,
      candidates,
      reason: '请求里点名了这个会话',
    }
  }

  const candidates = rank(cards, request, options)
  const [best, second] = candidates

  if (best === undefined) {
    return { kind: 'new', candidates: [], reason: '没有可用的候选' }
  }

  if (best.score < minScore) {
    return {
      kind: 'new',
      candidates,
      reason: '没有找到明确相关的会话，新开一个',
    }
  }

  if (candidates.length === 1) {
    return {
      kind: 'attach',
      target: best.card.sessionId,
      candidates,
      reason: best.because[0] ?? '唯一候选',
    }
  }

  if (second !== undefined && best.score - second.score < tieDelta) {
    return {
      kind: 'ask',
      candidates: candidates.slice(0, 3),
      reason: '有多个会话都说得通，需要你确认',
    }
  }

  return {
    kind: 'attach',
    target: best.card.sessionId,
    candidates,
    reason: best.because[0] ?? '分数最高',
  }
}

/** 把决定翻译成一句给人看的话（attach 时需要「为什么是它」）。 */
export function explain(decision: RouteDecision): string {
  if (decision.kind === 'new') return decision.reason
  if (decision.kind === 'ask') return `${decision.reason}（${decision.candidates.length} 个候选）`
  const top = decision.candidates.find((item) => item.card.sessionId === decision.target)
  return top && top.because.length > 0 ? top.because.join('；') : decision.reason
}
