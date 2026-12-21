/**
 * `superdsh_reference`：引用另一个会话（只取卡片或让子代理取结论），并在当前会话留痕。
 *
 * 不合并历史：card 模式只把目标工作卡作为工具结果注入当前会话；digest 模式
 * 由子代理阅读目标会话摘录并只返回结论。
 */

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

import { log } from '../log.js'
import { referenceSession, type ReferenceMode, type ReferenceResult } from './reference.js'

export const REFERENCE_TOOL_NAME = 'superdsh_reference'

interface ToolsServiceLike {
  register?: (definition: ToolDefinition) => (() => void) | void
}

export interface ReferenceToolContext {
  get?: (name: string) => unknown
  tools?: ToolsServiceLike
  effect?: (setup: () => (() => void) | void) => void
}

const PARAMETERS = {
  type: 'object',
  properties: {
    sessionId: {
      type: 'string',
      description: '被引用的目标会话 id（可以是活会话或已落盘的会话，可跨目录）。',
    },
    mode: {
      type: 'string',
      enum: ['card', 'digest'],
      description:
        'card（默认）：只取目标会话的工作卡注入当前会话；digest：起一个子代理阅读目标会话摘录，只把结论带回来。',
    },
    question: {
      type: 'string',
      description: 'digest 模式下希望子代理回答的问题；省略时问「这个会话在做什么、当前结论与待办」。',
    },
  },
  required: ['sessionId'],
  additionalProperties: false,
} as const

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['card', 'digest'] },
    sessionId: { type: 'string' },
    namespace: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['key', 'root'],
      additionalProperties: false,
    },
    crossNamespace: { type: 'boolean' },
    recorded: { type: 'boolean' },
    title: { type: 'string' },
    firstAsk: { type: 'string' },
    lastAsk: { type: 'string' },
    hotPaths: {
      type: 'array',
      items: {
        type: 'object',
        properties: { dir: { type: 'string' }, hits: { type: 'integer' } },
        required: ['dir', 'hits'],
        additionalProperties: false,
      },
    },
    state: { type: 'string' },
    lastActiveAt: { type: 'number' },
    conclusion: { type: 'string' },
    question: { type: 'string' },
    subagentId: { type: 'string' },
    stopReason: { type: 'string' },
  },
  required: ['mode', 'sessionId', 'namespace', 'crossNamespace', 'recorded'],
  additionalProperties: false,
} as const

function toolsOf(ctx: ReferenceToolContext): ToolsServiceLike | null {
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

function formatReference(value: ReferenceResult): string {
  const scope = value.crossNamespace ? '跨目录' : '同目录'
  const trace = value.recorded ? '已在本会话记录引用留痕' : '留痕未写入（会话模块不可用）'
  if (value.mode === 'digest') {
    return [
      `引用汇聚：${value.sessionId}（${scope}；子代理 ${value.subagentId ?? '未知'}，结束原因 ${value.stopReason || '未知'}）`,
      `问题：${value.question ?? ''}`,
      '结论：',
      value.conclusion ?? '',
      trace,
    ].join('\n')
  }
  const hotPaths =
    value.hotPaths === undefined || value.hotPaths.length === 0
      ? '无'
      : value.hotPaths.map((p) => `${p.dir}(${p.hits})`).join('、')
  return [
    `引用会话卡片：${value.sessionId}（${scope}，状态 ${value.state ?? '未知'}）`,
    `标题：${value.title !== undefined && value.title.length > 0 ? value.title : '（无）'}`,
    `首问：${value.firstAsk ?? ''}`,
    `最近提问：${value.lastAsk ?? ''}`,
    `热点目录：${hotPaths}`,
    trace,
  ].join('\n')
}

export function referenceToolDefinition(ctx: ReferenceToolContext): ToolDefinition {
  return {
    name: REFERENCE_TOOL_NAME,
    description:
      '引用另一个会话（只读）：card 模式把目标会话的工作卡（不是历史）注入当前会话；digest 模式让一个独立子代理阅读目标会话摘录，只把结论带回来。两种模式都会在当前会话写 plugin:superdsh/reference 留痕；引用可跨目录，不修改目标会话，也不合并历史。',
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    output: {
      schema: OUTPUT_SCHEMA as unknown as ToolDefinition['output']['schema'],
      render: (_args, value) => [
        { type: 'text', text: formatReference(value as unknown as ReferenceResult) },
      ],
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      const raw = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}
      const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
      if (sessionId.trim().length === 0) throw new Error('superdsh_reference: sessionId is required')
      const modeRaw = raw.mode
      let mode: ReferenceMode | undefined
      if (modeRaw !== undefined) {
        if (modeRaw !== 'card' && modeRaw !== 'digest') throw new Error('superdsh_reference: mode must be card or digest')
        mode = modeRaw
      }
      const question = typeof raw.question === 'string' ? raw.question : undefined

      const currentSession = exec.agent?.session
      if (currentSession === undefined || currentSession === null) {
        throw new Error('superdsh_reference: no current session on this execution')
      }
      const currentCwd =
        typeof currentSession.header?.cwd === 'string' && currentSession.header.cwd.length > 0
          ? currentSession.header.cwd
          : undefined

      const result = await referenceSession(ctx, {
        currentSession,
        ...(currentCwd === undefined ? {} : { currentCwd }),
        targetSessionId: sessionId.trim(),
        ...(mode === undefined ? {} : { mode }),
        ...(question === undefined ? {} : { question }),
        ...(exec.agent === undefined ? {} : { agent: exec.agent }),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
      log(
        `[superdsh] reference: ${result.mode} ${result.sessionId}${result.subagentId === undefined ? '' : ` via ${result.subagentId}`}${result.crossNamespace ? ' · cross-namespace' : ''} · recorded=${result.recorded}`,
      )
      return result
    },
  }
}

export function applyReferenceTool(ctx: ReferenceToolContext): boolean {
  const service = toolsOf(ctx)
  if (service === null) {
    log('[superdsh] reference tool: tools service unavailable, skipped')
    return false
  }
  try {
    const definition = referenceToolDefinition(ctx)
    const dispose = service.register?.(definition)
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') ctx.effect(() => dispose)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[superdsh] reference tool: register failed (${message})`)
    return false
  }
  log(`[superdsh] reference tool registered: ${REFERENCE_TOOL_NAME}`)
  return true
}
