/**
 * `superdsh_fork`：模型可调用的 fork 工具。
 *
 * 只暴露「从哪个会话、切在哪、为什么分叉」；目标目录固定为源目录同级
 * `<name>-fork-<n>`，不允许任意路径（跨目录 fork 禁止）。
 */

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

import { log } from '../log.js'
import { forkSession, type ForkResult } from './fork.js'
import type { CopyMode } from './workspace.js'

export const FORK_TOOL_NAME = 'superdsh_fork'

interface ToolsServiceLike {
  register?: (definition: ToolDefinition) => (() => void) | void
}

export interface ForkToolContext {
  get?: (name: string) => unknown
  tools?: ToolsServiceLike
  effect?: (setup: () => (() => void) | void) => void
}

const COPY_MODES: readonly CopyMode[] = ['worktree', 'copy', 'none']

const PARAMETERS = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      description: '为什么分叉（人类可读，写进 FORK.md 与 fork 事件）。',
    },
    fromSession: {
      type: 'string',
      description: '源会话 id；省略则 fork 当前会话。',
    },
    atSeq: {
      type: 'integer',
      description: 'fork 点（源会话日志的 inclusive seq）；省略则取最近一个 turn/end。',
    },
    copyDir: {
      type: 'string',
      enum: ['worktree', 'copy', 'none'],
      description: '工作目录复制方式；省略时 git 仓库用 worktree，普通目录用过滤复制。',
    },
  },
  required: ['label'],
  additionalProperties: false,
} as const

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    dir: { type: 'string' },
    copy: { type: 'string', enum: ['worktree', 'copy', 'none'] },
    atSeq: { type: 'integer' },
    turn: { type: 'integer' },
    parentSessionId: { type: 'string' },
    excluded: { type: 'array', items: { type: 'string' } },
    forkMd: { type: 'string' },
  },
  required: ['sessionId', 'dir', 'copy', 'atSeq', 'turn', 'parentSessionId', 'excluded', 'forkMd'],
  additionalProperties: false,
} as const

function toolsOf(ctx: ForkToolContext): ToolsServiceLike | null {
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

function formatFork(result: ForkResult): string {
  const excluded = result.excluded.length === 0 ? '无' : result.excluded.join('、')
  return [
    `已创建 fork 会话：${result.sessionId}`,
    `目录：${result.dir}（${result.copy}）`,
    `fork 点：seq ${result.atSeq}（turn ${result.turn}）；来源会话：${result.parentSessionId}`,
    result.forkMd.length > 0 ? `FORK.md：${result.forkMd}；排除文件：${excluded}` : '未复制目录（copy=none），未写 FORK.md',
  ].join('\n')
}

export function forkToolDefinition(ctx: ForkToolContext): ToolDefinition {
  return {
    name: FORK_TOOL_NAME,
    description:
      '把当前会话 fork 到一个独立的同级目录：复制会话前缀到最近回合边界，git 仓库用 worktree、普通目录用过滤复制，写 FORK.md，并在新会话记录 plugin:superdsh/fork。用于探索互斥路线；要汇合的多方向工作请用 subagent 而不是 fork。',
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    output: {
      schema: OUTPUT_SCHEMA as unknown as ToolDefinition['output']['schema'],
      render: (_args, value) => [
        { type: 'text', text: formatFork(value as unknown as ForkResult) },
      ],
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      const raw = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}
      const label = typeof raw.label === 'string' ? raw.label : ''
      if (label.trim().length === 0) throw new Error('superdsh_fork: label is required')
      const currentSessionId = exec.agent?.session?.id
      const atSeq = raw.atSeq
      if (atSeq !== undefined && (typeof atSeq !== 'number' || !Number.isInteger(atSeq) || atSeq < 0)) {
        throw new Error('superdsh_fork: atSeq must be a non-negative integer')
      }
      const copyRaw = raw.copyDir
      let copyDir: CopyMode | undefined
      if (copyRaw !== undefined) {
        if (typeof copyRaw !== 'string' || !COPY_MODES.includes(copyRaw as CopyMode)) {
          throw new Error('superdsh_fork: copyDir must be one of worktree / copy / none')
        }
        copyDir = copyRaw as CopyMode
      }
      const fromSession =
        typeof raw.fromSession === 'string' && raw.fromSession.trim().length > 0
          ? raw.fromSession.trim()
          : typeof currentSessionId === 'string'
            ? currentSessionId
            : undefined
      if (fromSession === undefined) throw new Error('superdsh_fork: no current session and fromSession not provided')

      return forkSession(ctx, {
        fromSession,
        label,
        ...(atSeq === undefined ? {} : { atSeq }),
        ...(copyDir === undefined ? {} : { copyDir }),
      })
    },
  }
}

export function applyForkTool(ctx: ForkToolContext): boolean {
  const service = toolsOf(ctx)
  if (service === null) {
    log('[superdsh] fork tool: tools service unavailable, skipped')
    return false
  }
  try {
    const definition = forkToolDefinition(ctx)
    const dispose = service.register?.(definition)
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') ctx.effect(() => dispose)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[superdsh] fork tool: register failed (${message})`)
    return false
  }
  log(`[superdsh] fork tool registered: ${FORK_TOOL_NAME}`)
  return true
}
