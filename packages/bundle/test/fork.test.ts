/**
 * fork 测试：工作目录预检/复制/worktree/FORK.md，以及 forkSession 的会话创建、
 * 事件落库、flush、dispose 与失败回滚（框架模块用注入的 buildSeed/record 替代）。
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { forkSession, FORK_RECORD_TYPE, type ForkContext } from '../src/fork/fork.ts'
import { forkToolDefinition, FORK_TOOL_NAME } from '../src/fork/tool.ts'
import {
  isSecretFile,
  planDestDir,
  preflight,
  prepareWorkspace,
  removeWorkspace,
  writeForkMd,
} from '../src/fork/workspace.ts'

const tempDirs: string[] = []

function makeTemp(prefix = 'superdsh-fork-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFile(dir: string, rel: string, content = 'x'): void {
  const file = path.join(dir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

function initGit(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir })
  writeFile(dir, 'README.md', 'hello\n')
  writeFile(dir, '.gitignore', '.env\nnode_modules/\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
}

function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
    return
  } catch {
    // DSH/Electron Node 24 on Windows 对含 .git 的目录偶发 EPERM；退回 cmd rmdir。
  }
  if (process.platform === 'win32') {
    try {
      execFileSync('cmd', ['/c', 'rmdir', '/s', '/q', dir], { stdio: 'ignore' })
    } catch {
      // 清理失败忽略
    }
  }
  if (fs.existsSync(dir)) {
    // 清理失败不再完全静默：留下可检索的测试警告，但不让清理失败掩盖测试结果。
    console.warn(`[fork.test] temp cleanup failed: ${dir}`)
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // fork 目标是源目录的同级 sibling（<src>-fork-1），不在 tempDirs 里；
    // 不清理会在 %TEMP% 累积，每跑一次单测多 1 个。一起删掉。
    for (const candidate of [dir, `${dir}-fork-1`]) removeTempDir(candidate)
  }
})

describe('fork workspace', () => {
  it('isSecretFile 识别 .env 与密钥文件，放过示例文件', () => {
    expect(isSecretFile('.env')).toBe(true)
    expect(isSecretFile('.env.local')).toBe(true)
    expect(isSecretFile('.env.example')).toBe(false)
    expect(isSecretFile('server.key')).toBe(true)
    expect(isSecretFile('cert.pem')).toBe(true)
    expect(isSecretFile('README.md')).toBe(false)
  })

  it('preflight 普通目录：排除目录与密钥文件后统计大小', () => {
    const dir = makeTemp()
    writeFile(dir, 'a.txt', '12345')
    writeFile(dir, 'sub/b.txt', '123')
    writeFile(dir, '.env', 'SECRET=1')
    writeFile(dir, '.env.example', 'KEY=')
    writeFile(dir, 'node_modules/x.js', 'big')
    writeFile(dir, '.venv/y', 'big')
    writeFile(dir, 'dist/z', 'big')
    writeFile(dir, '__pycache__/q', 'big')

    const pre = preflight(dir)
    expect(pre.kind).toBe('plain')
    expect(pre.dirty).toBe(false)
    // a.txt(5) + sub/b.txt(3) + .env.example(4)
    expect(pre.bytes).toBe(12)
  })

  it('preflight git：干净仓库 dirty=false，未提交改动 dirty=true', () => {
    const dir = makeTemp()
    initGit(dir)
    expect(preflight(dir)).toMatchObject({ kind: 'git', dirty: false })
    writeFile(dir, 'new-file.txt', 'dirty')
    expect(preflight(dir)).toMatchObject({ kind: 'git', dirty: true })
  })

  it('planDestDir 取同级第一个空闲的 <name>-fork-<n>', () => {
    const root = makeTemp()
    const src = path.join(root, 'proj')
    fs.mkdirSync(src)
    expect(planDestDir(src)).toBe(path.join(root, 'proj-fork-1'))
    fs.mkdirSync(path.join(root, 'proj-fork-1'))
    expect(planDestDir(src)).toBe(path.join(root, 'proj-fork-2'))
  })

  it('普通目录过滤复制：排除依赖目录与密钥文件，写 FORK.md', () => {
    const root = makeTemp()
    const src = path.join(root, 'proj')
    writeFile(src, 'a.txt', 'hello')
    writeFile(src, 'sub/b.txt', 'world')
    writeFile(src, '.env', 'SECRET=1')
    writeFile(src, 'secret.key', 'KEY')
    writeFile(src, '.env.example', 'KEY=')
    writeFile(src, 'node_modules/x.js', 'big')
    writeFile(src, 'dist/z', 'big')

    const ws = prepareWorkspace(src)
    expect(ws.copy).toBe('copy')
    expect(ws.dir).toBe(path.join(root, 'proj-fork-1'))
    expect(fs.readFileSync(path.join(ws.dir, 'a.txt'), 'utf8')).toBe('hello')
    expect(fs.readFileSync(path.join(ws.dir, 'sub/b.txt'), 'utf8')).toBe('world')
    expect(fs.existsSync(path.join(ws.dir, '.env.example'))).toBe(true)
    expect(fs.existsSync(path.join(ws.dir, '.env'))).toBe(false)
    expect(fs.existsSync(path.join(ws.dir, 'secret.key'))).toBe(false)
    expect(fs.existsSync(path.join(ws.dir, 'node_modules'))).toBe(false)
    expect(fs.existsSync(path.join(ws.dir, 'dist'))).toBe(false)
    expect(ws.excluded.sort()).toEqual(['.env', 'secret.key'])

    const forkMd = writeForkMd({
      dir: ws.dir,
      copy: ws.copy,
      excluded: ws.excluded,
      fromDir: src,
      fromSession: 'session-src',
      childSessionId: 'session-child',
      atSeq: 5,
      turn: 2,
      label: '试试另一条路',
    })
    const text = fs.readFileSync(forkMd, 'utf8')
    expect(text).toContain('# FORK')
    expect(text).toContain(src)
    expect(text).toContain('session-src')
    expect(text).toContain('session-child')
    expect(text).toContain('试试另一条路')
    expect(text).toContain('.env')
  })

  it('git 仓库走 worktree；dirty 时拒绝', () => {
    const root = makeTemp()
    const repo = path.join(root, 'repo')
    fs.mkdirSync(repo)
    initGit(repo)
    writeFile(repo, '.env', 'SECRET')
    writeFile(repo, 'node_modules/x.js', 'big')

    const ws = prepareWorkspace(repo)
    expect(ws.copy).toBe('worktree')
    expect(ws.dir).toBe(path.join(root, 'repo-fork-1'))
    expect(fs.readFileSync(path.join(ws.dir, 'README.md'), 'utf8').trim()).toBe('hello')
    // worktree 不复制未跟踪的 .env 与依赖目录
    expect(fs.existsSync(path.join(ws.dir, '.env'))).toBe(false)
    expect(fs.existsSync(path.join(ws.dir, 'node_modules'))).toBe(false)

    // 清理 worktree 后再测 dirty 拒绝
    removeWorkspace(repo, ws.dir, ws.copy)
    expect(fs.existsSync(ws.dir)).toBe(false)

    writeFile(repo, 'dirty.txt', 'changed')
    expect(() => prepareWorkspace(repo)).toThrow(/uncommitted changes/)
    expect(() => prepareWorkspace(repo, { copyDir: 'worktree' })).toThrow(/uncommitted changes/)
  })

  it('普通目录指定 worktree 会报错', () => {
    const dir = makeTemp()
    expect(() => prepareWorkspace(dir, { copyDir: 'worktree' })).toThrow(/requires a git repository/)
  })
})

interface FakeSession {
  readonly id: string
  readonly header: { cwd: string }
  snapshotEvents: () => readonly unknown[]
}

function fakeSourceSession(id: string, cwd: string, events: readonly unknown[]): FakeSession {
  return { id, header: { cwd }, snapshotEvents: () => events }
}

const SOURCE_EVENTS = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, role: 'user' } },
  { type: 'turn/end', seq: 2, time: 3, data: { reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 3, time: 4, data: { turn: 2 } },
]

function forkHarness(options: { createError?: Error } = {}) {
  const srcDir = makeTemp()
  writeFile(srcDir, 'a.txt', 'hello')
  const sourceId = 'session-source'
  const live = fakeSourceSession(sourceId, srcDir, SOURCE_EVENTS)
  const created: Array<Record<string, unknown>> = []
  const records: Array<{ session: unknown; type: string; data: Record<string, unknown> }> = []
  const flushed: unknown[] = []
  let disposed = 0
  const childSession = { id: 'child-session-object' }

  const ctx: ForkContext = {
    get(name: string) {
      if (name === 'sessions') {
        return {
          get: (id: string) => (id === sourceId ? live : undefined),
          flush: async (session: unknown) => {
            flushed.push(session)
            return true
          },
        }
      }
      if (name === 'agents') {
        return {
          create: async (opts: Record<string, unknown>) => {
            created.push(opts)
            if (options.createError !== undefined) throw options.createError
            return {
              agent: { session: childSession },
              dispose: async () => {
                disposed += 1
              },
            }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'm' }) }
      return undefined
    },
  }

  return {
    ctx,
    srcDir,
    sourceId,
    live,
    created,
    records,
    flushed,
    childSession,
    getDisposed: () => disposed,
    deps: {
      buildSeed: (events: readonly unknown[], boundary: number) => events.slice(0, boundary + 1),
      record: (session: unknown, type: string, data: unknown) => {
        records.push({ session, type, data: data as Record<string, unknown> })
      },
    },
  }
}

describe('forkSession', () => {
  it('默认切在最近一个 turn/end，复制目录、建子会话、写事件并 flush + dispose', async () => {
    const h = forkHarness()
    const result = await forkSession(
      h.ctx,
      { fromSession: h.sourceId, label: '试试另一条路' },
      h.deps,
    )

    expect(result.parentSessionId).toBe(h.sourceId)
    expect(result.atSeq).toBe(2)
    expect(result.turn).toBe(1)
    expect(result.copy).toBe('copy')
    expect(result.sessionId).toMatch(/^session-/)
    expect(result.dir).toBe(path.join(path.dirname(h.srcDir), `${path.basename(h.srcDir)}-fork-1`))
    expect(fs.readFileSync(path.join(result.dir, 'a.txt'), 'utf8')).toBe('hello')
    const forkMd = fs.readFileSync(result.forkMd, 'utf8')
    expect(forkMd).toContain(h.sourceId)
    expect(forkMd).toContain(result.sessionId)
    expect(forkMd).toContain('试试另一条路')

    expect(h.created).toHaveLength(1)
    const created = h.created[0]!
    expect(created.sessionId).toBe(result.sessionId)
    expect(created.inheritedEventCount).toBe(3)
    // live 源没有 persistedEventCount：parentSource.endSeq 即 seed 边界。
    expect(created.parentSource).toEqual({ sessionId: h.sourceId, endSeq: 3 })
    expect(created.meta).toEqual({ cwd: result.dir, isSeeded: true })
    expect(created.agentOptions).toEqual({ provider: 'fake', model: 'm' })
    expect(created.seed).toHaveLength(3)

    expect(h.records).toHaveLength(1)
    expect(h.records[0]!.session).toBe(h.childSession)
    expect(h.records[0]!.type).toBe(FORK_RECORD_TYPE)
    expect(h.records[0]!.data).toMatchObject({
      parentSessionId: h.sourceId,
      atSeq: 2,
      turn: 1,
      fromDir: h.srcDir,
      dir: result.dir,
      copy: 'copy',
      label: '试试另一条路',
    })
    expect(h.flushed).toEqual([h.childSession])
    expect(h.getDisposed()).toBe(1)
  })

  it('显式 atSeq 可在回合中间切（turn 数按之前 turn/start 计）', async () => {
    const h = forkHarness()
    const result = await forkSession(h.ctx, { fromSession: h.sourceId, atSeq: 3, label: 'mid' }, h.deps)
    expect(result.atSeq).toBe(3)
    expect(result.turn).toBe(2)
    expect((h.created[0]!.seed as unknown[]).length).toBe(4)
    expect(h.created[0]!.inheritedEventCount).toBe(4)
  })

  it('atSeq 越界或没有完成的回合会报错', async () => {
    const h = forkHarness()
    await expect(forkSession(h.ctx, { fromSession: h.sourceId, atSeq: 99, label: 'x' }, h.deps)).rejects.toThrow(
      /does not exist/,
    )

    const unfinished = fakeSourceSession('session-unfinished', h.srcDir, [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }])
    const ctx: ForkContext = {
      get(name: string) {
        if (name === 'sessions') return { get: (id: string) => (id === 'session-unfinished' ? unfinished : undefined) }
        return undefined
      },
    }
    await expect(forkSession(ctx, { fromSession: 'session-unfinished', label: 'x' }, h.deps)).rejects.toThrow(
      /no completed turn/,
    )
  })

  it('子代理会话与缺 cwd 的会话拒绝 fork', async () => {
    const sub = { id: 'session-sub', header: { cwd: 'C:/work/proj', origin: 'subagent' }, snapshotEvents: () => SOURCE_EVENTS }
    const noCwd = { id: 'session-nocwd', header: {}, snapshotEvents: () => SOURCE_EVENTS }
    const ctx: ForkContext = {
      get(name: string) {
        if (name === 'sessions') return { get: (id: string) => (id === 'session-sub' ? sub : id === 'session-nocwd' ? noCwd : undefined) }
        return undefined
      },
    }
    await expect(forkSession(ctx, { fromSession: 'session-sub', label: 'x' }, { buildSeed: () => [], record: () => {} })).rejects.toThrow(
      /subagent session/,
    )
    await expect(forkSession(ctx, { fromSession: 'session-nocwd', label: 'x' }, { buildSeed: () => [], record: () => {} })).rejects.toThrow(
      /no working directory/,
    )
  })

  it('冷源经 sessionData 读取时按 persistedEventCount 截断 parentSource.endSeq', async () => {
    const root = makeTemp()
    const srcDir = path.join(root, 'proj')
    fs.mkdirSync(srcDir)
    writeFile(srcDir, 'a.txt', 'hello')
    const created: Array<Record<string, unknown>> = []
    let opened: unknown
    const ctx: ForkContext = {
      get(name: string) {
        if (name === 'sessions') return { get: () => undefined, flush: async () => true }
        if (name === 'sessionData') {
          return {
            open: async (id: string, options: unknown) => {
              opened = { id, options }
              return { header: { cwd: srcDir }, snapshotEvents: () => SOURCE_EVENTS, persistedEventCount: 2 }
            },
          }
        }
        if (name === 'agents') {
          return {
            create: async (opts: Record<string, unknown>) => {
              created.push(opts)
              return { agent: { session: { id: 'cold-child' } }, dispose: async () => {} }
            },
          }
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'm' }) }
        return undefined
      },
    }
    const result = await forkSession(
      ctx,
      { fromSession: 'session-cold', atSeq: 2, label: 'cold' },
      { buildSeed: (events, boundary) => events.slice(0, boundary + 1), record: () => {} },
    )
    expect(opened).toEqual({ id: 'session-cold', options: { mode: 'read' } })
    expect(created).toHaveLength(1)
    expect(created[0]!.parentSource).toEqual({ sessionId: 'session-cold', endSeq: 2 })
    expect(result.atSeq).toBe(2)
    expect(result.parentSessionId).toBe('session-cold')
  })

  it('冷源回退 sessionPersistence 时也读取 persistedEventCount', async () => {
    const root = makeTemp()
    const srcDir = path.join(root, 'proj')
    fs.mkdirSync(srcDir)
    writeFile(srcDir, 'a.txt', 'hello')
    const created: Array<Record<string, unknown>> = []
    const ctx: ForkContext = {
      get(name: string) {
        if (name === 'sessions') return { get: () => undefined, flush: async () => true }
        if (name === 'sessionPersistence') {
          return {
            open: async () => ({
              header: { cwd: srcDir },
              read: async () => ({ events: SOURCE_EVENTS, persistedEventCount: 1 }),
              close: async () => {},
            }),
          }
        }
        if (name === 'agents') {
          return {
            create: async (opts: Record<string, unknown>) => {
              created.push(opts)
              return { agent: { session: { id: 'cold-child-2' } }, dispose: async () => {} }
            },
          }
        }
        return undefined
      },
    }
    const result = await forkSession(
      ctx,
      { fromSession: 'session-cold-2', atSeq: 2, label: 'cold-fallback' },
      { buildSeed: (events, boundary) => events.slice(0, boundary + 1), record: () => {} },
    )
    expect(created[0]!.parentSource).toEqual({ sessionId: 'session-cold-2', endSeq: 1 })
    expect(result.atSeq).toBe(2)
  })

  it('建子会话失败时回滚工作目录', async () => {
    const h = forkHarness({ createError: new Error('boom') })
    await expect(forkSession(h.ctx, { fromSession: h.sourceId, label: 'x' }, h.deps)).rejects.toThrow(/boom/)
    const dest = path.join(path.dirname(h.srcDir), `${path.basename(h.srcDir)}-fork-1`)
    expect(fs.existsSync(dest)).toBe(false)
    expect(h.getDisposed()).toBe(0)
  })
})

describe('superdsh_fork 工具定义', () => {
  it('schema 通过框架校验，label 必填，非法 copyDir 被拒绝', async () => {
    const { assertSupportedJsonSchema } = await import('@deepseek-ai/dsh-tools')
    const definition = forkToolDefinition({})
    expect(definition.name).toBe(FORK_TOOL_NAME)
    expect(() => assertSupportedJsonSchema(definition.parameters as never)).not.toThrow()
    expect(() => assertSupportedJsonSchema(definition.output.schema as never)).not.toThrow()
    await expect(definition.execute({}, {} as never)).rejects.toThrow(/label is required/)
    await expect(definition.execute({ label: 'x', copyDir: 'weird' }, {} as never)).rejects.toThrow(/copyDir must be one of/)
    await expect(definition.execute({ label: 'x' }, {} as never)).rejects.toThrow(/no current session/)
  })
})
