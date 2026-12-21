/**
 * superdsh_sessions：只读的会话候选工具。
 *
 * 它是路由链里唯一不改变运行时状态的部件，用来验证三件关键假设——
 * 工作卡投影成立、输出 schema 被工具服务接受、模型能读懂候选列表。
 * 候选收集与 pre-step 路由共用 `catalog.ts`。
 */

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

import { asSession, collectCards, cwdOf, MAX_PERSISTED_SESSIONS } from './catalog.js'
import { log } from '../log.js'
import { namespaceOfSession } from './namespace.js'
import { buildSessionList, formatSessionList, type SessionListValue } from './view.js'

export { MAX_PERSISTED_SESSIONS } from './catalog.js'
export const SESSIONS_TOOL_NAME = 'superdsh_sessions'

interface ToolsServiceLike {
  register?: (definition: ToolDefinition) => (() => void) | void
}

export interface RouteToolContext {
  get?: (name: string) => unknown
  tools?: ToolsServiceLike
  effect?: (setup: () => (() => void) | void) => void
}

const PARAMETERS = {
  type: 'object',
  properties: {
    request: {
      type: 'string',
      description:
        '当前用户请求的原文（越完整越准）。给出后会按路径命中、关键词重合、时间邻近给候选打分，并给出 attach / new / ask 的路由建议。不提供则只列出候选。',
    },
  },
  additionalProperties: false,
} as const

const HOT_PATH_SCHEMA = {
  type: 'object',
  properties: {
    dir: { type: 'string' },
    hits: { type: 'integer' },
  },
  required: ['dir', 'hits'],
  additionalProperties: false,
} as const

const ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    current: { type: 'boolean' },
    state: { type: 'string', enum: ['running', 'idle', 'interrupted', 'waiting'] },
    firstAsk: { type: 'string' },
    lastAsk: { type: 'string' },
    hotPaths: { type: 'array', items: HOT_PATH_SCHEMA },
    lastActiveAt: { type: 'number' },
    title: { type: 'string' },
    waitingFor: { type: 'string' },
    score: { type: 'number' },
    because: { type: 'array', items: { type: 'string' } },
  },
  required: ['sessionId', 'current', 'state', 'firstAsk', 'lastAsk', 'hotPaths', 'lastActiveAt'],
  additionalProperties: false,
} as const

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    namespace: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['key', 'root'],
      additionalProperties: false,
    },
    currentSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    sessions: { type: 'array', items: ENTRY_SCHEMA },
    decision: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['attach', 'new', 'ask'] },
        target: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['kind', 'reason'],
      additionalProperties: false,
    },
  },
  required: ['namespace', 'currentSessionId', 'sessions'],
  additionalProperties: false,
} as const

function toolsOf(ctx: RouteToolContext): ToolsServiceLike | null {
  if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') return ctx.tools
  let value: unknown
  try {
    value = ctx.get?.('tools')
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null || typeof (value as ToolsServiceLike).register !== 'function') {
    return null
  }
  return value as ToolsServiceLike
}

/**
 * 构造工具定义。传入 ctx 是为了在 execute 时取会话服务；工具本身只读。
 */
export function sessionsToolDefinition(ctx: RouteToolContext): ToolDefinition {
  return {
    name: SESSIONS_TOOL_NAME,
    description:
      '列出当前工作目录（命名空间）下的会话候选，每项是从事件投影出的工作卡：在问什么、碰过哪些目录、是否在跑/在等。可选传入 request，会按路径命中、关键词重合、时间邻近给候选打分并给出 attach / new / ask 的路由建议。只读，不切换也不修改任何会话。',
    // 原始 JSON Schema：工具服务直接按它校验参数，不走 defineTool 的 author spec 转换。
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    output: {
      schema: OUTPUT_SCHEMA as unknown as ToolDefinition['output']['schema'],
      render: (_args, value) => [
        { type: 'text', text: formatSessionList(value as unknown as SessionListValue, Date.now()) },
      ],
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      const rawArgs = typeof args === 'object' && args !== null ? (args as { request?: unknown }) : {}
      const request = typeof rawArgs.request === 'string' ? rawArgs.request : undefined

      const current = asSession(exec.agent?.session as unknown)
      if (current === null) {
        throw new Error('superdsh_sessions: no current session on this execution')
      }

      const namespace = namespaceOfSession(cwdOf(current))
      if (namespace === null) {
        throw new Error('superdsh_sessions: current session has no working directory (header.cwd)')
      }

      const cards = await collectCards(ctx, current, namespace, exec.signal)

      return buildSessionList({
        namespace,
        currentSessionId: current.id,
        cards,
        ...(request === undefined ? {} : { request }),
        now: Date.now(),
      })
    },
  }
}

/** 注册工具。失败只打日志不抛错：路由工具缺席不应该拖垮 profile。 */
export function applySessionsTool(ctx: RouteToolContext): boolean {
  const service = toolsOf(ctx)
  if (service === null) {
    log('[superdsh] sessions tool: tools service unavailable, skipped')
    return false
  }

  try {
    const definition = sessionsToolDefinition(ctx)
    const dispose = service.register?.(definition)
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[superdsh] sessions tool: register failed (${message})`)
    return false
  }

  log(`[superdsh] sessions tool registered: ${SESSIONS_TOOL_NAME}`)
  return true
}
