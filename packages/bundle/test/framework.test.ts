/**
 * framework 动态解析测试：用临时 node_modules 模拟 0.2.2（session 同时导出
 * buildForkSeed + appendPluginRecord）与 0.3.0（buildForkSeed 仍在 session、
 * appendPluginRecord 迁到 dsh-session-store），验证按能力合并与缓存/重置。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultAgentOptions, loadSessionModule, resetSessionModuleCache } from '../src/framework.ts'

const tempDirs: string[] = []

function makeTemp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superdsh-framework-'))
  tempDirs.push(dir)
  return dir
}

function writeModule(root: string, name: string, source: string): void {
  const dir = path.join(root, 'node_modules', '@deepseek-ai', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.0.0', main: 'index.mjs' }))
  fs.writeFileSync(path.join(dir, 'index.mjs'), source, 'utf8')
}

function writeEntry(root: string): string {
  const entry = path.join(root, 'entry.mjs')
  fs.writeFileSync(entry, '// fake dsh entry\n', 'utf8')
  return entry
}

afterEach(() => {
  resetSessionModuleCache()
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
    } catch {
      // Windows 偶发占用；测试临时目录，失败不影响断言。
    }
  }
})

describe('loadSessionModule', () => {
  it('0.2.2 布局：session 同时提供 buildForkSeed 与 appendPluginRecord', async () => {
    const root = makeTemp()
    writeModule(
      root,
      'dsh-session',
      [
        'export function buildForkSeed(events, boundary) { return events.slice(0, boundary + 1) }',
        'export function appendPluginRecord(session, type, data) { session.records.push({ type, data }); return session.records.length }',
      ].join('\n'),
    )
    const entry = writeEntry(root)
    const mod = await loadSessionModule(entry)
    expect(mod).not.toBeNull()
    expect(mod?.buildForkSeed?.([0, 1, 2], 1)).toEqual([0, 1])
    const session = { records: [] as Array<{ type: string; data: unknown }> }
    expect(mod?.appendPluginRecord?.(session, 'plugin:x', { a: 1 })).toBe(1)
    expect(session.records).toEqual([{ type: 'plugin:x', data: { a: 1 } }])
  })

  it('0.3.0 布局：buildForkSeed 来自 session，appendPluginRecord 来自 session-store', async () => {
    const root = makeTemp()
    writeModule(
      root,
      'dsh-session',
      'export function buildForkSeed(events, boundary) { return events.slice(0, boundary + 1) }',
    )
    writeModule(
      root,
      'dsh-session-store',
      'export function appendPluginRecord(session, type, data) { session.records.push({ type, data }); return session.records.length }',
    )
    const entry = writeEntry(root)
    const mod = await loadSessionModule(entry)
    expect(mod).not.toBeNull()
    expect(mod?.buildForkSeed?.([0, 1, 2], 1)).toEqual([0, 1])
    const session = { records: [] as Array<{ type: string; data: unknown }> }
    expect(mod?.appendPluginRecord?.(session, 'plugin:y', { b: 2 })).toBe(1)
    expect(session.records).toEqual([{ type: 'plugin:y', data: { b: 2 } }])
  })

  it('模块缺失时返回 null；缓存可重置', async () => {
    const root = makeTemp()
    const entry = writeEntry(root)
    expect(await loadSessionModule(entry)).toBeNull()

    writeModule(root, 'dsh-session', 'export function buildForkSeed(events, boundary) { return events.slice(0, boundary + 1) }')
    // 未重置前仍命中 null 缓存
    expect(await loadSessionModule(entry)).toBeNull()
    resetSessionModuleCache()
    const mod = await loadSessionModule(entry)
    expect(mod?.buildForkSeed?.([0, 1], 0)).toEqual([0])
  })

  it('defaultAgentOptions 复制当前默认模型选择，不可用时返回 null', () => {
    expect(defaultAgentOptions({ get: () => ({ currentSelection: () => ({ provider: 'p', model: 'm' }) }) })).toEqual({
      provider: 'p',
      model: 'm',
    })
    expect(defaultAgentOptions({ get: () => ({}) })).toBeNull()
    expect(defaultAgentOptions({ get: () => { throw new Error('unavailable') } })).toBeNull()
  })
})
