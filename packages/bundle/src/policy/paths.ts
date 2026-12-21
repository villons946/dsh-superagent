/**
 * 路径相关的判定：什么样的 token 算路径、它是不是越界了。
 *
 * 这里的每条规则都对应一次误报：
 * - Windows 上 `/c` 是开关，不是路径（曾被解析成 `E:\c` 报越界）
 * - `-Path` 是开关名，不是路径
 * - 相对路径要按 cwd 解析，不是按进程启动目录
 */

import path from 'node:path'

import type { PolicyOptions } from './types.js'

/**
 * 这个 token 看起来像路径吗？
 *
 * 判据是「值得花一次 resolve 去检查」，不是「语法上是路径」。
 * 漏判的代价是漏检查（越界不升级），多判的代价是一次无害的 resolve。
 */
export function looksLikePath(token: string, platform: PolicyOptions['platform']): boolean {
  if (token.length === 0) return false
  if (token.startsWith('-')) return false

  if (platform === 'win32') {
    // `/c`、`/delete`、`/w:C:` 都是开关，不是路径。
    if (token.startsWith('/') || token.startsWith('\\')) return false
    return (
      token.includes(':') ||
      token.startsWith('~') ||
      token.startsWith('.\\') ||
      token.startsWith('./') ||
      token.startsWith('..\\') ||
      token.startsWith('../')
    )
  }

  return (
    token.startsWith('/') ||
    token.startsWith('\\') ||
    token.startsWith('~') ||
    token.startsWith('..') ||
    token.startsWith('.') ||
    token.includes('/')
  )
}

/** 解析后的绝对路径是否落在任一 root 内（大小写按平台归一）。 */
export function isInsideRoots(target: string, roots: readonly string[]): boolean {
  const norm = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value

  const resolved = norm(path.resolve(target))
  return roots.some((root) => {
    const base = norm(path.resolve(root))
    const relative = path.relative(base, resolved)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  })
}

/**
 * 越界则返回解析后的绝对路径，否则返回 null。
 *
 * @param token - 已通过 `looksLikePath` 的 token
 */
export function outsideRoots(token: string, options: PolicyOptions): string | null {
  const resolved = path.resolve(options.cwd, token)
  return isInsideRoots(resolved, options.roots) ? null : resolved
}
