/**
 * 命令分级：安全边界的规格。
 *
 * 43 个用例逐条搬自 SuperAgent 的 `tests/test_policy.py`。
 * 它们不是「示例」，是**行为定义**——每条都对应一次真实误判：
 *
 * - `echo "format C:"` 被当成 format 命令（正则版的错）
 * - `foo /c bar` 把 `/c` 当路径，报「越界」
 * - `Get-ChildItem | Remove-Item` 只看第一个词就放行
 * - `$x = Remove-Item ...` 因为以 `$` 开头就当成无害赋值
 *
 * 改实现时先改这里，再改代码；反过来会丢掉判据。
 */

import { describe, expect, it } from 'vitest'

import { classify } from '../src/policy/classify.ts'
import { jail } from '../src/policy/jail.ts'
import type { Level, PolicyOptions } from '../src/policy/types.ts'

const WORKSPACE = 'C:/work/proj'

const OPTIONS: PolicyOptions = {
  cwd: WORKSPACE,
  roots: [WORKSPACE],
  platform: 'win32',
}

const level = (command: string): Level => classify(command, OPTIONS).level

describe('级别判定', () => {
  const cases: Array<[string, Level]> = [
    ['ls', 'allow'],
    ['dir', 'allow'],
    ['git status', 'allow'],
    ['git log --oneline -5', 'allow'],
    ['echo hello', 'allow'],
    ['python --version', 'allow'],
    ['git push origin main', 'ask'],
    ['git reset --hard', 'ask'],
    ['rm -rf build', 'ask'],
    ['Remove-Item -Recurse -Force .\\tmp', 'ask'],
    ['npm install', 'ask'],
    ['pip install requests', 'ask'],
    ['curl https://example.com', 'ask'],
    ['format C:', 'deny'],
    ['diskpart', 'deny'],
    ['bcdedit /set x y', 'deny'],
    ['cipher /w:C:', 'deny'],
    ['some-unknown-binary --flag', 'ask'],
    ['./deploy.ps1', 'ask'],
  ]

  it.each(cases)('%s → %s', (command, expected) => {
    expect(level(command)).toBe(expected)
  })
})

describe('路径与越界', () => {
  it('根外路径升级为询问', () => {
    const verdict = classify('type C:\\Windows\\win.ini', OPTIONS)
    expect(verdict.level).toBe('ask')
    expect(verdict.reason).toContain('outside the allowed roots')
  })

  it('根内路径保持放行', () => {
    expect(level(`type ${WORKSPACE}/notes.txt`)).toBe('allow')
  })

  it('相对路径穿越升级为询问', () => {
    expect(level('cat ..\\..\\secret.txt')).toBe('ask')
  })

  it('未知命令带重定向也升级', () => {
    expect(level('mystery-tool > out.txt')).toBe('ask')
  })
})

describe('引号与程序名', () => {
  it('echo 里的字符串不会被当成程序', () => {
    // 正则版会在这里看到 "format" 并直接拒绝。
    expect(level('echo "format C:"')).toBe('allow')
  })

  it('空白与无法解析的输入判拒绝', () => {
    expect(level('   ')).toBe('deny')
  })
})

describe('shell 包装器', () => {
  // 判的是包装器里真正要跑的那条命令，不是 `bash` 这个名字。
  it('bash -c 里的命令参与判定', () => {
    const verdict = classify('bash -c "rm -rf /"', OPTIONS)
    expect(verdict.level).toBe('deny')
    expect(verdict.reason).toContain('bash')
    expect(verdict.reason).toContain('drive root')
  })

  it('包装器里是只读命令就放行', () => {
    expect(level('bash -c "ls -la"')).toBe('allow')
  })

  it('cmd /c 同样解析', () => {
    expect(level('cmd /c "del /f /s C:"')).toBe('deny')
  })

  it('powershell -Command 同样解析', () => {
    expect(level('powershell -Command "format C:"')).toBe('deny')
  })

  it('嵌套也没问题', () => {
    expect(level('bash -c "bash -c \\"rm -rf /\\""')).toBe('deny')
  })

  it('嵌套过深时保守为询问', () => {
    const deep = 'bash -c "bash -c "bash -c "bash -c "ls""""'
    expect(level(deep)).toBe('ask')
  })

  it('不带 -c 的 shell 是交互式，需要询问', () => {
    expect(level('bash')).toBe('ask')
  })
})

describe('删除盘根', () => {  // Python 版把这三条都判成 ask —— 等人点一下「同意」机器就没了。
  // 这里改成 deny：盘根删除没有「再来一次」的机会。
  it.each(['rm -rf /', 'del /f /s C:\\', 'rm -rf C:\\*'])('%s 直接拒绝', (command) => {
    expect(level(command)).toBe('deny')
  })

  it('删普通目录仍然只是询问', () => {
    expect(level('rm -rf build')).toBe('ask')
  })
})

describe('理由可读', () => {
  it('全放行时给出的是段的理由，不是占位符', () => {
    expect(classify('git status', OPTIONS).reason).toContain('read-only')
  })
})

describe('复合命令取最严的一段', () => {
  const cases: Array<[string, Level]> = [
    ['pwd; Get-ChildItem -Force | Select-Object -First 20 Name', 'allow'],
    ['Get-ChildItem | Select-Object -First 5', 'allow'],
    ['mkdir tmp; cd tmp; echo ok > note.txt', 'allow'],
    ['Get-ChildItem | Remove-Item', 'ask'],
    ['echo hi && rm -rf build', 'ask'],
    ['echo ok; format C:', 'deny'],
    ['git status | Select-String modified', 'allow'],
  ]

  it.each(cases)('%s → %s', (command, expected) => {
    expect(level(command)).toBe(expected)
  })

  it('引号里的分号不是分段边界', () => {
    expect(level('echo "a; rm -rf b"')).toBe('allow')
  })
})

describe('PowerShell 管道', () => {
  const cases: string[] = [
    'New-Item -ItemType Directory -Force tmp | Out-Null',
    'Get-ChildItem | Out-Null',
    'Get-Content x | Select-Object -First 5 | Format-Table',
    'Test-Path tmp',
  ]

  it.each(cases)('%s 是正常管道', (command) => {
    expect(level(command)).toBe('allow')
  })

  it('管道符后面的破坏性动词仍然生效', () => {
    expect(level('Get-ChildItem | Remove-Item')).toBe('ask')
    expect(level('Get-Process | Stop-Process')).toBe('ask')
  })
})

describe('赋值与字符串表达式', () => {
  it('变量赋值按其右值判定', () => {
    const harmless =
      '$n = (Get-Content a.txt | Measure-Object -Line).Lines; ' +
      '"total=$n"; Set-Content -Path summary.md -Value "x"; Get-Content summary.md'
    expect(level(harmless)).toBe('allow')
    expect(level('$x = Remove-Item -Recurse foo')).toBe('ask')
    expect(level('$y = 3')).toBe('allow')
  })

  it('纯字符串字面量无害', () => {
    expect(level('"just a string"')).toBe('allow')
  })

  it('以引号开头的格式化表达式无害', () => {
    expect(level('"{0} | {1} bytes" -f $_.Name, $_.Length')).toBe('allow')
    expect(level('Get-ChildItem -File | ForEach-Object { "{0}" -f $_.Name }')).toBe('allow')
  })
})

describe('Windows 开关', () => {
  it('/c 不会被当成路径', () => {
    // 曾经把 `/c` 解析成 `E:\c`，被误报为越界。
    expect(classify('foo /c bar', OPTIONS).reason).not.toContain('outside the allowed roots')
  })
})

describe('路径监狱', () => {
  it('相对路径落在工作目录内，绝对越界路径被拒绝', () => {
    // Windows 上 resolve 会产出反斜杠，比较前统一成正斜杠。
    const inside = jail('sub/file.txt', OPTIONS).replaceAll('\\', '/')
    expect(inside).toContain(WORKSPACE)
    expect(() => jail('C:/Windows/system.ini', OPTIONS)).toThrow()
  })
})
