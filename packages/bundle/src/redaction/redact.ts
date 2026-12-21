/**
 * 把密钥从会被复制、被分享的文本里擦掉。
 *
 * **只用于日志、遥测导出、给人看的摘要，不用于会话日志与模型可见历史。**
 * 这是刻意的边界：模型要靠原文继续执行，审批人要看原文才能决定；而日志会被
 * 长期保留、贴进 issue、同步到别的机器——那里才是真风险。
 *
 * 移植自 `SuperAgent0/superagent/core/redact.py`（规则、顺序、掩码 `***` 保持一致）。
 * 宁可误伤（把 `token=parser` 也遮掉），也不要漏掉——遮错只是难看，漏掉是事故。
 */

export const MASK = '***'

const KEYWORDS =
  '(?:api[_-]?key|apikey|access[_-]?key|auth[_-]?token|client[_-]?secret' +
  '|private[_-]?key|secret(?:[_-]?key)?|token|password|passwd|pwd)'

// KEY=value / "key": "value" / $env:KEY = "value" / export KEY=value
// 未加引号的值不吞引号，否则 `"TOKEN=x"` 会被遮成 `"TOKEN=***`，引号不配对。
const ASSIGNMENT = new RegExp(
  `((?:export\\s+|\\$env:)?["']?${KEYWORDS}["']?\\s*[=:]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^"'\\s;&|]+)`,
  'gi',
)

// --token xxx / --password=xxx（只认带密钥语义的开关名）
const FLAG = new RegExp(
  `(--?(?:${KEYWORDS})\\s*=?\\s*)("[^"\\n]*"|'[^'\\n]*'|[^"'\\s;&|]+)`,
  'gi',
)

const BEARER = /(bearer\s+)([A-Za-z0-9._-]{8,})/gi

const URL_CREDENTIALS = /(:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g

const KNOWN: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}/g, `sk-${MASK}`],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, `gh${MASK}`],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, `github_pat_${MASK}`],
  [/\bAKIA[0-9A-Z]{16}\b/g, `AKIA${MASK}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, `jwt.${MASK}`],
]

/** 擦掉文本中的密钥。幂等。 */
export function scrub(text: string): string {
  if (!text) return text
  let result = text

  // 先处理 Bearer：否则 `Bearer sk-xxx` 会先被已知前缀规则改成 `Bearer sk-***`，
  // 露出「这是个 sk- 密钥」的形状。
  result = result.replace(BEARER, (_match, prefix: string) => prefix + MASK)
  for (const [pattern, replacement] of KNOWN) {
    result = result.replace(pattern, replacement)
  }
  result = result.replace(ASSIGNMENT, (_match, prefix: string) => prefix + MASK)
  result = result.replace(FLAG, (_match, prefix: string) => prefix + MASK)
  result = result.replace(
    URL_CREDENTIALS,
    (_match, prefix: string, _secret: string, suffix: string) => prefix + MASK + suffix,
  )
  return result
}

/**
 * 给终端展示用：只清洗指定字段，其余原样保留（浅拷贝，不改入参）。
 * 默认字段与 Python 版一致：command / reason / summary。
 */
export function scrubFields<T extends object>(
  payload: T,
  fields: readonly string[] = ['command', 'reason', 'summary'],
): T {
  const cleaned: Record<string, unknown> = { ...(payload as Record<string, unknown>) }
  for (const field of fields) {
    const value = cleaned[field]
    if (typeof value === 'string') cleaned[field] = scrub(value)
  }
  return cleaned as T
}

const MAX_DEPTH = 12

/**
 * 递归清洗一个 JSON 风格的值里的字符串（普通对象/数组会被复制）。
 * Error、Date、Map 等非普通对象原样保留，避免破坏日志格式器对它们的处理。
 * 入参不会被修改。
 */
export function scrubValue(value: unknown, seen = new WeakMap<object, unknown>(), depth = 0): unknown {
  if (typeof value === 'string') return scrub(value)
  if (typeof value !== 'object' || value === null) return value
  if (depth >= MAX_DEPTH) return value
  if (seen.has(value)) return seen.get(value)

  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (const item of value) copy.push(scrubValue(item, seen, depth + 1))
    return copy
  }

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value

  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = scrubValue(item, seen, depth + 1)
  }
  return copy
}

export interface TelemetryRecordLike {
  readonly body?: unknown
  readonly [key: string]: unknown
}

/**
 * 遥测导出副本的脱敏：只清洗 `body`（事件 payload 的深拷贝），不动信封/身份属性。
 * 返回新对象，不修改入参；原始会话日志从来不会被触碰。
 */
export function redactTelemetryRecord<T extends TelemetryRecordLike>(record: T): T {
  if (typeof record !== 'object' || record === null) return record
  const body = scrubValue(record.body)
  if (body === record.body) return record
  return { ...record, body }
}

/** 生成一个先脱敏再输出的日志函数。 */
export function createRedactingLog(sink: (line: string) => void = (line) => console.log(line)): (line: string) => void {
  return (line: string) => sink(scrub(String(line)))
}
