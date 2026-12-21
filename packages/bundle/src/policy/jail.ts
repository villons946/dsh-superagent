/**
 * 路径监狱：把相对路径解析到工作目录，并确保结果落在允许的根内。
 *
 * 与 Python 版的 `tools/base.py:jail()` 同义，但这里只依赖 options，
 * 不依赖具体的 Config 对象——便于测试。
 */

import path from 'node:path'

import type { PolicyOptions } from './types.js'

/**
 * 解析并校验路径。
 * @throws Error 当结果落在所有 roots 之外
 */
export function jail(target: string, options: PolicyOptions): string {
  const resolved = path.resolve(options.cwd, target)
  const inside = options.roots.some((root) => {
    const normalizedRoot = path.resolve(root)
    const relative = path.relative(normalizedRoot, resolved)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  })
  if (!inside) throw new Error(`path escapes the allowed roots: ${resolved}`)
  return resolved
}
