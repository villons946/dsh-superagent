import { describe, expect, it } from 'vitest'
import { delivery, publish } from '../src/scope/delivery.js'

const input = { type: 'user/message', seq: 1, data: { id: 'forwarded' } }
const files = { type: 'deliverables/presented', seq: 2, data: { files: [{path:'report.md'}, {path:'report.md'}] } }
const reply = { type: 'assistant/message', seq: 3, data: { message: {
  source: { provider:'test', model:'demo' },
  content: [{type:'reasoning',text:'private'}, {type:'text',text:'检查通过'}],
} } }
const end = { type:'turn/end', seq:4, data:{reason:{kind:'completed'}} }
const batch = [input, files, reply, end]

describe('handoff result', () => {
  it('pins a single completed turn even after another topic', () => {
    const later = { ...reply, seq: 7, data: { message: { ...reply.data.message, content:[{type:'text',text:'music'}] } } }
    const result = delivery([...batch, later, end], 'forwarded')!
    expect(result.text).toBe('检查通过\n交付文件\nreport.md')
    const events: unknown[] = []
    publish({surface: { nodes: [{}] }, append: (type: string, data: unknown) => events.push({ type, data })}, 'B', 2, 1, result)
    expect(events).toEqual([
      { type: 'step/start', data: { turn: 2, step: 1 } },
      { type: 'assistant/message', data: expect.objectContaining({ turn: 2, step: 1, stream: [] }) },
      { type: 'step/end', data: { turn: 2, step: 1 } },
    ])
    expect(JSON.stringify(events)).toContain('来自会话 B')
    expect(JSON.stringify(events)).not.toMatch(/private|music/)
  })

  it('reserves a system head before a fresh session receives its first reply', () => {
    const events: unknown[] = []
    const session = {
      surface: { nodes: [] },
      append: (type: string, data: unknown, options: unknown) => events.push({ type, data, options }),
    }
    publish(session, 'B', 1, 1, delivery(batch, 'forwarded')!)
    expect(events).toEqual([
      expect.objectContaining({ type: 'step/start' }),
      { type: 'system/message', data: { turn: 1, step: 1, message: {
        id: expect.any(String), role: 'system', content: [], source: { kind: 'system-prompt', sections: [] },
      } }, options: { surfaceOp: 'append' } },
      expect.objectContaining({ type: 'assistant/message', options: { surfaceOp: 'append' } }),
      expect.objectContaining({ type: 'step/end' }),
    ])
  })

  it('persists the exact original input before the result without re-enqueuing', () => {
    const original = { role: 'user', source: { kind: 'user' }, id: 'forwarded', content: [{ type: 'text', text: '第一行\n  第二行' }] }
    const events: { type: string; data: unknown }[] = []
    const session = {
      surface: { nodes: [] },
      append: (type: string, data: unknown) => events.push({ type, data }),
    }
    publish(session, 'B', 1, 1, delivery(batch, 'forwarded')!, [original])
    expect(events.map(e => e.type)).toEqual(['step/start', 'system/message', 'user/message', 'assistant/message', 'step/end'])
    expect(events[2]?.data).toBe(original)
  })

  it('closes the receipt step even if appending the message fails', () => {
    const types: string[] = []
    const session = { surface: { nodes: [{}] }, append(type: string) {
      types.push(type)
      if (type === 'assistant/message') throw new Error('write failed')
    } }
    expect(() => publish(session, 'B', 1, 1, delivery(batch, 'forwarded')!)).toThrow('write failed')
    expect(types).toEqual(['step/start', 'assistant/message', 'step/end'])
  })

  it('rejects unrelated, failed and unfinished turns', () => {
    expect(delivery(batch, 'other')).toBeUndefined()
    expect(delivery(batch.slice(0, 3), 'forwarded')).toBeUndefined()
    expect(delivery([input, reply, {...end, data:{reason:{kind:'aborted'}}}, ...batch], 'forwarded')).toBeUndefined()
  })

  it('does not repeat a file already present in final text', () => {
    const explicit = { ...reply, data:{ message:{...reply.data.message,content:[{type:'text',text:'见 report.md'}]} } }
    expect(delivery([input,files,explicit,end], 'forwarded')?.text).toBe('见 report.md')
  })
})
