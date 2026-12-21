/**
 * 三张表：禁招、需确认、只读。
 *
 * 移植自 SuperAgent 的 `core/policy.py`。每一条都对应一次真实误判或一次真实事故，
 * **不要因为「看起来不可能用到」就删**——比如 `vssadmin`、`clear-disk` 在个人机器上
 * 一辈子用不到一次，用到的那次能毁掉整个盘。
 *
 * 维护规则：
 * 1. 新增一条规则时，同时加一条测试（`test/policy.test.ts`）。
 * 2. 不确定放哪张表，就放 `ASK`——不认识当危险，比反过来安全。
 * 3. 只读表里的东西必须是「真的不改磁盘、不发网络请求」。有疑问就挪去 ASK。
 */

/** 不可逆的机器级操作。不是「有风险」，是「毁机器」。 */
export const DENY: ReadonlySet<string> = new Set([
  'format',
  'diskpart',
  'bcdedit',
  'vssadmin',
  'shutdown',
  'restart-computer',
  'stop-computer',
  'clear-disk',
  'initialize-disk',
  'remove-partition',
  'mkfs',
])

/** 能删、能移、能发布、能安装、能起进程。 */
export const ASK: ReadonlySet<string> = new Set([
  'rm',
  'del',
  'erase',
  'rmdir',
  'rd',
  'remove-item',
  'ri',
  'mv',
  'move',
  'mi',
  'rename-item',
  'ren',
  'copy',
  'copy-item',
  'cp',
  'robocopy',
  'xcopy',
  'curl',
  'wget',
  'iwr',
  'invoke-webrequest',
  'invoke-restmethod',
  'start-process',
  'start-job',
  'kill',
  'taskkill',
  'stop-process',
  'schtasks',
  'sc',
  'reg',
  'net',
  'icacls',
  'takeown',
  'chmod',
  'chown',
  'sudo',
  'runas',
  'docker',
  'ssh',
  'npm',
  'yarn',
  'pnpm',
  'conda',
  'pip',
  'pip3',
  'uv',
  'git',
  'cmd',
  'powershell',
  'pwsh',
  'wsl',
])

/**
 * 只读、纯本地，或写入已被路径策略约束的操作。
 *
 * 注意 `mkdir` / `touch` / `new-item` 在这里：它们**创建**但不**删除**，
 * 且创建位置受 jail 约束。破坏性的删除一律在 `ASK`。
 */
export const ALLOW: ReadonlySet<string> = new Set([
  // shell 内建与常见命令
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'sort', 'uniq', 'tree',
  'file', 'stat', 'pwd', 'whoami', 'hostname', 'date', 'echo', 'write-output',
  'write-host', 'printf', 'true', 'sleep', 'which', 'where', 'basename',
  'dirname', 'touch', 'mkdir', 'md', 'ni', 'new-item',
  // 搜索
  'rg', 'grep', 'findstr', 'find', 'select-string', 'sls', 'fd',
  // 文本处理
  'jq', 'cut', 'awk', 'sed',
  // 运行时与测试
  'python', 'python3', 'py', 'node', 'tsc', 'cargo', 'go', 'make', 'pytest',
  // 只读为主的 PowerShell 命令
  'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'gi', 'get-location',
  'gl', 'test-path', 'join-path', 'split-path', 'resolve-path', 'select-object',
  'where-object', 'sort-object', 'measure-object', 'group-object',
  'format-table', 'ft', 'format-list', 'fl', 'out-string',
  'convertto-json', 'convertfrom-json', 'foreach-object', 'get-date',
  'get-process', 'gps', 'set-location', 'sl', 'push-location', 'pop-location',
  'set-content', 'sc-content', 'add-content', 'out-file', 'get-unique',
  'compare-object', 'get-itemproperty', 'get-command', 'start-sleep', 'get-help',
])

/** git 的只读子命令。 */
export const SAFE_GIT: ReadonlySet<string> = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'remote', 'config', 'ls-files',
])

/** git 的改动/联网子命令。 */
export const ASK_GIT: ReadonlySet<string> = new Set([
  'push', 'pull', 'fetch', 'clone', 'clean', 'reset', 'checkout', 'rebase', 'merge', 'submodule',
])

/**
 * PowerShell 的动词-名词命名足够稳定，可以按前缀信任无害动词。
 * 破坏性动词（Remove-/Stop-/Clear-…）不在前缀表里，会被 `ASK`/`DENY` 先接走。
 */
export const ALLOW_PREFIXES: readonly string[] = [
  'get-', 'test-', 'measure-', 'format-', 'out-', 'write-', 'select-',
  'where-', 'sort-', 'group-', 'foreach-', 'convertto-', 'convertfrom-',
  'compare-', 'tee-', 'join-', 'split-', 'resolve-', 'push-', 'pop-',
]

/** 控制流关键字：语句块内部已被单独拆段判定，这里本身没有副作用。 */
export const CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  'if', 'elseif', 'else', 'foreach', 'for', 'while', 'do', 'until', 'switch',
  'try', 'catch', 'finally', 'function', 'filter', 'param', 'begin',
  'process', 'end', 'return', 'break', 'continue', 'throw', 'trap',
])
