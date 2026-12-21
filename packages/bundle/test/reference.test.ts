/**
 * 引用/子代理汇聚测试：
 * - card 模式只取工作卡并留痕；
 * - digest 模式经 spawn 子代理取结论，父会话只拿结论并留痕（带子代理 id / 停止原因）；
 * - 失败路径也会留痕（error）；
 * - 目标会话可以是持久化会话（只读打开后关闭）。
 */

import { describe, expect, it } from 'vitest'

import {
  buildDigestPrompt,
  DIGEST_CHILD_MARKER,
  referenceSession,
  REFERENCE_RECORD_TYPE,
  renderTranscript,
  type ReferenceContext,
  type ReferenceDeps,
} from '../src/reference/reference.ts'
import { referenceToolDefinition, REFERENCE_TOOL_NAME } from '../src/reference/tool.ts'
import { namespaceOf } from '../src/scope/namespace.ts'

const NOW = 1_000_000_000_000
const ROOT = 'C:/work/proj'
const OTHER = 'C:/work/other'

function targetEvents(base = NOW): Array<Record<string, unknown>> {
  return [
    {
      type: 'user/message',
      time: base - 50_000,
      data: { content: [{ type: 'text', text: '修复登录 auth 中间件' }], source: { kind: 'user' }, role: 'user' },
    },
    { type: 'session/title', time: base - 49_000, data: { title: '登录修复' } },
    {
      type: 'tool/call',
      time: base - 40_000,
      data: { name: 'bash', arguments: JSON.stringify({ command: 'cat src/auth/login.ts' }) },
    },
    {
      type: 'assistant/message',
      time: base - 30_000,
      data: { message: { content: [{ type: 'text', text: '已找到 auth 中间件的问题。' }] } },
    },
    { type: 'turn/end', time: base - 10_000, data: { reason: { kind: 'completed' } } },
  ]
}

function fakeTarget(id: string, cwd: string, events = targetEvents()) {
  return {
    id,
    header: { cwd },
    snapshotEvents: () => events,
  }
}

function fakeContext(services: Record<string, unknown>): ReferenceContext {
  return { get: (name: string) => services[name] }
}

function fakeActivator(options: {
  conclusion?: string
  fail?: Error
  childId?: string
}) {
  const calls: Array<Record<string, unknown>> = []
  let disposed = 0
  return {
    calls,
    getDisposed: () => disposed,
    service: {
      startActivation: async (spec: Record<string, unknown>) => {
        calls.push(spec)
        return {
          childId: options.childId ?? 'child-subagent-1',
          result: options.fail !== undefined
            ? Promise.reject(options.fail)
            : Promise.resolve({
                output: [{ type: 'text', text: options.conclusion ?? '结论：该会话在修 auth 中间件。' }],
                stopReason: 'completed',
              }),
          dispose: async () => {
            disposed += 1
          },
        }
      },
    },
  }
}

function recordingDeps(): { records: Array<{ session: unknown; type: string; data: Record<string, unknown> }>; deps: ReferenceDeps } {
  const records: Array<{ session: unknown; type: string; data: Record<string, unknown> }> = []
  return {
    records,
    deps: {
      record: (session, type, data) => {
        records.push({ session, type, data: data as Record<string, unknown> })
      },
    },
  }
}

describe('renderTranscript / buildDigestPrompt', () => {
  it('只摘录用户/助手文本与工具调用名，忽略 runtime-context', () => {
    const text = renderTranscript(targetEvents())
    expect(text).toContain('用户：修复登录 auth 中间件')
    expect(text).toContain('助手：已找到 auth 中间件的问题。')
    expect(text).toContain('[工具调用] bash:')
    expect(text).not.toContain('runtime-context')
  })

  it('超过 maxEvents / maxChars 时保留最近的部分', () => {
    const events = [
      { type: 'user/message', data: { content: [{ type: 'text', text: '很早以前' }], source: { kind: 'user' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '最近的问题' }], source: { kind: 'user' } } },
    ]
    expect(renderTranscript(events, { maxEvents: 1 })).toBe('用户：最近的问题')
    const long = renderTranscript(
      [{ type: 'user/message', data: { content: [{ type: 'text', text: 'x'.repeat(200) + '末尾' }], source: { kind: 'user' } } }],
      { maxChars: 20 },
    )
    expect(long.startsWith('…')).toBe(true)
    expect(long.endsWith('末尾')).toBe(true)
    expect(long.length).toBeLessThanOrEqual(21)
  })

  it('digest prompt 带子代理标记、卡片、摘录和问题', () => {
    const ns = namespaceOf(ROOT)
    const prompt = buildDigestPrompt({
      targetSessionId: 'session-target',
      namespace: ns,
      card: {
        sessionId: 'session-target',
        namespace: ns,
        firstAsk: '修复登录',
        lastAsk: '再跑测试',
        hotPaths: [{ dir: 'src/auth', hits: 2 }],
        lastActiveAt: NOW,
        state: 'idle',
      },
      transcript: '用户：修复登录',
      question: '这个会话在做什么？',
    })
    expect(prompt).toContain(DIGEST_CHILD_MARKER)
    expect(prompt).toContain('session-target')
    expect(prompt).toContain('标题：（无）')
    expect(prompt).toContain('首问：修复登录')
    expect(prompt).toContain('src/auth(2)')
    expect(prompt).toContain('用户：修复登录')
    expect(prompt).toContain('调用方的问题：这个会话在做什么？')
  })
})

describe('referenceSession', () => {
  const currentSession = { id: 'session-current', header: { cwd: ROOT } }

  it('card 模式：返回工作卡字段并在当前会话留痕（同目录）', async () => {
    const target = fakeTarget('session-target', ROOT)
    const { records, deps } = recordingDeps()
    const result = await referenceSession(
      fakeContext({ sessions: { get: (id: string) => (id === 'session-target' ? target : undefined) } }),
      {
        currentSession,
        currentCwd: ROOT,
        targetSessionId: 'session-target',
      },
      deps,
    )

    expect(result).toMatchObject({
      mode: 'card',
      sessionId: 'session-target',
      crossNamespace: false,
      recorded: true,
      title: '登录修复',
      firstAsk: '修复登录 auth 中间件',
      state: 'idle',
    })
    expect(result.hotPaths).toEqual([{ dir: 'src/auth', hits: 1 }])
    expect(result.conclusion).toBeUndefined()
    expect(records).toHaveLength(1)
    expect(records[0]!.session).toBe(currentSession)
    expect(records[0]!.type).toBe(REFERENCE_RECORD_TYPE)
    expect(records[0]!.data).toMatchObject({
      version: 1,
      targetSessionId: 'session-target',
      targetNamespace: namespaceOf(ROOT).key,
      crossNamespace: false,
      mode: 'card',
    })
  })

  it('card 模式：跨目录引用标记 crossNamespace=true', async () => {
    const target = fakeTarget('session-other', OTHER)
    const { records, deps } = recordingDeps()
    const result = await referenceSession(
      fakeContext({ sessions: { get: () => target } }),
      { currentSession, currentCwd: ROOT, targetSessionId: 'session-other' },
      deps,
    )
    expect(result.crossNamespace).toBe(true)
    expect(records[0]!.data).toMatchObject({ crossNamespace: true, targetNamespace: namespaceOf(OTHER).key })
  })

  it('目标不是活会话时从持久化只读打开并关闭', async () => {
    let closed = 0
    const target = fakeTarget('session-persisted', ROOT)
    const { deps } = recordingDeps()
    const result = await referenceSession(
      fakeContext({
        sessions: { get: () => undefined },
        sessionPersistence: {
          open: async (id: string, access: string) => {
            expect(id).toBe('session-persisted')
            expect(access).toBe('read')
            return {
              header: target.header,
              read: async () => ({ eventState: 'owned', events: targetEvents() }),
              close: async () => {
                closed += 1
              },
            }
          },
        },
      }),
      { currentSession, currentCwd: ROOT, targetSessionId: 'session-persisted' },
      deps,
    )
    expect(result.title).toBe('登录修复')
    expect(closed).toBe(1)
  })

  it('digest 模式：经 spawn 子代理取结论，只返回结论并留痕（带子代理 id）', async () => {
    const target = fakeTarget('session-target', ROOT)
    const activator = fakeActivator({ conclusion: '结论：正在修 auth 中间件，待跑测试。' })
    const { records, deps } = recordingDeps()
    const agent = { id: 'session-current' }

    const result = await referenceSession(
      fakeContext({
        sessions: { get: () => target },
        subagents: activator.service,
      }),
      {
        currentSession,
        currentCwd: ROOT,
        targetSessionId: 'session-target',
        mode: 'digest',
        question: '现在进展到哪？',
        agent,
      },
      deps,
    )

    expect(result).toMatchObject({
      mode: 'digest',
      sessionId: 'session-target',
      crossNamespace: false,
      recorded: true,
      conclusion: '结论：正在修 auth 中间件，待跑测试。',
      question: '现在进展到哪？',
      subagentId: 'child-subagent-1',
      stopReason: 'completed',
    })
    expect(result.firstAsk).toBeUndefined()

    expect(activator.calls).toHaveLength(1)
    const spec = activator.calls[0]!
    expect(spec.provider).toBe('spawn')
    expect(spec.delivery).toBe('caller')
    expect(spec.parent).toBe(agent)
    const promptText = (spec.prompt as Array<{ text?: string }>)[0]?.text ?? ''
    expect(promptText).toContain(DIGEST_CHILD_MARKER)
    expect(promptText).toContain('修复登录 auth 中间件')
    expect(promptText).toContain('调用方的问题：现在进展到哪？')
    expect(activator.getDisposed()).toBe(1)

    expect(records).toHaveLength(1)
    expect(records[0]!.data).toMatchObject({
      mode: 'digest',
      targetSessionId: 'session-target',
      question: '现在进展到哪？',
      subagentId: 'child-subagent-1',
      stopReason: 'completed',
    })
  })

  it('digest 失败：留痕带 error，释放激活，向上抛错', async () => {
    const target = fakeTarget('session-target', ROOT)
    const activator = fakeActivator({ fail: new Error('child exploded') })
    const { records, deps } = recordingDeps()
    await expect(
      referenceSession(
        fakeContext({ sessions: { get: () => target }, subagents: activator.service }),
        {
          currentSession,
          currentCwd: ROOT,
          targetSessionId: 'session-target',
          mode: 'digest',
          agent: { id: 'session-current' },
        },
        deps,
      ),
    ).rejects.toThrow(/digest failed: child exploded/)

    expect(activator.getDisposed()).toBe(1)
    expect(records).toHaveLength(1)
    expect(records[0]!.data).toMatchObject({ mode: 'digest', error: 'child exploded' })
  })

  it('subagents 服务缺席时 digest 报错并留痕', async () => {
    const target = fakeTarget('session-target', ROOT)
    const { records, deps } = recordingDeps()
    await expect(
      referenceSession(
        fakeContext({ sessions: { get: () => target } }),
        {
          currentSession,
          currentCwd: ROOT,
          targetSessionId: 'session-target',
          mode: 'digest',
          agent: { id: 'session-current' },
        },
        deps,
      ),
    ).rejects.toThrow(/subagents service unavailable/)
    expect(records[0]!.data).toMatchObject({ mode: 'digest', error: 'reference: subagents service unavailable' })
  })
})

describe('superdsh_reference 工具定义', () => {
  it('schema 通过框架校验，参数必填与枚举校验生效', async () => {
    const { assertSupportedJsonSchema } = await import('@deepseek-ai/dsh-tools')
    const definition = referenceToolDefinition({})
    expect(definition.name).toBe(REFERENCE_TOOL_NAME)
    expect(() => assertSupportedJsonSchema(definition.parameters as never)).not.toThrow()
    expect(() => assertSupportedJsonSchema(definition.output.schema as never)).not.toThrow()
    await expect(definition.execute({}, {} as never)).rejects.toThrow(/sessionId is required/)
    await expect(definition.execute({ sessionId: 's1', mode: 'weird' }, {} as never)).rejects.toThrow(/mode must be card or digest/)
    await expect(definition.execute({ sessionId: 's1' }, {} as never)).rejects.toThrow(/no current session/)
  })
})
