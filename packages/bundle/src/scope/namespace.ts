/**
 * 命名空间：把「目录」变成会话的归类标签。
 *
 * 三个词必须分清，否则后面全乱：
 * - **namespace**：一组会话的归组标签，取自规范化后的 cwd。不是会话身份，也不是授权范围。
 * - **session**：一段对话历史。不绑定目录（同一目录下可以有多个会话）。
 * - **scope**：原型 dsh-superagent 的用语，指 Mandate 允许做多大范围的活——**我们不用这个词**。
 */

import path from 'node:path'

export interface Namespace {
  /** 规范化路径的短哈希，用作稳定标识。 */
  readonly key: string
  /** 规范化后的绝对路径。 */
  readonly root: string
}

/** 路径规范化：resolve + 去掉尾部斜杠 + Windows 下统一大小写。 */
export function normalizeRoot(cwd: string): string {
  const resolved = path.resolve(cwd)
  const trimmed = resolved.replace(/[\\/]+$/, '') || resolved
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** 短哈希：够用、稳定、不依赖外部库。长度 12 足以避免同机冲突。 */
export function namespaceKey(root: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < root.length; i += 1) {
    hash ^= root.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0').slice(0, 12)
}

export function namespaceOf(cwd: string): Namespace {
  const root = normalizeRoot(cwd)
  return { key: namespaceKey(root), root }
}

/** 两个会话是否属于同一目录（等价于 key 相等，但保留可读性）。 */
export function sameNamespace(a: Namespace, b: Namespace): boolean {
  return a.key === b.key
}

/**
 * 会话的命名空间是否可由 header.cwd 推出。
 *
 * header.cwd 是会话创建时写入的，天然可重放——所以不需要自定义事件来记录目录。
 * 老会话可能没有 cwd（例如在非目录上下文创建），这种情况返回 null，由调用方决定。
 */
export function namespaceOfSession(cwd: string | undefined): Namespace | null {
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return namespaceOf(cwd)
}
