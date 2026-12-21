// Offline DSH handoff regression. See DEVELOPMENT.md for required paths.
import {spawn} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {once} from 'node:events'
const base = import.meta.dirname
const historyMode = process.argv.includes('--history')
const node = process.execPath
const { DSH_QA_CLI: cliRoot, DSH_QA_VERSION: expectedVersion, DSH_QA_ROOT: root, DSH_QA_BUNDLE: source } = process.env
assert.ok(cliRoot && expectedVersion && root && source, 'Set DSH_QA_CLI, DSH_QA_VERSION, DSH_QA_ROOT and DSH_QA_BUNDLE')
const replay = process.env.DSH_QA_RESUME
if (replay) assert.ok(!historyMode && /^run-[a-zA-Z0-9_-]{6}$/.test(replay))
const fileMode=process.argv.includes('--files')
assert.ok(!fileMode || (!historyMode && !replay), '--files is a standalone scenario')
const priorDir = replay && path.join(root,replay)
const cli = path.join(cliRoot,'lib','bin.js')
const run = fs.mkdtempSync(path.join(mkdir(root),'run-'))
const cwd = path.join(priorDir || run,'project')
const tmp = path.join(run,'tmp')
function mkdir(dir){ fs.mkdirSync(dir,{recursive:true});return dir }
if (!replay) mkdir(cwd)
mkdir(tmp)
const read = p => fs.readFileSync(p,'utf8')
const json = (p,data) => fs.writeFileSync(p,JSON.stringify(data,null,2)+'\n')
const hash = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const expected = hash(path.join(source,'lib','index.js'))
const version = JSON.parse(read(path.join(cliRoot,'package.json'))).version
assert.equal(version, expectedVersion)
assert.equal(process.execPath.toLowerCase(),node.toLowerCase())
assert.equal(hash(path.join(source,'lib','index.js')), expected)
const seedDir = path.join(run,'base-home')
const bundle = 'superdsh-bundle'
const answerer = 'lab-route-answerer'
const profileName = 'routelab'
const pr = mkdir(path.join(seedDir,'profiles',profileName))
const modules = mkdir(path.join(pr,'node_modules'))
const probe = mkdir(path.join(modules,answerer))
fs.cpSync(source,path.join(modules,bundle),{recursive:true})
assert.equal(hash(path.join(modules,bundle,'lib','index.js')), expected)
fs.copyFileSync(path.join(base,'answerer.mjs'),path.join(probe,'index.mjs'))
json(path.join(probe,'package.json'), {name:answerer,version:'0.0.1',type:'module',main:'index.mjs',
  exports:{'.':'./index.mjs','./cordis.patch.yml':'./cordis.patch.yml','./package.json':'./package.json'},dsh:{bundle:{patch:'./cordis.patch.yml'}}})
fs.writeFileSync(path.join(probe,'cordis.patch.yml'),'- insert:\n    - id: lab-route-answerer\n      name: lab-route-answerer\n')
json(path.join(pr,'package.json'),{name:'dsh-profile-routelab',private:true,dependencies:{[bundle]:JSON.parse(read(path.join(source,'package.json'))).version,[answerer]:'0.0.1'},
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-headless',bundle,answerer]}}})
fs.writeFileSync(path.join(pr,'cordis.yml'),'[]\n')
// Suppress background title-only calls in this throwaway profile to count conversation requests directly.
fs.writeFileSync(path.join(pr,'cordis.patch.yml'),'- id: session-title-llm\n  disabled: true\n- id: session-telemetry-otel\n  disabled: true\n')
fs.writeFileSync(path.join(pr,'pnpm-workspace.yaml'),'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
const S1 = 'alpha amber atlas arch apricot'
const S2 = 'beta blue black bravo berry'
const BOTH = S1+' '+S2
const report = fileMode ? path.join(cwd,'reports','check.md') : path.join(cwd,'report.md')
const inputs = Object.fromEntries(['dev.json','staging.json','prod.json'].map(name=>[name,JSON.parse(read(path.join(base,'../../examples/region-check',name)))]))
const reportContent=fileMode ? 'dev.json OK\nstaging.json MISSING region\nprod.json OK\n' : '3 files checked'
const beforeHash=new Map()
if (fileMode) {
  for (const [name,config] of Object.entries(inputs)) {
    const file=path.join(cwd,name)
    json(file,config)
    beforeHash.set(file,hash(file))
  }
} else if (!replay) fs.writeFileSync(report,reportContent)
function splitLines(s){return s.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line))}
function snapshot(home){
  const dir=path.join(home,'sessions')
  const result={}
  if(!fs.existsSync(dir))return result
  for(const key of fs.readdirSync(dir,{recursive:true})){
    if(!key.endsWith('session.v4.jsonl.zstd'))continue
    const id=path.basename(path.dirname(key))
    const buf=fs.readFileSync(path.join(dir,key))
    const marker=Buffer.from('28b52ffd','hex')
    const starts=[]
    for(let k=buf.indexOf(marker);k!==-1;k=buf.indexOf(marker,k+4))starts.push(k)
    assert.equal(starts[0],0)
    const decoded=Buffer.concat(starts.map((start,i)=>zlib.zstdDecompressSync(buf.subarray(start,starts[i+1]??buf.length))))
    result[id]=splitLines(decoded.toString('utf8'))
  }
  return result
}
const summary={run,historyMode,fileMode,cliVersion:version,node:process.version,bundleVersion:JSON.parse(read(path.join(source,'package.json'))).version,
  bundleIndexSHA256:expected,started:new Date().toISOString(),cases:{}}
const resultFile=path.join(run,'results.json')
const save=()=>json(resultFile,summary)
async function turn(label,home,action,task,sessionId) {
  const executeFiles=fileMode && action==='recommended'
  const conclusion=executeFiles ? '3 files checked. staging.json missing region' : '3 files checked'
  const reply = ['named','score','sample'].includes(label) ? '样例已收到' : ['recommended','other'].includes(action) ? conclusion+' · '+report : 'Other topic '+label
  // The two seed conversations do not require automatic naming. Restore
  // the native first-prompt model on this disposable profile before handoff.
  if (executeFiles) {
    fs.writeFileSync(path.join(home,'profiles',profileName,'cordis.patch.yml'),
      '- id: session-telemetry-otel\n  disabled: true\n')
  }
  const prior=snapshot(home)
  const trace=path.join(run,label+'.events.jsonl')
  const user=mkdir(path.join(run,'fake-user'))
  const env={
    PATH:path.dirname(node)+';'+process.env.SystemRoot+'\\System32',SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
    USERPROFILE:user,HOME:user,APPDATA:mkdir(path.join(user,'roaming')),LOCALAPPDATA:mkdir(path.join(user,'local')),
    TEMP:tmp,TMP:tmp,DSH_HOME:home,DSH_TELEMETRY_DISABLED:'1',DEEPSEEK_API_KEY:'offline-fixture',
    DEEPSEEK_BASE_URL:'http://127.0.0.1:9911',DEEPSEEK_BASE_URL_TRUST:'1',
    LAB_FILES:executeFiles?'1':'0',LAB_ANSWER:action,LAB_EVENTS:trace,LAB_S1:S1,LAB_S2:S2,LAB_REPLY:reply,
  }
  const args=['--require',path.join(base,'local-only.cjs'),cli,'--profile',profileName,'--approval-policy','ask']
  if (sessionId)args.push('--session-id',sessionId)
  args.push(task)
  const child=spawn(node,args,{cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:45000})
  let output=''
  for(const pipe of [child.stdout,child.stderr]){
    pipe.setEncoding('utf8');pipe.on('data',chunk=>{output+=chunk})
  }
  const [status,signal]=await once(child,'close')
  fs.writeFileSync(path.join(run,label+'.log'),output)
  const traceEvents=fs.existsSync(trace)?splitLines(read(trace)):[]
  const requests=traceEvents.filter(e=>e.type==='offline-model')
  const current=snapshot(home)
  const changes = Object.entries(current).map(([id,events])=>[id,events.slice(prior[id]?.length??0)]).filter(([,events])=>events.length)
  const subjects=changes.map(([id,events])=>({
    id, types:events.map(e=>e.type),
    routes:events.filter(e=>e.type==='plugin:superdsh/route').map(e=>e.data),
    userMessages:events.filter(e=>e.type==='user/message').length,
    messageKinds:events.filter(e=>e.type==='user/message').map(e=>e.data?.source?.kind),
    requests:events.filter(e=>e.type==='request/header').length,
    sequence:events.map(e=>[e.seq,e.type,e.data?.source?.kind??null]),
    requested:events.filter(e=>e.type==='user/message' && e.data.source?.kind==='user' && JSON.stringify(e.data.content).includes(task)).length,
    replied:events.filter(e=>e.type==='assistant/message' && e.data.message.content.some(b=>b.text===reply)).length,
    completed:events.filter(e=>e.type==='turn/end' && e.data.reason?.kind==='completed').length,
  }))
  const questions=traceEvents.filter(e=>e.type==='question')
  const approvals=traceEvents.filter(e=>e.type==='approval')
  const routes=subjects.flatMap(s=>s.routes)
  const source=subjects.find(s=>s.routes.length)
  const route=source?.routes?.[0]
  const target=subjects.find(s=>s.id===(route?.question?.chosen ?? route?.target))
  const outcome=route?.question?.outcome
  const q=questions[0]?.question
  const expectSwitch=['recommended','other','direct'].includes(action)
  const checks={
    exited:status===0, started:traceEvents.filter(e=>e.type==='started').length===1, localOnly:!traceEvents.some(e=>e.type==='blocked-network'),
    requestCount:requests.length===(executeFiles?5:1), oneRoute:routes.length===1,
    noApproval:approvals.length===0 && !route?.approval && !subjects.some(s=>s.types.some(t=>['approval/asked','approval/decided'].includes(t))),
    sourceCompleted:source?.completed===1, correctResume:!sessionId || source?.id===sessionId,
    answeredOnce:subjects.reduce((n,s)=>n+s.requested,0)===(expectSwitch?2:1) && subjects.reduce((n,s)=>n+s.replied,0)===1,
  }
  if(action==='seed'||action==='topic'){
    checks.seed=questions.length===0 && route?.kind==='new'
  }else if(action==='direct'){
    const intended=summary.cases.seed1.subjects[0].id
    Object.assign(checks,{
      direct:route?.kind==='attach' && route?.attach?.outcome==='switched' && route?.target===intended,
      noQuestion:questions.length===0 && !route?.question,
      target:subjects.length===2 && target?.id===intended && target.requests===1 && target.requested===1 && target.replied===1 && target.completed===1 && target.routes.length===0,
      silent:source?.requests===0 && !source.types.includes('request/context') && !source.types.includes('tool/call'),
      receipt:current[source.id].filter(e=>e.type==='assistant/message' && e.data.message.content.some(b=>b.text?.startsWith('来自会话 '+intended) && b.text.endsWith(reply))).length===1,
    })
  }else{
    Object.assign(checks,{
      ask:route?.kind==='ask' && !route?.question?.fallback, oneQuestion:questions.length===1 && questions[0].id===source?.id && questions[0].count===1,
      singleChoice:q?.id==='route-target' && q.header==='路由确认' && q.multiSelect===false,
      labels:q?.options?.[0]?.label?.endsWith('（推荐）')===true && q.options.at(-1).label==='留在当前会话（不转交）',
      subjectCount:sessionId ? q?.options?.length>=2 : q?.options?.length===3,
      sameInput:requests[0]?.includes.includes('combined')===true,
    })
    if (expectSwitch) {
      if (executeFiles) {
        // DSH can reuse a header across steps. Count provider requests separately.
        const count=type=>target?.types.filter(t=>t===type).length
        checks.fileGuidance=requests[0]?.guidance===true
        checks.multistep= requests.every(r=>r.includes.includes('combined')) &&
          count('assistant/message')===5 && count('step/start')===5 && count('step/end')===5 &&
          count('tool/call')===4 && count('tool/result')===4
      }
      const index=action==='other'?1:0
      const selected=q?.options?.[index]
      Object.assign(checks,{
        chosen:outcome==='answered' && !!target && target.id!==source.id && selected?.description?.includes(target.id)===true && route.question.selected?.[0]===selected.label,
        switched:route?.attach?.outcome==='switched' && subjects.length===2,
        delivery:current[source.id].filter(e=>e.type==='assistant/message' && e.data.message.content.some(b=>b.text?.startsWith('来自会话 '+target.id) && b.text.endsWith(reply))).length===1,
        receiptStep:source.types.filter(t=>['step/start','assistant/message','step/end'].includes(t)).join(',')==='step/start,assistant/message,step/end',
        systemHead:source.types.filter(t=>t==='system/message').length===(sessionId ? 0 : 1),
        original:source.requested===1 && route.forwardedIds?.length===1 &&
          current[target.id].some(e=>e.type==='user/message' && e.data.id===route.forwardedIds[0] &&
            current[source.id].some(m=>m.type==='user/message' && m.data.id===e.data.id && JSON.stringify(m.data.content)===JSON.stringify(e.data.content))),
        title:current[source.id].some(e=>e.type==='session/title' && e.data.title?.trim()) &&
          (!sessionId || !source.types.includes('session/title')),
        silentSource:!source.types.some(t=>['session/title-llm-request','session-log-deepseek/delivery-accepted','request/context','tool/call'].includes(t)) && source?.userMessages===1 && source?.replied===0 && source?.requests===0,
        processedTarget:target?.requests===1 && target?.completed===1 && target?.requested===1 && target?.replied===1 && target.routes.length===0,
        skipLog:(output.match(/skipped forwarded turn/g)??[]).length===1,
      })
    }else{
      Object.assign(checks,{
        stayed:subjects.length===1 && !route?.attach && source?.requested===1 && source?.replied===1,
        answer:action==='custom' ? outcome==='custom' && route?.question?.custom==='测试自定义'
          : action==='cancel'||action==='abort' ? outcome==='cancelled' && route?.question?.error===(action==='cancel'?'ASK_CANCELLED':'ASK_ABORTED')
          : outcome==='stay' && (action==='skip' ? !route.question.selected : route.question.selected?.[0]==='留在当前会话（不转交）'),
      })
    }
  }
  const failures=Object.keys(checks).filter(key=>checks[key]!==true)
  const record=summary.cases[label]={status,signal,action,questions,approvalCount:approvals.length,requests,subjects,checks,failures}
  save()
  console.log(label, 'routes='+routes.length,'questions='+questions.length,'requests='+requests.length, failures.length?'FAIL '+failures.join(','):'PASS')
  if(status!==0)console.log(output.slice(-1500))
  if (action==='seed')assert.deepEqual(failures,[])
  return target?.id
}
console.log(run)
try{
  if (replay) {
    const previous=JSON.parse(read(path.join(priorDir,'results.json')))
    assert.ok(previous.ok && !previous.historyMode)
    assert.equal(previous.bundleIndexSHA256,expected)
    const evidence=previous.cases.recommended.evidence
    assert.ok(evidence.sourceResumed && evidence.aUnchanged)
    assert.equal(evidence.report,report)
    const home=path.join(run,'resume-home')
    fs.cpSync(seedDir,home,{recursive:true})
    fs.cpSync(path.join(priorDir,'recommended-home','sessions'),path.join(home,'sessions'),{recursive:true})
    const frozen=snapshot(home)[evidence.source]
    assert.equal(frozen.filter(e=>e.type==='assistant/message' && e.data.message.content.some(b=>b.text?.includes(report))).length,1)
    await turn('upgrade-reopen',home,'topic','describe lunar geology',evidence.source)
    const resumed=snapshot(home)[evidence.source]
    assert.ok(JSON.stringify(resumed.slice(0,frozen.length))===JSON.stringify(frozen))
    assert.equal(read(report),'3 files checked')
    summary.resume={from:previous.cliVersion,dir:replay,evidence}
  } else {
    await turn('seed1',seedDir,'seed',S1)
    await turn('seed2',seedDir,'seed',S2)
    if (!historyMode && !fileMode) {
      const first=summary.cases.seed1.subjects[0].id
      for(const [label,action,task] of [
        ['named','direct',first+' 请只回复“样例已收到”。'],
        ['score','direct',S1+' 请只回复“样例已收到”。'],
        ['sample','other',BOTH+' 请只回复“样例已收到”，不要操作文件。'],
      ]) {
        const home=path.join(run,label+'-home')
        fs.cpSync(seedDir,home,{recursive:true})
        await turn(label,home,action,task)
      }
    }
    if (historyMode) {
      // All branches use the same independent test seeds and executable. Only the temporary profile differs.
      for (const [scenario, refreshIntervalMs, hadHistory] of [
        ['history',null,true], ['clock-first',undefined,false], ['clock-history',undefined,true], ['clock-due',5000,true]
      ]) {
        const home=path.join(run,scenario+'-home')
        fs.cpSync(seedDir,home,{recursive:true})
        if (refreshIntervalMs!==null) {
          const patch='- insert:\n    - id: time-context\n      name: "@deepseek-ai/dsh-time-context"\n'
            +(refreshIntervalMs===undefined?'':'      config:\n        refreshIntervalMs: '+refreshIntervalMs+'\n')
          fs.appendFileSync(path.join(home,'profiles',profileName,'cordis.patch.yml'),patch)
        }
        let existing
        if (hadHistory) {
          await turn(scenario+'-setup',home,'seed','unrelated previous input completed')
          existing=summary.cases[scenario+'-setup'].subjects[0].id
          if (refreshIntervalMs===5000) await new Promise(res=>setTimeout(res,5500))
        }
        await turn(scenario,home,'recommended',BOTH+' '+scenario,existing)
      }
    } else for(const action of fileMode ? ['recommended'] : ['recommended','other','stay','skip','cancel','abort','custom']){
      const home=path.join(run,action+'-home')
      fs.cpSync(seedDir,home,{recursive:true})
      if (fileMode) assert.ok(!fs.existsSync(path.dirname(report)),'Expected a fresh output path')
      const task=fileMode ? BOTH+' check region in dev.json, staging.json and prod.json and create reports/check.md' : BOTH+' 请只回复“样例已收到”，不要操作文件。'
      const session=await turn(action,home,action,task)
      if (fileMode) {
        assert.ok(session)
        assert.equal(read(report),reportContent)
      }
      if (session) {
        const a=summary.cases[action].subjects.find(s=>s.routes.length).id
        const frozen=snapshot(home)[a]
        await turn(action+'-next',home,'topic','discuss music and orchestras',session)
        const after=snapshot(home)
        assert.ok(JSON.stringify(after[a])===JSON.stringify(frozen),'A changed after B discussed music')
        assert.ok(JSON.stringify(after[session].filter(e=>e.type==='assistant/message').at(-1)).includes('Other topic'))
        const delivered = frozen.filter(e=>e.type==='assistant/message' && e.data.message.content.some(b=>b.text?.includes(report)))
        assert.equal(delivered.length,1)
        assert.equal(read(report),reportContent)
        const titleOf=events=>events.filter(e=>e.type==='session/title').at(-1)?.data.title
        const title=titleOf(frozen)
        assert.ok(title)
        const fact={title,source:a,target:session,seq:delivered[0].seq,report,bLaterTopic:'music',aUnchanged:true}
        if(action==='recommended'){
          await turn('reopen-source',home,'topic','hello tomorrow weather',a)
          const resumed=snapshot(home)[a]
          assert.equal(summary.cases['reopen-source'].status,0)
          assert.ok(JSON.stringify(resumed.slice(0,frozen.length))===JSON.stringify(frozen))
          await turn('reopen-again',home,'topic','what color is snow',a)
          assert.equal(summary.cases['reopen-again'].status,0)
          assert.ok(JSON.stringify(snapshot(home)[a].slice(0,resumed.length))===JSON.stringify(resumed))
          fact.sourceResumed=true
          assert.equal(titleOf(snapshot(home)[a]),title)
          fact.reopenedTwice=true
        }
        if (fileMode) {
          for (const [file,original] of beforeHash) assert.equal(hash(file),original)
          assert.equal(read(report),reportContent)
          fact.files={inputsUnchanged:true,createdByTool:true,content:reportContent}
        }
        summary.cases[action].evidence=fact
        console.log('A unchanged after B topic change')
      }
    }
  }
  summary.ok=Object.values(summary.cases).every(r=>r.failures.length===0)
    && Object.keys(summary.cases).length===(replay ? 1 : historyMode ? 9 : fileMode ? 6 : 16)
  process.exitCode=summary.ok?0:1
}finally{
  summary.finished=new Date().toISOString()
  save()
}

