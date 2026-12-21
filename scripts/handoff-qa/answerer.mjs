import { appendFileSync } from 'node:fs'

export const name = 'lab-route-answerer'

export function apply(ctx) {
  const { LAB_ANSWER: action, LAB_EVENTS: trace } = process.env
  function record(type, fields) {
    appendFileSync(trace, JSON.stringify({type, ...fields}) + '\n')
  }
  record('started', {action})
  ctx.on('user-questions/request', async (request, next) => {
    const q = request.questions[0]
    const id = request.agent?.session?.id
    record('question', {id, question:q, count:request.questions.length})
    if (q?.id !== 'route-target') return next()
    if (action === 'cancel' || action === 'abort') {
      const code = action === 'cancel' ? 'ASK_CANCELLED' : 'ASK_ABORTED'
      throw Object.assign(new Error(code), {name:'UserQuestionError', code})
    }
    const selected = action === 'recommended' ? [q.options[0].label]
      : action === 'other' ? [q.options[1].label]
      : action === 'stay' ? [q.options.at(-1).label] : []
    return {answers:[{id:q.id, selected, ...(action === 'custom' ? {custom:'测试自定义'} : {})}]}
  }, {global:true})
  ctx.on('approval/request', async (request, next) => {
    record('approval', {id:request.agent?.session?.id, tool:request.toolName})
    return next()
  }, {global:true})
}
