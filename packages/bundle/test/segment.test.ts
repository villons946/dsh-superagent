/**
 * 分段器：策略判定的地基。
 *
 * 这些测试比 classify 的那 43 条更要紧——分段错了，错误形态是「漏判」，
 * 表现成安全漏洞而不是功能缺陷。所以这里不测「大致能拆开」，
 * 而是逐条钉住边界：引号、括号、未闭合、连续分隔符。
 */

import { describe, expect, it } from 'vitest'

import { splitSegments, tokenize } from '../src/policy/segment.ts'

const texts = (command: string): string[] => splitSegments(command).map((s) => s.text)

describe('基本分段', () => {
  it('单条命令不拆', () => {
    expect(texts('git status')).toEqual(['git status'])
  })

  it('分号在多语句之间拆开', () => {
    expect(texts('mkdir tmp; cd tmp; echo ok > note.txt')).toEqual([
      'mkdir tmp',
      'cd tmp',
      'echo ok > note.txt',
    ])
  })

  it('管道拆开', () => {
    expect(texts('Get-ChildItem | Remove-Item')).toEqual(['Get-ChildItem', 'Remove-Item'])
  })

  it('与或运算符拆开', () => {
    expect(texts('echo hi && rm -rf build')).toEqual(['echo hi', 'rm -rf build'])
    expect(texts('a || b')).toEqual(['a', 'b'])
  })

  it('换行也拆开', () => {
    expect(texts('cd tmp\necho ok')).toEqual(['cd tmp', 'echo ok'])
  })

  it('重定向不是分隔符', () => {
    expect(texts('mystery-tool > out.txt')).toEqual(['mystery-tool > out.txt'])
  })
})

describe('不该拆的地方', () => {
  it('引号里的分号不是边界', () => {
    expect(texts('echo "a; rm -rf b"')).toEqual(['echo "a; rm -rf b"'])
  })

  it('引号里的管道不是边界', () => {
    expect(texts('echo "a | b"')).toEqual(['echo "a | b"'])
  })

  it('括号里的管道不是边界', () => {
    const command = '$n = (Get-Content a.txt | Measure-Object -Line).Lines'
    expect(texts(command)).toEqual([command])
  })

  it('$() 里的分号不是边界', () => {
    expect(texts('echo $(a; b)')).toEqual(['echo $(a; b)'])
  })

  it('脚本块里的管道不是边界', () => {
    const command = 'Get-ChildItem -File | ForEach-Object { $_.Name | Out-Null }'
    expect(texts(command)).toEqual(['Get-ChildItem -File', 'ForEach-Object { $_.Name | Out-Null }'])
  })

  it('嵌套括号仍按深度处理', () => {
    expect(texts('x = ((a | b) | c)')).toEqual(['x = ((a | b) | c)'])
  })

  it('反斜杠转义的引号不结束字面量', () => {
    expect(texts('echo "a \\" ; b"')).toEqual(['echo "a \\" ; b"'])
  })

  it('单引号里的双引号不影响边界判断', () => {
    expect(texts("echo 'a \" ; b'")).toEqual(["echo 'a \" ; b'"])
  })
})

describe('畸形输入不抛错', () => {
  it('未闭合的双引号：剩余全部算一段', () => {
    expect(texts('echo "unclosed; rm -rf x')).toEqual(['echo "unclosed; rm -rf x'])
  })

  it('悬空的管道不产生空段', () => {
    expect(texts('ls |')).toEqual(['ls'])
  })

  it('连续分隔符不产生空段', () => {
    expect(texts('a;;b')).toEqual(['a', 'b'])
  })

  it('空白输入返回空数组', () => {
    expect(splitSegments('   ')).toEqual([])
    expect(splitSegments('')).toEqual([])
  })

  it('多余的括号不影响后续分段', () => {
    expect(texts('a ) ; b')).toEqual(['a )', 'b'])
  })
})

describe('位置与字面量标记', () => {
  it('start/end 精确指向原文', () => {
    const command = '  ls  ;  rm -rf build  '
    for (const segment of splitSegments(command)) {
      expect(command.slice(segment.start, segment.end)).toBe(segment.text)
    }
  })

  it('纯字符串字面量被标记', () => {
    expect(splitSegments('"just a string"')[0]!.literal).toBe(true)
    expect(splitSegments("'abc'")[0]!.literal).toBe(true)
  })

  it('带命令的字面量不算整体字面量', () => {
    expect(splitSegments('echo "x"')[0]!.literal).toBe(false)
    expect(splitSegments('"{0} | {1}" -f 1, 2')[0]!.literal).toBe(false)
  })
})

describe('tokenize', () => {
  it('按空白切分并去掉外层引号', () => {
    expect(tokenize('echo "a b"')).toEqual(['echo', 'a b'])
  })

  it('单引号同样去掉，内容原样', () => {
    expect(tokenize("echo 'a  b'")).toEqual(['echo', 'a  b'])
  })

  it('还原双引号内的转义', () => {
    expect(tokenize('echo "a \\" b"')).toEqual(['echo', 'a " b'])
  })

  it('空字符串 token 保留', () => {
    expect(tokenize('""')).toEqual([''])
  })

  it('空段返回空数组', () => {
    expect(tokenize('   ')).toEqual([])
  })
})
