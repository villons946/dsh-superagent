import { randomUUID } from 'node:crypto'

interface Event {
  type: string
  seq: number
  data: {
    id?: string
    files?: { path: string }[]
    reason?: { kind?: string }
    message?: { source?: { provider: string; model: string }; content: { type: string; text?: string }[] }
  }
}
type History = { snapshotEvents?: () => Event[]; ownEvents?: () => Event[] }

export function history(session: unknown): Event[] {
  const s = session as History | undefined
  return s?.ownEvents?.() ?? s?.snapshotEvents?.() ?? []
}

// Only accept a completed turn containing the exact forwarded message. Never
// infer success from an idle agent, or borrow a later turn's last response.
export function delivery(events: Event[], id: unknown) {
  if (typeof id !== 'string' || !id) return
  const start = events.findIndex(e => e.type === 'user/message' && e.data.id === id)
  if (start < 0) return
  const rest = events.slice(start + 1)
  const end = rest.findIndex(e => e.type === 'turn/end' || e.type === 'turn/start')
  const boundary = rest[end]
  if (boundary?.type !== 'turn/end' || boundary.data.reason?.kind !== 'completed') return
  const turn = rest.slice(0, end)
  if (turn.some(e => e.type === 'user/message' && (e.data as {source?: {kind?: string}}).source?.kind === 'user')) return
  const files = new Set(turn.flatMap(e => e.type === 'deliverables/presented'
    ? (e.data.files ?? []).map(file => file.path).filter(Boolean) : []))
  const reply = turn.reverse().find(e => e.type === 'assistant/message')
  const message = reply?.data.message
  const text = message?.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
  if (!reply || !text || !message?.source) return
  const { provider, model } = message.source
  const paths = [...files].filter(file => !text.includes(file))
  const body = paths.length ? [text, '交付文件', ...paths].join('\n') : text
  return { text: body, provider, model, seq: reply.seq }
}

// Relay only public text (including any artifact paths), never tool calls,
// private reasoning, replay state or usage. No followup on the source.
export function publish(session: unknown, target: string, turn: number, step: number, result: NonNullable<ReturnType<typeof delivery>>, originals: readonly unknown[] = []) {
  const source = { kind: 'model', provider: result.provider, model: result.model }
  const text = '来自会话 ' + target + ' · 回复 #' + result.seq + '\n\n' + result.text
  const message = { id: randomUUID(), role: 'assistant', source, content: [{ type: 'text', text }] }
  const origin = session as {
    surface: { nodes: readonly unknown[] }
    append(type: string, data: unknown, options?: { surfaceOp: string }): unknown
  }
  const first = origin.surface.nodes.length === 0
  // pre-step already owns the turn, but the silent agent won't open a step.
  // DSH validates these boundaries when reopening a persisted conversation.
  origin.append('step/start', { turn, step })
  try {
    // Mirror DSH's empty system head on a pristine surface. Otherwise the
    // next real request's system prompt makes the following resume invalid.
    if (first) {
      const head = { id: randomUUID(), role: 'system', content: [], source: { kind: 'system-prompt', sections: [] } }
      origin.append('system/message', { turn, step, message: head }, { surfaceOp: 'append' })
    }
    // Append the exact user input to history only. Never enqueue it again.
    for (const input of originals) {
      origin.append('user/message', input, { surfaceOp: 'append' })
    }
    origin.append('assistant/message', { turn, step, message, stream: [] }, { surfaceOp: 'append' })
  } finally {
    origin.append('step/end', { turn, step })
  }
}
