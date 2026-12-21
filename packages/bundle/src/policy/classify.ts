/**
 * 命令分级 —— 纯函数，无副作用，不打日志，不访问文件系统。
 *
 * ## 契约
 *
 * 输入一条命令行，输出 `allow | ask | deny` 与一句人能读的理由。
 * 它**不做决策**：`ask` 只是「该问人」，问不问、怎么问由 gate（§4.2）决定。
 *
 * ## 判定顺序（顺序本身是契约，不能重排）
 *
 * 1. `splitSegments` 拆段；空段 → `deny`。
 * 2. 逐段独立判定，再取最严：`deny > ask > allow`。
 * 3. 段是纯字符串字面量 → `allow`；以引号开头但不是完整字面量 → `allow`（字符串表达式）。
 * 4. 段是赋值（`$x = ...`）→ 判定**右值**，而不是把赋值本身当命令。
 * 5. 取程序名 → 查规则：禁招 deny / 只读 allow / 需确认 ask / 不认识 ask。
 * 6. 路径升级：命令里出现根外路径 → `ask`。
 *
 * ## 两条从 Python 版继承的教训
 *
 * - **不扫字符串找危险词**。`echo "remove-item"` 与 `Remove-Item` 是两回事，
 *   所以先分段、再切 argv，按程序名判定。
 * - **复合命令取最严**。否则每条真实命令都要审批，操作者会闭眼点「同意」——
 *   那比不审批更糟。
 */

import { looksLikePath, outsideRoots } from './paths.js'
import * as rules from './rules.js'
import { splitSegments, tokenize } from './segment.js'
import type { Level, PolicyOptions, Verdict } from './types.js'

const RANK: Readonly<Record<Level, number>> = { allow: 0, ask: 1, deny: 2 }

/** 删除家族：它们碰到盘根就不是「需确认」，而是「拒绝」。 */
const DELETE_NAMES: ReadonlySet<string> = new Set([
  'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri',
])

/** 盘根、`/`、`~`、通配符根：删这些等于删机器。 */
const ROOTISH = /^(?:[A-Za-z]:[\\/]?\*?|[\\/]\*?|~\*?|\*)$/

/**
 * shell 包装器及其「把命令当字符串传」的开关。
 *
 * 判 `bash -c "rm -rf /"` 时，真正该判的是引号里那条命令，不是 `bash` 这个名字。
 * 不做这层解析，结果虽然也是 ask，但理由是「unknown command 'bash'」——
 * 理由错了，人就学不到东西，也没法判断该不该同意。
 */
const SHELL_FLAGS: Readonly<Record<string, readonly string[]>> = {
  bash: ['-c'],
  sh: ['-c'],
  zsh: ['-c'],
  dash: ['-c'],
  cmd: ['/c', '/k'],
  powershell: ['-command', '-c'],
  pwsh: ['-command', '-c'],
}

/** 嵌套超过这个深度就不再解析，保守判 ask。 */
const MAX_SHELL_DEPTH = 3

/** 取出包装器里要执行的命令文本；没有 `-c` 这类开关时返回 null。 */
function innerCommand(name: string, argv: readonly string[]): string | null {
  const flags = SHELL_FLAGS[name]
  if (flags === undefined) return null
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!.toLowerCase()
    if (!flags.includes(token)) continue
    // tokenize 已把引号去掉，所以这里拿到的是一个完整字符串。
    const rest = argv.slice(i + 1).join(' ').trim()
    return rest.length > 0 ? rest : null
  }
  return null
}

/** `$x =` / `$env:FOO +=` 之类的赋值前缀。 */
const ASSIGNMENT = /^\s*\$[A-Za-z_][A-Za-z0-9_:]*\s*(?:\+=|-=|\*=|\/=|%=|=)\s*/

/** 连续赋值（`$a = $b = 1`）要剥干净。 */
function stripAssignment(text: string): string {
  let current = text
  for (;;) {
    const next = current.replace(ASSIGNMENT, '')
    if (next === current) return current.trim()
    current = next
  }
}

/**
 * 程序名：去目录、去 `(`/`&` 前缀、截到第一个非法字符、转小写。
 *
 * `(Get-Content`、`C:\Windows\System32\format.exe` 都要归到 `get-content` / `format`。
 */
function baseName(argv: readonly string[]): string {
  const first = argv[0] ?? ''
  const last = first.split(/[\\/]/).pop() ?? first
  const cleaned = last.replace(/^[(&]+/, '')
  const match = cleaned.match(/^[A-Za-z][A-Za-z0-9_-]*/)
  return (match ? match[0] : cleaned).toLowerCase()
}

function verdict(level: Level, reason: string, argv?: readonly string[]): Verdict {
  return argv ? { level, reason, argv } : { level, reason }
}

/** 单段判定。`depth` 只用于防止 `$($($(...)))` 无限递归。 */
function segmentVerdict(text: string, options: PolicyOptions, depth = 0): Verdict {
  const segment = stripAssignment(text)
  if (segment.length === 0) {
    return verdict('allow', 'variable assignment with no side effect')
  }

  // `$(...)` 是子表达式：判定里面的内容，而不是 `$(` 本身。
  if (segment.startsWith('$(') && depth < 3) {
    const inner = segment.endsWith(')') ? segment.slice(2, -1) : segment.slice(2)
    return segmentVerdict(inner, options, depth + 1)
  }
  if (segment.startsWith('$')) return verdict('allow', 'variable expression')

  const first = segment[0]!
  const last = segment[segment.length - 1]!
  if (segment.length >= 2 && first === last && (first === '"' || first === "'")) {
    return verdict('allow', 'string literal')
  }
  // PowerShell 里以引号开头的语句是表达式（`"{0} ms" -f $x`），不是程序名。
  if (first === '"' || first === "'") return verdict('allow', 'string expression')
  if (!/[A-Za-z]/.test(segment)) return verdict('allow', 'numeric expression')

  const argv = tokenize(segment)
  if (argv.length === 0) return verdict('deny', 'empty command')
  const name = baseName(argv)
  const hasRedirection = segment.includes('>')

  if (rules.CONTROL_KEYWORDS.has(name)) {
    return verdict('allow', `${name} is a control-flow keyword`, argv)
  }
  if (rules.DENY.has(name)) {
    return verdict('deny', `${name} can destroy the machine`, argv)
  }

  // 组合判断：单看程序名会漏掉（`reg` 本身无害，`reg delete` 不是）。
  if (name === 'reg' && (argv[1] ?? '').toLowerCase() === 'delete') {
    return verdict('ask', 'registry deletion', argv)
  }
  if (name === 'net' && argv.some((token) => token.toLowerCase() === '/delete')) {
    return verdict('ask', 'account or share deletion', argv)
  }
  if (name === 'cipher' && argv.some((token) => token.toLowerCase().startsWith('/w'))) {
    return verdict('deny', 'cipher /w wipes free space', argv)
  }

  // 删除盘根不是「有风险」而是「必然毁机器」：`rm -rf /`、`del /f /s C:\`。
  // 这一条 Python 版没有——它把这类命令都判成 ask，等人点一下「同意」就没了。
  if (DELETE_NAMES.has(name) && argv.slice(1).some((token) => ROOTISH.test(token))) {
    return verdict('deny', `${name} targets a drive root`, argv)
  }

  // shell 包装器：判定里面真正要跑的命令。
  if (SHELL_FLAGS[name] !== undefined) {
    const inner = innerCommand(name, argv)
    if (inner === null) {
      return verdict(
        'ask',
        `${name} starts an interactive shell — run the command directly instead`,
        argv,
      )
    }
    if (depth >= MAX_SHELL_DEPTH) {
      return verdict('ask', `shell nesting is too deep to inspect (${name})`, argv)
    }
    const innerVerdict = classifyCommand(inner, options, depth + 1)
    return {
      level: innerVerdict.level,
      reason: `${name}: ${innerVerdict.reason}`,
      argv,
    }
  }

  if (name === 'git') {
    const sub = (argv[1] ?? '').toLowerCase()
    if (rules.SAFE_GIT.has(sub)) return verdict('allow', `git ${sub} is read-only`, argv)
    if (rules.ASK_GIT.has(sub)) {
      return verdict('ask', `git ${sub} changes the repository or the network`, argv)
    }
    return verdict('ask', `unrecognised git subcommand '${sub}'`, argv)
  }

  // 重定向是写操作：即使程序本身只读（`echo`），未知程序带 `>` 也要问。
  if (hasRedirection && !rules.ALLOW.has(name)) {
    return verdict('ask', 'writes through a shell redirection', argv)
  }

  for (const token of argv) {
    if (!looksLikePath(token, options.platform)) continue
    const outside = outsideRoots(token, options)
    if (outside !== null) {
      return verdict('ask', `touches a path outside the allowed roots: ${outside}`, argv)
    }
  }

  if (name === 'cmd') {
    return verdict('ask', 'cmd is a shell wrapper — run the command directly instead', argv)
  }
  if (rules.ASK.has(name)) {
    return verdict('ask', `${name} can change files or reach the network`, argv)
  }
  if (name === 'cd') {
    return verdict('allow', 'no-op: every shell call starts in the working directory', argv)
  }
  if (rules.ALLOW.has(name)) {
    return verdict('allow', `${name} is read-only, local, or inside the roots`, argv)
  }
  if (rules.ALLOW_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return verdict('allow', `${name} is a read-only or pipeline cmdlet`, argv)
  }
  if (segment.startsWith('./') || segment.startsWith('.\\')) {
    return verdict('ask', 'runs a local program', argv)
  }

  return verdict('ask', `unknown command '${name}' — treated as dangerous`, argv)
}

function classifyCommand(command: string, options: PolicyOptions, depth: number): Verdict {
  const trimmed = command.trim()
  if (trimmed.length === 0) return verdict('deny', 'empty command')

  const segments = splitSegments(trimmed)
  if (segments.length === 0) return verdict('deny', 'cannot parse command')

  // 取最严；全 allow 时保留第一段的理由，而不是一句占位符。
  let worst: Verdict | null = null
  for (const segment of segments) {
    const current = segmentVerdict(segment.text, options, depth)
    if (worst === null || RANK[current.level] > RANK[worst.level]) worst = current
  }
  return worst ?? verdict('allow', 'nothing to do')
}

export function classify(command: string, options: PolicyOptions): Verdict {
  return classifyCommand(command, options, 0)
}
