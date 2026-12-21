/**
 * 命令分段：把一行 shell 拆成「可以独立判定的执行段」。
 *
 * 这是整个分级器的地基。拆错，后面全错——而且是**以安全为代价的错**：
 * 少拆一段，藏在后面的 `format C:` 就会被整条放行。
 *
 * 契约（按优先级）：
 *
 * 1. **只在深度 0 分段**。`;`、`|`、`&&`、换行 是分隔符，但出现在引号、
 *    `$( )`、`( )`、`{ }` 内部时不是。
 * 2. **不丢内容**。返回的每一段都是原文的连续切片（已 trim），
 *    `start`/`end` 指向原文下标，供审批卡片高亮。分隔符本身不属于任何段。
 * 3. **永不抛错**。用户会在输入框里敲半条命令。未闭合的引号、悬空的 `|`，
 *    都按「剩余内容算一段」处理——分级器要给出判断，不是崩掉。
 * 4. **空白返回空数组**。`classify` 据此判 deny（空命令没有可执行的东西）。
 *
 * 已知取舍：单个 `&`（cmd.exe 的顺序执行符）**不**当分隔符。
 * 因为 PowerShell 里它是调用运算符（`& "C:\x.exe"`），拆开会让后者变成
 * 一个孤立的路径段。不拆的后果是整段按第一个词判定，通常落到「不认识 → ask」，
 * 失败方向偏保守。
 *
 * 不处理：PowerShell here-string（`@"..."@`）、多行续行符。
 */

export interface Segment {
  /** 段的原文（已 trim，保留内部所有字符，包括引号）。 */
  readonly text: string
  /** 在原始命令中的起始下标（指向 trim 后的第一个字符）。 */
  readonly start: number
  /** 结束下标（不含），即最后一个字符的下一位。 */
  readonly end: number
  /**
   * 整段是否就是一个字符串字面量（首尾是配对引号，中间无未转义引号）。
   * `"just a string"` → true；`echo "x"` → false。
   * 字面量段没有任何副作用，直接 allow。
   */
  readonly literal: boolean
}

/** 整段是双引号字符串，内部允许 `\"` 转义。 */
const DOUBLE_QUOTED = /^"(?:[^"\\]|\\.)*"$/
/** PowerShell 的单引号不做转义，内部不能再有单引号。 */
const SINGLE_QUOTED = /^'[^']*'$/

function isLiteral(text: string): boolean {
  return DOUBLE_QUOTED.test(text) || SINGLE_QUOTED.test(text)
}

/**
 * 拆分一行命令。
 *
 * @param command - 原始命令行，可能含多语句、管道、引号、括号
 * @returns 按出现顺序排列的执行段；空白输入返回 `[]`
 */
export function splitSegments(command: string): Segment[] {
  const segments: Segment[] = []
  let quote: '"' | "'" | null = null
  let depth = 0
  let escaped = false
  let start = 0

  const push = (end: number): void => {
    const raw = command.slice(start, end)
    const lead = raw.length - raw.trimStart().length
    const text = raw.trim()
    if (text.length === 0) return
    const from = start + lead
    segments.push({ text, start: from, end: from + text.length, literal: isLiteral(text) })
  }

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!

    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== null) {
      if (ch === '\\' && quote === '"') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '{') {
      depth += 1
      continue
    }
    if (ch === ')' || ch === '}') {
      if (depth > 0) depth -= 1
      continue
    }
    if (depth > 0) continue

    if (ch === ';' || ch === '\n' || ch === '\r') {
      push(i)
      start = i + 1
      continue
    }
    if (ch === '|' || ch === '&') {
      const paired = command[i + 1] === ch
      // 单个 `&` 是 PowerShell 的调用运算符，不拆（见文件头「已知取舍」）。
      if (ch === '&' && !paired) continue
      push(i)
      if (paired) i += 1
      start = i + 1
    }
  }

  push(command.length)
  return segments
}

/**
 * 把一段切成 argv。
 *
 * 与普通 whitespace split 的区别：
 * - 引号内的空格不切分，且**去掉外层引号**（`echo "a b"` → `['echo', 'a b']`）；
 * - 双引号内的 `\"` `\\` 还原；单引号内原样保留（PowerShell 语义）；
 * - `-f`、`-Path` 这类开关原样保留（判定只看程序名与路径，不做 getopt 解析）。
 */
export function tokenize(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null
  let escaped = false

  for (const ch of segment) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote !== null) {
      if (ch === '\\' && quote === '"') {
        escaped = true
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }

  if (started) tokens.push(current)
  return tokens
}
