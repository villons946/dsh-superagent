/**
 * 脱敏出口：只挂「会被复制、被分享」的两处，且都不改写 durable 事件。
 *
 * 1. `session-telemetry/record`（waterfall）：遥测导出前的唯一必经之路，
 *    改的是导出副本；原始 session log 不变。
 * 2. Cordis logger 的 exporter：日志控制台/文件/diagnostics 缓冲的出口。
 *    包裹安装时已存在的 exporter；安装后新注册的 exporter 需要再包一次
 *    （或让调用方使用 `createRedactingLog` 自带的 sink）。
 *
 * 边界：**不碰** `tool/result`、`assistant/message`、session log、审批卡片——
 * 模型要靠原文继续执行，审批人要看原文才能决定。
 * 工具结果摘要没有全局 presentResult 钩子（presenter 在工具定义里），
 * 需要的展示层用 `scrubFields` / `scrub`。
 */

import {
  createRedactingLog,
  redactTelemetryRecord,
  scrubValue,
  type TelemetryRecordLike,
} from './redact.js'

export type LogSink = (line: string) => void

interface LoggerServiceLike {
  exporters?: unknown
}

export interface RedactionContext {
  on(
    event: 'session-telemetry/record',
    listener: (record: unknown, next: () => unknown) => unknown,
  ): void
  get?: (name: string) => unknown
  logger?: unknown
  root?: { logger?: unknown }
}

export interface RedactionOptions {
  /** 本插件诊断行的落点（默认 console.log；输出前仍会脱敏）。 */
  readonly logSink?: LogSink
}

export interface RedactionReport {
  readonly exporters: number
  readonly telemetry: boolean
  readonly loggerService: boolean
}

const wrappedExporters = new WeakSet<object>()

function loggerServiceOf(ctx: RedactionContext): LoggerServiceLike | null {
  const candidates: unknown[] = []
  try {
    candidates.push(ctx.logger)
  } catch {
    // Cordis 代理可能拒绝直接属性访问
  }
  try {
    candidates.push(ctx.root?.logger)
  } catch {
    // 同上
  }
  try {
    candidates.push(ctx.get?.('logger'))
  } catch {
    // 同上
  }
  for (const value of candidates) {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) continue
    const exporters = (value as LoggerServiceLike).exporters
    if (exporters !== undefined && exporters !== null) return value as LoggerServiceLike
  }
  return null
}

function exportersOf(service: LoggerServiceLike): unknown[] {
  const exporters = service.exporters
  if (exporters instanceof Map) return [...exporters.values()]
  if (exporters !== null && typeof exporters === 'object') {
    if (Symbol.iterator in exporters) return [...(exporters as Iterable<unknown>)]
    return Object.values(exporters as Record<string, unknown>)
  }
  return []
}

function scrubLogMessage(message: unknown): unknown {
  if (typeof message !== 'object' || message === null) return message
  const record = message as { args?: unknown }
  if (!Array.isArray(record.args)) return message
  return { ...(message as Record<string, unknown>), args: record.args.map((arg) => scrubValue(arg)) }
}

/** 包裹一个 Cordis exporter：日志消息在进入 sink 前脱敏。返回是否新包裹。 */
export function wrapExporter(exporter: unknown): boolean {
  if ((typeof exporter !== 'object' && typeof exporter !== 'function') || exporter === null) return false
  if (wrappedExporters.has(exporter)) return false
  const target = exporter as { export?: unknown }
  if (typeof target.export !== 'function') return false
  const original = target.export as (this: unknown, message: unknown) => void
  try {
    target.export = function (this: unknown, message: unknown): void {
      original.call(this, scrubLogMessage(message))
    }
  } catch {
    return false
  }
  wrappedExporters.add(exporter)
  return true
}

export function installRedaction(ctx: RedactionContext, options: RedactionOptions = {}): RedactionReport {
  const log = createRedactingLog(options.logSink ?? ((line) => console.log(line)))

  let exporters = 0
  const service = loggerServiceOf(ctx)
  if (service !== null) {
    for (const exporter of exportersOf(service)) {
      if (wrapExporter(exporter)) exporters += 1
    }
  }

  let telemetry = false
  try {
    ctx.on('session-telemetry/record', (_record, next) => {
      const record = next()
      if (typeof record !== 'object' || record === null) return record
      return redactTelemetryRecord(record as TelemetryRecordLike)
    })
    telemetry = true
  } catch {
    // 事件不可用时只是少一个出口，不阻断装载
  }

  log(
    `[superdsh] redaction active · exporters=${exporters} · telemetry=${telemetry ? 'on' : 'off'}${service === null ? ' · logger service unavailable' : ''}`,
  )
  return { exporters, telemetry, loggerService: service !== null }
}
