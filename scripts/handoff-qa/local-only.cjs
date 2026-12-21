// Process-local fake model. Never forward fetch requests or open TCP connections.
const net = require('node:net')
const fs = require('node:fs')
const original = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  let opts = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (typeof opts === 'number') opts = {port:opts, host:args[1]}
  if (opts?.port != null) {
    fs.appendFileSync(process.env.LAB_EVENTS, JSON.stringify({type:'blocked-network'}) + '\n')
    throw new Error('TCP is disabled for the test process')
  }
  return original.apply(this, args)
}
const {LAB_S1:S1,LAB_S2:S2,LAB_REPLY:reply,LAB_EVENTS:trace}=process.env
const BOTH=S1+' '+S2
globalThis.fetch = async (url, init={})=>{
  const endpoint = new URL(url?.url || url)
  if (endpoint.origin !== 'http://127.0.0.1:9911' || !/\/(models|messages)$/.test(endpoint.pathname)) {
    fs.appendFileSync(trace,JSON.stringify({type:'blocked-network'})+'\n')
    throw new Error('No transport available for this endpoint')
  }
  if (endpoint.pathname.endsWith('/models')) return Response.json({data:[]})
  const {messages=[]}=JSON.parse(init.body)
  const includes=messages.flatMap(m=>{
    if (m.role!=='user')return []
    const s=JSON.stringify(m.content)
    return s.includes(BOTH) ? ['combined'] : s.includes(S1) ? ['alpha'] : s.includes(S2) ? ['beta'] : []
  })
  fs.appendFileSync(trace,JSON.stringify({type:'offline-model',includes,guidance:init.body.includes('write creates missing parent directories')})+'\n')
  const lines=[]
  const emit = (type,payload)=>lines.push('event: '+type+'\ndata: '+JSON.stringify({type,...payload})+'\n\n')
  emit('message_start',{message:{id:'msg_offline_'+Date.now(),type:'message',role:'assistant',model:'fake',content:[],stop_reason:null,usage:{input_tokens:30,output_tokens:0}}})
  const results=messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='tool_result'):[])
  if (process.env.LAB_FILES==='1' && results.some(r=>r.is_error)) throw Error('File operation failed')
  const inputs=['dev.json','staging.json','prod.json']
  if (process.env.LAB_FILES==='1' && results.length<4) {
    const index=results.length
    const tool=index<3?'read':'write'
    let input
    if (index<3) input={file_path:inputs[index]}
    else {
      const rows=results.map((r,i)=>inputs[i]+(JSON.stringify(r.content).includes('region')?' OK':' MISSING region'))
      input={file_path:'reports/check.md',content:rows.join('\n')+'\n'}
    }
    emit('content_block_start',{index:0,content_block:{type:'tool_use',id:'check_task_'+index,name:tool,input:{}}})
    emit('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify(input)}})
    emit('content_block_stop',{index:0})
    emit('message_delta',{delta:{stop_reason:'tool_use'},usage:{output_tokens:15}})
    emit('message_stop',{})
    return new Response(lines.join(''),{headers:{'content-type':'text/event-stream','cache-control':'no-cache'}})
  }
  emit('content_block_start',{index:0,content_block:{type:'text',text:''}})
  emit('content_block_delta',{index:0,delta:{type:'text_delta',text:reply}})
  emit('content_block_stop',{index:0})
  emit('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:15}})
  emit('message_stop',{})
  return new Response(lines.join(''),{headers:{'content-type':'text/event-stream','cache-control':'no-cache'}})
}
