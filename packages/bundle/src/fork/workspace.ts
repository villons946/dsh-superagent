/**
 * fork 的工作目录准备：预检、git worktree / 过滤式复制、FORK.md、失败清理。
 *
 * 设计约束（§4.4.5）：
 * - fork 时连目录一起复制；git 仓库优先 `git worktree add`，共享对象库且能 merge 回来；
 * - 非 git 复制时排除 `node_modules` / `.venv` / `dist` / `__pycache__` / `.git` 与密钥文件；
 * - 有未提交改动时不静默复制（worktree 会丢掉它们）——直接拒绝，由人先处理；
 * - 目录超过阈值（2GB）拒绝复制；
 * - 目标目录固定为源目录的同级 `<name>-fork-<n>`（不提供任意目标路径，避免跨目录 fork）。
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export type CopyMode = 'none' | 'worktree' | 'copy'

export interface PreflightResult {
  readonly kind: 'git' | 'plain'
  readonly dirty: boolean
  readonly bytes: number
}

export interface WorkspaceInfo {
  readonly dir: string
  readonly copy: CopyMode
  readonly excluded: readonly string[]
  readonly fromDir: string
  readonly fromSession: string
  readonly childSessionId: string
  readonly atSeq: number
  readonly turn: number
  readonly label: string
}

export const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024

const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist', '__pycache__'])

/** 明显是密钥/环境配置的文件：过滤复制时排除，并记进 FORK.md。 */
export function isSecretFile(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === '.env') return true
  if (lower.startsWith('.env.')) {
    return !['.env.example', '.env.sample', '.env.template'].includes(lower)
  }
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12') || lower.endsWith('.pfx')) return true
  if (lower === 'id_rsa' || lower.startsWith('id_rsa.') || lower === 'id_ed25519' || lower.startsWith('id_ed25519.')) {
    return true
  }
  if (lower === '.npmrc' || lower === '.pypirc') return true
  return false
}

function git(sourceDir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', sourceDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function walkBytes(dir: string, root: string, acc: { bytes: number; secretFiles: string[] }): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(root, full).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      walkBytes(full, root, acc)
    } else if (entry.isFile()) {
      if (isSecretFile(entry.name)) {
        acc.secretFiles.push(rel)
        continue
      }
      try {
        acc.bytes += fs.statSync(full).size
      } catch {
        // 读不到大小就当 0
      }
    }
    // 符号链接不计入（复制时也会跳过）
  }
}

/** 复制前的预检：是不是 git 仓库、有没有未提交改动、复制大约多大。 */
export function preflight(sourceDir: string): PreflightResult {
  const dir = path.resolve(sourceDir)
  let stat: fs.Stats
  try {
    stat = fs.statSync(dir)
  } catch {
    throw new Error(`fork: source directory does not exist: ${dir}`)
  }
  if (!stat.isDirectory()) throw new Error(`fork: source is not a directory: ${dir}`)

  let kind: 'git' | 'plain' = 'plain'
  let dirty = false
  try {
    const top = git(dir, ['rev-parse', '--show-toplevel']).trim()
    if (top.length > 0 && samePath(top, dir)) {
      kind = 'git'
      dirty = git(dir, ['status', '--porcelain']).trim().length > 0
    }
  } catch {
    kind = 'plain'
  }

  const acc = { bytes: 0, secretFiles: [] as string[] }
  walkBytes(dir, dir, acc)
  return { kind, dirty, bytes: acc.bytes }
}

/** 目标目录固定为源目录同级 `<name>-fork-<n>`，取第一个不存在的 n。 */
export function planDestDir(sourceDir: string): string {
  const resolved = path.resolve(sourceDir)
  const parent = path.dirname(resolved)
  const base = path.basename(resolved)
  for (let n = 1; n < 10_000; n += 1) {
    const candidate = path.join(parent, `${base}-fork-${n}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  throw new Error(`fork: cannot find a free sibling directory for ${resolved}`)
}

function copyTree(sourceDir: string, destDir: string, excluded: string[]): void {
  fs.mkdirSync(destDir, { recursive: true })
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    const from = path.join(sourceDir, entry.name)
    const to = path.join(destDir, entry.name)
    const rel = path.relative(path.resolve(sourceDir), from).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      copyTree(from, to, excluded)
      continue
    }
    if (entry.isFile()) {
      if (isSecretFile(entry.name)) {
        excluded.push(rel)
        continue
      }
      fs.copyFileSync(from, to)
      continue
    }
    // 符号链接等：不跟随、不复制，记进排除清单
    excluded.push(`${rel} (symlink/special)`)
  }
}

export function resolveCopyMode(preflightResult: PreflightResult, requested?: CopyMode): CopyMode {
  if (requested !== undefined) {
    if (requested === 'worktree' && preflightResult.kind !== 'git') {
      throw new Error('fork: copyDir=worktree requires a git repository')
    }
    return requested
  }
  return preflightResult.kind === 'git' ? 'worktree' : 'copy'
}

/**
 * 准备 fork 的目标工作目录。返回 { dir, copy, excluded }；失败抛错并自行清理已创建的部分。
 * 注意：FORK.md 由调用方在知道子会话 id 后调用 writeForkMd 写入。
 */
export function prepareWorkspace(
  sourceDir: string,
  options: { copyDir?: CopyMode; label?: string } = {},
): { readonly dir: string; readonly copy: CopyMode; readonly excluded: readonly string[] } {
  const source = path.resolve(sourceDir)
  const pre = preflight(source)
  const copy = resolveCopyMode(pre, options.copyDir)

  if (copy === 'none') {
    return { dir: source, copy, excluded: [] }
  }

  if (copy === 'worktree') {
    if (pre.dirty) {
      throw new Error(
        'fork: working tree has uncommitted changes; commit or stash them before forking (a worktree would start clean and lose them)',
      )
    }
    const dest = planDestDir(source)
    try {
      git(source, ['worktree', 'add', dest])
    } catch (error) {
      const stderr =
        typeof error === 'object' && error !== null && 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '') : ''
      try {
        if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
      } catch {
        // 清理失败不覆盖原始错误
      }
      throw new Error(`fork: git worktree add failed: ${(stderr || String(error)).trim()}`)
    }
    return { dir: dest, copy, excluded: [] }
  }

  // copy
  if (pre.bytes > MAX_COPY_BYTES) {
    throw new Error(
      `fork: directory is too large to copy (${pre.bytes} bytes > ${MAX_COPY_BYTES}); initialize git and use a worktree instead`,
    )
  }
  const dest = planDestDir(source)
  const excluded: string[] = []
  try {
    copyTree(source, dest, excluded)
  } catch (error) {
    try {
      fs.rmSync(dest, { recursive: true, force: true })
    } catch {
      // 忽略清理失败
    }
    throw error
  }
  return { dir: dest, copy, excluded }
}

/** 撤掉一个刚准备出来的工作目录（fork 失败时回滚用）。 */
export function removeWorkspace(sourceDir: string, dir: string, copy: CopyMode): void {
  if (copy === 'none') return
  if (copy === 'worktree') {
    try {
      git(path.resolve(sourceDir), ['worktree', 'remove', '--force', dir])
      return
    } catch {
      // worktree remove 失败时退回目录删除
    }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // 清理失败不覆盖主错误
  }
}

/** 在 fork 出的目录里写一页 FORK.md：来自哪个目录、哪个回合、为什么分叉。 */
export function writeForkMd(workspace: WorkspaceInfo): string {
  if (workspace.copy === 'none') return ''
  const file = path.join(workspace.dir, 'FORK.md')
  const modeText =
    workspace.copy === 'worktree'
      ? 'git worktree（共享对象库，起始为干净工作树）'
      : '过滤复制（排除 node_modules/.venv/dist/__pycache__/.git 与密钥文件）'
  const excludedText = workspace.excluded.length === 0 ? '无' : workspace.excluded.join('、')
  const content = [
    '# FORK',
    '',
    `- 来源目录：${workspace.fromDir}`,
    `- 来源会话：\`${workspace.fromSession}\``,
    `- 子会话：\`${workspace.childSessionId}\``,
    `- fork 点：seq ${workspace.atSeq}（turn ${workspace.turn}）`,
    `- 目的：${workspace.label.replace(/\s+/g, ' ').trim()}`,
    `- 复制方式：${modeText}`,
    `- 排除文件：${excludedText}`,
    `- 创建时间：${new Date().toISOString()}`,
    '',
    '这个目录由 superdsh 的 fork 创建，与来源目录独立演进；要汇合请用人工 diff 或 subagent，不要直接合并对话历史。',
    '',
  ].join('\n')
  fs.writeFileSync(file, content, 'utf8')
  return file
}
