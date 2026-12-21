/**
 * 工作卡：从会话事件**投影**出来的判别信息。
 *
 * 为什么是投影而不是摘要缓存：缓存会腐坏。会话继续演进，「摘要在重构 auth」和
 * 「实际在修 bug」会脱节，而路由最依赖的恰恰是这个字段。投影出来的东西不会说谎。
 *
 * 卡片字段按「路由需要什么」设计，不是按「总结得好看」设计：
 * - `hotPaths` 是判别力最强的信号（用户提到某个文件时，碰过它的会话命中率最高）
 * - `firstAsk` / `lastAsk` 回答「在干什么」
 * - `state` 回答「还在跑吗」
 */

import path from 'node:path'

import type { Namespace } from './namespace.js'

export interface HotPath {
  /** 目录（相对命名空间根），例如 `src/policy`。 */
  readonly dir: string
  /** 该目录下被触碰的次数。 */
  readonly hits: number
}

export interface WorkCard {
  readonly sessionId: string
  readonly namespace: Namespace
  /** 会话标题（dsh 已有 `ctx.sessionTitle`），可能为空。 */
  readonly title?: string
  /** 首条用户请求，截断。 */
  readonly firstAsk: string
  /** A forwarded task title remains visible but must not compete with its executor. */
  readonly forwardedTitle?: boolean
  /** 最近一条用户请求，截断。 */
  readonly lastAsk: string
  /** 碰过的目录，按命中次数降序，最多 5 个。 */
  readonly hotPaths: readonly HotPath[]
  /** 最后一个事件的时间（毫秒）。 */
  readonly lastActiveAt: number
  readonly state: 'running' | 'idle' | 'interrupted' | 'waiting'
  /** 结构化信号：模型显式报告在等人或等外部。不从文本推断。 */
  readonly waitingFor?: string
}

/** 事件的最小结构——只依赖我们真正读的字段，避免和框架类型耦合。 */
export interface MinimalEvent {
  readonly type: string
  readonly time?: number
  readonly data?: unknown
}

const MAX_ASK = 80

function text(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_ASK ? `${flat.slice(0, MAX_ASK)}…` : flat
}

/** 只有显式标了非用户来源的消息才跳过；没标 source 的旧数据照旧当作用户说的。 */
function isUserAuthored(data: Record<string, unknown>): boolean {
  const source = data.source
  if (typeof source !== 'object' || source === null) return true
  const kind = (source as { kind?: unknown }).kind
  return kind === undefined || kind === 'user'
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return text(content)
  if (!Array.isArray(content)) return ''
  return text(
    content
      .map((block) => {
        if (typeof block !== 'object' || block === null) return ''
        const typed = block as { type?: unknown; text?: unknown }
        return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : ''
      })
      .join(' '),
  )
}

/** 从 user/message 里取纯文本。形状不确定时返回空串，不抛错。 */
function messageText(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const record = data as { message?: unknown; content?: unknown; source?: unknown }
  // 真实事件里混着 runtime-context / skill-catalog 注入的「用户消息」，
  // 它们不是用户说的，不能进 firstAsk / lastAsk。
  if (!isUserAuthored(record)) return ''
  // 真实事件把 content 直接放在 data 上；早期合成数据包了一层 message，两种都认。
  const wrapped = record.message
  if (typeof wrapped === 'object' && wrapped !== null) {
    return textOfContent((wrapped as { content?: unknown }).content)
  }
  return textOfContent(record.content)
}

const PATH_PATTERN = /(?:[A-Za-z]:[\\/][^\s"'|;<>]+|(?:\.{1,2}[\\/])?[\w.@-]+(?:[\\/][\w.@-]+)+)/g

/** 从一段文本里抽路径（命令字符串、描述都可能含路径）。 */
export function pathsIn(value: string): string[] {
  return value.match(PATH_PATTERN) ?? []
}

/** 把路径归到目录，并相对命名空间根。 */
function dirOf(target: string, root: string): string | null {
  const absolute = path.resolve(root, target)
  const relative = path.relative(root, absolute)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null
  const dir = path.dirname(relative)
  return dir === '.' ? '(root)' : dir.replace(/\\/g, '/')
}

interface CardInput {
  readonly sessionId: string
  readonly namespace: Namespace
}

/**
 * 投影一张工作卡。纯函数：不调模型、不读文件、不碰网络。
 *
 * 只读三类事件：`user/message`（在问什么）、`tool/call`（碰了什么）、
 * `turn/end`（结束状态）。其余一概忽略——卡片不需要复述历史。
 */
export function projectCard(events: readonly MinimalEvent[], input: CardInput): WorkCard {
  const forwarded = new Set<string>()
  for (const event of events) {
    if (event.type !== 'plugin:superdsh/route') continue
    const route = event.data as { forwardedIds?: unknown; attach?: { outcome?: string } } | undefined
    if (route?.attach?.outcome === 'switched' && Array.isArray(route.forwardedIds)) {
      for (const id of route.forwardedIds) if (typeof id === 'string') forwarded.add(id)
    }
  }
  const hits = new Map<string, number>()
  const asks: string[] = []
  let lastActiveAt = 0
  let state: WorkCard['state'] = 'idle'
  let interrupted = false
  let waitingFor: string | undefined
  let title: string | undefined
  let firstForwarded = false
  let manualTitle = false

  for (const event of events) {
    if (typeof event.time === 'number') lastActiveAt = Math.max(lastActiveAt, event.time)

    if (event.type === 'session/title') {
      manualTitle = (event.data as { source?: { kind?: string } } | undefined)?.source?.kind === 'user'
      const value = (event.data as { title?: unknown } | undefined)?.title
      if (typeof value === 'string' && value.trim().length > 0) title = value.trim()
      continue
    }

    if (event.type === 'user/message') {
      const said = messageText(event.data)
      if (!said) continue
      if (forwarded.has((event.data as { id: string }).id)) {
        if (asks.length === 0) firstForwarded = true
        continue
      }
      asks.push(said)
      continue
    }

    if (event.type === 'tool/call') {
      const data = event.data as { arguments?: unknown } | undefined
      const raw = typeof data?.arguments === 'string' ? data.arguments : ''
      for (const candidate of pathsIn(raw)) {
        const dir = dirOf(candidate, input.namespace.root)
        if (dir !== null) hits.set(dir, (hits.get(dir) ?? 0) + 1)
      }
      continue
    }

    if (event.type === 'turn/start') {
      state = 'running'
      continue
    }

    if (event.type === 'turn/end') {
      const reason = (event.data as { reason?: { kind?: string } } | undefined)?.reason
      interrupted = reason?.kind === 'interrupted'
      state = interrupted ? 'interrupted' : 'idle'
      continue
    }

    // 结构化「在等人」信号：只在显式事件里认，不从文本猜。
    if (event.type === 'superdsh/waiting') {
      const value = (event.data as { what?: unknown } | undefined)?.what
      if (typeof value === 'string' && value.length > 0) {
        waitingFor = value
        state = 'waiting'
      }
    }
  }

  const hotPaths = [...hits.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([dir, count]) => ({ dir, hits: count }))

  return {
    sessionId: input.sessionId,
    namespace: input.namespace,
    ...(title === undefined ? {} : { title }),
    ...(firstForwarded && !manualTitle ? { forwardedTitle: true } : {}),
    firstAsk: asks[0] ?? '',
    lastAsk: asks[asks.length - 1] ?? '',
    hotPaths,
    lastActiveAt,
    state,
    ...(waitingFor === undefined ? {} : { waitingFor }),
  }
}
