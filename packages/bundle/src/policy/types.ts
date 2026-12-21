/**
 * 命令分级的类型契约。
 *
 * 这里刻意先只定义类型、不实现：43 个用例是从 SuperAgent 的 Python 版
 * 逐条搬过来的，它们是**行为规格**。先让规格变红，再让实现变绿。
 */

export type Level = 'allow' | 'ask' | 'deny'

export interface Verdict {
  level: Level
  /** 面向人的一句话，会进审批卡片与模型可见的拒绝理由。 */
  reason: string
  /** 拆出来的执行段（argv），审批时展示更精确。 */
  argv?: readonly string[]
}

export interface PolicyOptions {
  /** 命令执行的当前目录。 */
  cwd: string
  /** 允许触碰的根（绝对路径）。根外的写操作会被升级。 */
  roots: readonly string[]
  platform: 'win32' | 'posix'
}
