/**
 * gate 的行为测试：不碰真实 dsh，用假的 ToolExecution 驱动瀑布。
 *
 * 这里钉的不是「分级对不对」（那是 policy.test.ts），而是**决策形状**：
 * allow 要退让给后续监听器、deny 带理由、ask 带人能读的文案。
 */

import { describe, expect, it, vi } from 'vitest'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'

import { apply } from '../src/gate.ts'

const CWD = 'C:/work/proj'

interface FakeOptions {
  name?: string
  arguments?: unknown
  cwd?: string | null
}

function fakeExec(options: FakeOptions = {}): ToolExecution {
  const { name = 'bash', arguments: args = { command: 'ls' }, cwd = CWD } = options
  return {
    name,
    arguments: args,
    agent: cwd === null ? undefined : { session: { header: { cwd } } },
  } as unknown as ToolExecution
}

/** 收集一次 pre-execute 的监听器，并返回一个可调用的触发器。 */
function install(config: Parameters<typeof apply>[1] = {}) {
  type Listener = (
    exec: ToolExecution,
    next: () => Promise<PreToolDecision>,
  ) => Promise<PreToolDecision>

  let listener: Listener | undefined
  const ctx = {
    on: (event: string, fn: Listener) => {
      if (event === 'tools/pre-execute') listener = fn
    },
    effect: () => {},
  }

  apply(ctx as never, config)

  const next: () => Promise<PreToolDecision> = vi.fn(async () => ({ kind: 'allow' }) as const)

  const run = async (exec: ToolExecution): Promise<PreToolDecision> => {
    if (!listener) throw new Error('listener 未注册')
    return listener(exec, next)
  }

  return { run, next }
}

describe('放行', () => {
  it('只读命令交给后续监听器，不自己断言 allow', async () => {
    const { run, next } = install()
    const decision = await run(fakeExec({ arguments: { command: 'ls -la' } }))

    expect(decision).toEqual({ kind: 'allow' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('非命令型工具不参与', async () => {
    const { run, next } = install()
    await run(fakeExec({ name: 'read', arguments: { path: 'a.txt' } }))
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('默认也判定 pwsh 的 ask（Windows 实际 shell 工具）', async () => {
    const { run, next } = install()
    const decision = await run(fakeExec({ name: 'pwsh', arguments: { command: 'npm install' } }))

    expect(decision.kind).toBe('ask')
    expect(next).not.toHaveBeenCalled()
  })

  it('显式 tools 只给 bash 时，pwsh 不参与（可配置）', async () => {
    const { run, next } = install({ tools: ['bash'] })
    const decision = await run(fakeExec({ name: 'pwsh', arguments: { command: 'npm install' } }))

    expect(decision).toEqual({ kind: 'allow' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('参数里没有 command 时不猜，直接放行', async () => {
    const { run, next } = install()
    await run(fakeExec({ arguments: { description: 'x' } }))
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('拿不到工作目录时不判', async () => {
    const { run, next } = install()
    await run(fakeExec({ cwd: null }))
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('拒绝', () => {
  it('删盘根直接拒绝，且不再往下传', async () => {
    const { run, next } = install()
    const decision = await run(fakeExec({ arguments: { command: 'rm -rf /' } }))

    expect(decision.kind).toBe('deny')
    expect(next).not.toHaveBeenCalled()
    if (decision.kind === 'deny') expect(decision.reason).toContain('drive root')
  })

  it('pwsh 的删盘根同样直接拒绝', async () => {
    const { run, next } = install()
    const decision = await run(
      fakeExec({ name: 'pwsh', arguments: { command: 'rm -rf Z:\\' } }),
    )

    expect(decision.kind).toBe('deny')
    expect(next).not.toHaveBeenCalled()
    if (decision.kind === 'deny') expect(decision.reason).toContain('drive root')
  })
})

describe('询问', () => {
  it('破坏性命令要求审批，并带中英文文案', async () => {
    const { run, next } = install()
    const decision = await run(fakeExec({ arguments: { command: 'npm install' } }))

    expect(decision.kind).toBe('ask')
    expect(next).not.toHaveBeenCalled()
    if (decision.kind === 'ask') {
      expect(decision.displayReason?.zh).toContain('需要确认')
      expect(decision.displayReason?.en).toContain('npm')
    }
  })

  it('越界写入的文案点明「目标不在当前目录」', async () => {
    const { run } = install()
    const decision = await run(
      fakeExec({ arguments: { command: 'type C:\\Windows\\win.ini' } }),
    )

    expect(decision.kind).toBe('ask')
    if (decision.kind === 'ask') {
      expect(decision.displayReason?.zh).toContain('目标不在当前目录')
    }
  })

  it('配置的 roots 生效', async () => {
    const { run } = install({ roots: ['C:/work'] })
    const decision = await run(
      fakeExec({ arguments: { command: `type ${CWD}/a.txt` } }),
    )
    // C:/work/proj 落在 C:/work 内，不该因为路径被问。
    expect(decision.kind).toBe('allow')
  })

  it('工具参数里的 workdir 覆盖会话目录', async () => {
    const { run } = install()
    const decision = await run(
      fakeExec({ arguments: { command: 'type C:\\Windows\\x', workdir: 'C:\\Windows' } }),
    )
    // workdir 即 C:\Windows 时，路径落在根内，只剩 type 的只读放行。
    expect(decision.kind).toBe('allow')
  })
})
