/**
 * 脱敏测试：规则对齐 SuperAgent 的 redact.py（含精确输出），
 * 出口测试钉住「改导出副本/日志出口，不改原始数据」。
 */

import { describe, expect, it } from 'vitest'

import {
  createRedactingLog,
  MASK,
  redactTelemetryRecord,
  scrub,
  scrubFields,
  scrubValue,
} from '../src/redaction/redact.ts'
import {
  installRedaction,
  wrapExporter,
  type RedactionContext,
} from '../src/redaction/install.ts'

describe('scrub 密钥规则', () => {
  it.each<[string, string]>([
    ['export API_KEY=abc123def456', 'export API_KEY=***'],
    ["$env:GITHUB_TOKEN = 'fixture_only_00000000'", '$env:GITHUB_TOKEN = ***'],
    ['set PASSWORD=fixture_only', 'set PASSWORD=***'],
    [
      'curl -H "Authorization: Bearer fixture_only_123456" https://example.invalid',
      'curl -H "Authorization: Bearer ***" https://example.invalid',
    ],
    ['python deploy.py --token abcdef123456', 'python deploy.py --token ***'],
    ['python deploy.py --password=xyz789', 'python deploy.py --password=***'],
    ['{"api_key": "abcdef123456", "model": "x"}', '{"api_key": ***, "model": "x"}'],
    ['mysql://root:fixture_only@localhost/db', 'mysql://root:***@localhost/db'],
    ['AKIA' + 'X'.repeat(16), 'AKIA***'],
    [
      'eyJ' + 'X'.repeat(12) + '.' + 'Y'.repeat(12) + '.' + 'Z'.repeat(12),
      'jwt.***',
    ],
    ['echo "TOKEN=abc123"', 'echo "TOKEN=***"'],
    ["echo 'PASSWORD=abc123'", "echo 'PASSWORD=***'"],
  ])('%s → %s', (raw, expected) => {
    expect(scrub(raw)).toBe(expected)
  })

  it('多个密钥一行时都遮掉', () => {
    const cleaned = scrub('TOKEN=aaa111 PASSWORD=bbb222')
    expect(cleaned).not.toContain('aaa111')
    expect(cleaned).not.toContain('bbb222')
    expect(cleaned).toBe('TOKEN=*** PASSWORD=***')
  })

  it('幂等', () => {
    const once = scrub('export API_KEY=abc123def456')
    expect(scrub(once)).toBe(once)
  })

  it('普通命令原样保留', () => {
    for (const command of [
      'ls -la',
      "git commit -m 'fix token parsing'",
      'Get-ChildItem -Path C:\\tmp -Recurse',
      'python -c "import time; time.sleep(3)"',
      'npm run build -- --mode production',
      'PATH=/usr/local/bin',
    ]) {
      expect(scrub(command)).toBe(command)
    }
  })

  it('空文本安全', () => {
    expect(scrub('')).toBe('')
  })

  it('MASK 是三个星号', () => {
    expect(MASK).toBe('***')
  })
})

describe('scrubFields', () => {
  it('只擦指定字段，其余原样，且不改入参', () => {
    const payload = {
      command: 'curl -H "Authorization: Bearer fixture_only_987654" https://example.invalid',
      reason: 'TOKEN=abc123',
      summary: 'ok',
      count: 3,
      nested: { token: 'keep? no scrub here' },
    }
    const cleaned = scrubFields(payload, ['command', 'reason'])
    expect(cleaned.command).toContain('Bearer ***')
    expect(cleaned.reason).toBe('TOKEN=***')
    expect(cleaned.summary).toBe('ok')
    expect(cleaned.count).toBe(3)
    expect(cleaned.nested).toBe(payload.nested)
    // 入参没被改
    expect(payload.command).toContain('fixture_only_987654')
    expect(payload.reason).toBe('TOKEN=abc123')
  })

  it('默认字段是 command / reason / summary', () => {
    const cleaned = scrubFields({ command: '--token=x1', reason: 'PASSWORD=p2', summary: 'API_KEY=k3', other: 'PASSWORD=keep' })
    expect(cleaned).toEqual({ command: '--token=***', reason: 'PASSWORD=***', summary: 'API_KEY=***', other: 'PASSWORD=keep' })
  })
})

describe('scrubValue', () => {
  it('递归清洗普通对象与数组里的字符串', () => {
    const input = {
      outer: [{ text: 'export API_KEY=abc123def456' }, 'Bearer fixture_only_123456', 7, null],
      nested: { command: 'mysql://root:secret123@db/x' },
    }
    const cleaned = scrubValue(input) as typeof input
    expect(cleaned.outer[1]).toBe('Bearer ***')
    expect((cleaned.outer[0] as { text: string }).text).toBe('export API_KEY=***')
    expect(cleaned.nested.command).toBe('mysql://root:***@db/x')
    // 原始值没被改
    expect((input.outer[0] as { text: string }).text).toBe('export API_KEY=abc123def456')
  })

  it('保留 Error / Date 等非普通对象', () => {
    const error = new Error('boom PASSWORD=secret1')
    const date = new Date(0)
    const cleaned = scrubValue({ error, date }) as { error: unknown; date: unknown }
    expect(cleaned.error).toBe(error)
    expect(cleaned.date).toBe(date)
  })

  it('循环引用不爆栈', () => {
    const input: Record<string, unknown> = { token: 'export API_KEY=abc123' }
    input.self = input
    const cleaned = scrubValue(input) as Record<string, unknown>
    expect(cleaned.token).toBe('export API_KEY=***')
    expect(cleaned.self).toBe(cleaned)
  })
})

describe('遥测记录脱敏', () => {
  it('只清洗 body，信封与属性不动，且不改入参', () => {
    const record = {
      sourceEvent: { sessionId: 's1', envelope: { type: 'tool/result', time: 1 } },
      channel: 'ledger',
      time: 2,
      severity: 'info',
      attributes: { 'session.cwd': '/work/proj', 'event.type': 'tool/result' },
      body: {
        message: {
          content: [
            { type: 'text', text: 'export API_KEY=abc123def456 and Bearer fixture_only_123456' },
          ],
        },
      },
    }
    const cleaned = redactTelemetryRecord(record)
    expect(cleaned).not.toBe(record)
    expect(cleaned.body.message.content[0].text).toBe('export API_KEY=*** and Bearer ***')
    expect(cleaned.sourceEvent).toBe(record.sourceEvent)
    expect(cleaned.attributes).toBe(record.attributes)
    // 入参未被修改
    expect(record.body.message.content[0].text).toContain('abc123def456')
  })
})

describe('日志出口', () => {
  it('createRedactingLog 先在 sink 前脱敏', () => {
    const lines: string[] = []
    const log = createRedactingLog((line) => lines.push(line))
    log('cmd --token=abcdef123456')
    expect(lines).toEqual(['cmd --token=***'])
  })

  it('installRedaction：挂上 session-telemetry/record 并只脱敏导出副本', () => {
    type Listener = (record: unknown, next: () => unknown) => unknown
    let listener: Listener | undefined
    const ctx: RedactionContext = {
      on(event, fn) {
        if (event === 'session-telemetry/record') listener = fn as unknown as Listener
      },
    }
    const lines: string[] = []
    const report = installRedaction(ctx, { logSink: (line) => lines.push(line) })

    expect(report).toEqual({ exporters: 0, telemetry: true, loggerService: false })
    expect(lines[0]).toContain('[superdsh] redaction active')

    const record = {
      channel: 'ledger',
      time: 1,
      severity: 'info',
      attributes: {},
      body: { text: 'curl --password=xyz789 https://example.invalid' },
    }
    const output = listener?.(record, () => record) as { body: { text: string } }
    expect(output.body.text).toBe('curl --password=*** https://example.invalid')
    expect(record.body.text).toContain('xyz789')
  })

  it('installRedaction：包裹已存在的 exporter，日志消息进入 sink 前脱敏', () => {
    const seen: Array<{ args?: unknown[] }> = []
    const exporter = {
      export(message: { args?: unknown[] }) {
        seen.push(message)
      },
    }
    const exporters = new Map<number, unknown>([[1, exporter]])
    const ctx: RedactionContext = {
      on() {},
      logger: { exporters },
    }
    const lines: string[] = []
    const report = installRedaction(ctx, { logSink: (line) => lines.push(line) })
    expect(report.exporters).toBe(1)
    expect(report.loggerService).toBe(true)
    expect(lines[0]).toContain('exporters=1')

    const error = new Error('boom')
    ;(exporter.export as (message: unknown) => void)({
      ts: 1,
      name: 'x',
      type: 'info',
      args: ['cmd %s', 'export API_KEY=abc123', { nested: 'Bearer fixture_only_123456' }, error],
    })
    const args = seen[0]?.args ?? []
    expect(args[0]).toBe('cmd %s')
    expect(args[1]).toBe('export API_KEY=***')
    expect((args[2] as { nested: string }).nested).toBe('Bearer ***')
    expect(args[3]).toBe(error)

    // 再装一次不会重复包裹
    const again = installRedaction(ctx, { logSink: (line) => lines.push(line) })
    expect(again.exporters).toBe(0)
  })

  it('wrapExporter 跳过没有 export 方法的对象', () => {
    expect(wrapExporter(null)).toBe(false)
    expect(wrapExporter({})).toBe(false)
  })
})
