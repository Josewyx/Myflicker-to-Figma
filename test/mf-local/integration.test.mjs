import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,stat,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {request as httpRequest} from 'node:http'
import {MfHub} from '../../mf/hub.mjs'
import {agentToken,bridgeToken,peerProof} from '../../lib/storage.mjs'
import {hubRequest} from '../../mf/client.mjs'
import {connect,request,runJob,fixtureRuntime,PNG} from '../fixtures.mjs'

async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'mf-figma-test-')),workspace=join(home,'workspace')
  await mkdir(workspace)
  const hub=await new MfHub({home,port:0,token:await bridgeToken(home),timeoutMs:2000}).initialize()
  t.after(async()=>{await hub.close();await rm(home,{recursive:true,force:true})})
  const token=await agentToken(home)
  const agent=(path,data,options={})=>request(hub,path,data,{...options,headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...options.headers}})
  const open=async()=>{const r=await agent('/mf/open',{workspace});assert.equal(r.status,200);return (await r.json()).clientId}
  const call=async(id,name,args={},signal)=>{const r=await agent('/mf/call',{clientId:id,name,arguments:args},{signal});assert.equal(r.status,200);return r.json()}
  return {home,workspace,hub,open,call,agent,token}
}
async function taskFor(call,client,id){
  const r=await call(client,'create_session',{fileKey:`local:${id}`,description:'Integration test'})
  assert.ok(!r.isError,r.content?.[0]?.text)
  return {fileKey:`local:${id}`,sessionId:r.structuredContent.sessionId,description:'Integration test'}
}

test('paired companion is private, MF branded, and local endpoints reject unauthenticated/browser calls',async t=>{
  const {hub,home,open,call,agent,token}=await setup(t),client=await open()
  const setupResult=await call(client,'figma_setup')
  const manifest=JSON.parse(await readFile(setupResult.structuredContent.manifest,'utf8'))
  assert.equal(manifest.name,'Myflicker-to-Figma')
  assert.deepEqual(manifest.networkAccess.devAllowedDomains,[`http://localhost:${hub.port}`])
  assert.equal((await stat(setupResult.structuredContent.manifest)).mode&0o777,0o600)
  const raw=await readFile(join(setupResult.structuredContent.folder,'code.js'),'utf8')
  assert.ok(raw.includes(hub.token));assert.ok(!JSON.stringify(setupResult).includes(hub.token))
  assert.ok(!raw.includes(token));assert.equal((await stat(join(home,'figma','agent-token'))).mode&0o777,0o600)
  assert.equal((await stat(join(home,'figma','plugin-id'))).mode&0o777,0o600)
  const pairedUI=await readFile(join(setupResult.structuredContent.folder,'ui.html'),'utf8')
  assert.ok(pairedUI.includes('id="compact"'));assert.ok(!pairedUI.includes('data:image'))
  assert.equal((await request(hub,'/mf/health',{}, {headers:{authorization:'Bearer wrong'}})).status,401)
  assert.equal((await request(hub,'/mf/health',{})).status,401)
  assert.equal((await agent('/connect',{})).status,401)
  assert.equal((await agent('/mf/health',{}, {headers:{origin:'https://www.figma.com'}})).status,403)
  const nonce='b'.repeat(64)
  for(const [path,secret] of [['/mf/hello',token],['/hello',hub.token]]){
    const r=await request(hub,path,{nonce},{headers:{'content-type':'application/json'}})
    assert.equal(r.status,200);assert.equal((await r.json()).proof,peerProof(secret,nonce))
  }
  const rejected=await agent('/mf/open',{workspace:'/'})
  assert.equal(rejected.status,400);assert.equal((await rejected.json()).code,'WORKSPACE_ROOT_REJECTED')
  // Node fetch rewrites Host, so use raw HTTP to actually exercise host validation.
  const hostile=await new Promise((resolve,reject)=>{
    const req=httpRequest({hostname:'127.0.0.1',port:hub.port,path:'/mf/health',method:'POST',headers:{authorization:`Bearer ${token}`,host:'evil.test'}},res=>{res.resume();resolve(res.statusCode)})
    req.on('error',reject);req.end('{}')
  })
  assert.equal(hostile,403)
})

test('real bridge/runtime roundtrip creates native nodes and returns MCP image blocks and files',async t=>{
  const {hub,workspace,open,call}=await setup(t),client=await open(),id=await connect(hub,'Test',8)
  const f=await fixtureRuntime(),task=await taskFor(call,client,id)
  const pending=call(client,'use_figma',{...task,code:'const f=figma.createFrame(); f.name="MF test"; figma.currentPage.appendChild(f); return {id:f.id,name:f.name};'})
  await runJob(hub,id,f.runtime)
  const created=await pending
  assert.ok(!created.isError,created.content[0].text)
  assert.equal(typeof created.structuredContent.performance.queueMs,'number')
  assert.equal(typeof created.structuredContent.performance.bridgeMs,'number')
  assert.equal(typeof created.structuredContent.performance.runtimeMs,'number')
  assert.ok(!JSON.stringify(created.structuredContent.performance).includes(workspace))
  const nodeId=created.structuredContent.result.id
  assert.equal(f.nodes.get(nodeId).name,'MF test')
  const shot=call(client,'get_screenshot',{nodeId});await runJob(hub,id,f.runtime)
  const screenshot=await shot
  assert.ok(screenshot.content.some(b=>b.type==='image'&&b.mimeType==='image/png'))
  assert.deepEqual(await readFile(screenshot.structuredContent.files[0].path),PNG)
  assert.ok(screenshot.content.some(b=>b.type==='text'&&b.text.includes(screenshot.structuredContent.files[0].path)))
  const exported=call(client,'download_assets',{nodeId,format:'PNG'});await runJob(hub,id,f.runtime)
  const files=(await exported).structuredContent.result.files
  assert.ok(files[0].path.startsWith(join(await realpath(workspace),'.figma','assets')))
  assert.deepEqual(await readFile(files[0].path),PNG)
})

test('sessions do not share targets or task UUIDs; reconnect never changes a binding implicitly',async t=>{
  const {hub,open,call}=await setup(t),a=await open(),b=await open()
  const one=await connect(hub,'One',8),two=await connect(hub,'Two',8)
  assert.equal((await call(a,'get_selection')).isError,true)
  await call(a,'figma_select_document',{connectionId:one});await call(b,'figma_select_document',{connectionId:two})
  const task=await taskFor(call,a,one)
  const wrong=await call(b,'use_figma',{...task,code:'return 1'})
  assert.equal(wrong.isError,true);assert.equal(wrong.structuredContent.safeToRetryWithoutCanvasRead,true)
  const stolen=await call(b,'use_figma',{...task,fileKey:`local:${two}`,code:'return 1'})
  assert.equal(stolen.isError,true)
  await request(hub,'/disconnect',{connectionId:one})
  await connect(hub,'One',8)
  const disconnected=await call(a,'get_selection')
  assert.equal(disconnected.isError,true)
  assert.match(disconnected.structuredContent.error,/disconnected/)
  assert.equal((await call(b,'figma_status')).structuredContent.documentBinding.lastSelected.connectionId,two)
})

test('syntax and workspace errors fail before dispatch, with retry information intact',async t=>{
  const {hub,home,open,call}=await setup(t),client=await open(),id=await connect(hub,'Test',8),task=await taskFor(call,client,id)
  const syntax=await call(client,'use_figma',{...task,code:'const broken = ;'})
  assert.equal(syntax.isError,true);assert.equal(syntax.structuredContent.safeToRetryWithoutCanvasRead,true)
  assert.equal(syntax.structuredContent.diagnostic.stage,'preflight')
  await writeFile(join(home,'outside.png'),PNG)
  const escaped=await call(client,'upload_assets',{files:['../outside.png']})
  assert.equal(escaped.isError,true);assert.equal(escaped.structuredContent.safeToRetryWithoutCanvasRead,true)
  assert.equal(hub.documents.get(id).queue.length,0)
  const invalid=await call(client,'use_figma',{code:'return 1'})
  assert.equal(invalid.isError,true)
})

test('animation export uses native exportAsync and saves encoded output without editor automation',async t=>{
  const {hub,open,call}=await setup(t),client=await open(),id=await connect(hub,'Native export test',8)
  const f=await fixtureRuntime(),frame=f.figma.createFrame();f.page.appendChild(frame)
  const task=await taskFor(call,client,id)
  const bytes=Buffer.from([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0])
  let settings
  frame.exportAsync=async input=>{settings=input;return new Uint8Array(bytes)}
  const pending=call(client,'export_animation',{fileKey:task.fileKey,sessionId:task.sessionId,nodeId:frame.id,format:'MP4',width:640,fps:12})
  const job=await runJob(hub,id,f.runtime)
  assert.equal(job.method,'use_figma')
  const result=await pending
  assert.ok(!result.isError,result.content[0].text)
  assert.deepEqual(JSON.parse(JSON.stringify(settings)),{format:'MP4',fps:12,constraint:{type:'WIDTH',value:640},quality:'LOW'})
  assert.equal(result.structuredContent.result.nativeRenderer,true)
  assert.equal(result.structuredContent.result.files[0].mimeType,'video/mp4')
  assert.deepEqual(await readFile(result.structuredContent.result.files[0].path),bytes)
  const invalid=await call(client,'export_animation',{fileKey:task.fileKey,nodeId:frame.id,format:'MP4',fps:8})
  assert.equal(invalid.isError,true);assert.equal(invalid.structuredContent.safeToRetryWithoutCanvasRead,true)
})

test('animation export propagates native availability errors and rejects still images as video',async t=>{
  const {hub,open,call}=await setup(t),client=await open(),id=await connect(hub,'Native export test',8)
  const f=await fixtureRuntime(),frame=f.figma.createFrame();f.page.appendChild(frame)
  const task=await taskFor(call,client,id),args={fileKey:task.fileKey,nodeId:frame.id,format:'MP4'}
  frame.exportAsync=async()=>{throw Error('Native MP4 export is unavailable for this account')}
  const denied=call(client,'export_animation',args);await runJob(hub,id,f.runtime)
  assert.equal((await denied).isError,true)
  assert.equal(hub.documents.get(id).uncertain,false)
  frame.exportAsync=async()=>new Uint8Array(PNG)
  const still=call(client,'export_animation',args);await runJob(hub,id,f.runtime)
  const out=await still
  assert.equal(out.isError,true);assert.match(out.structuredContent.error,/valid MP4 container/)
})

test('interrupted writes create a shared write barrier until an actual full metadata read',async t=>{
  const {hub,open,call}=await setup(t),client=await open(),id=await connect(hub,'Test',8),task=await taskFor(call,client,id)
  const controller=new AbortController()
  const pending=call(client,'use_figma',{...task,code:'return 1'},controller.signal).catch(e=>e)
  const polled=await request(hub,'/poll',{connectionId:id}),job=await polled.json()
  controller.abort();await pending
  for(let i=0;i<30&&!hub.documents.get(id).uncertain;i++)await new Promise(r=>setTimeout(r,10))
  assert.equal(hub.documents.get(id).uncertain,true)
  await request(hub,'/result',{connectionId:id,id:job.id,ok:true,result:{value:1,images:[]}})
  const f=await fixtureRuntime()
  const blocked=call(client,'use_figma',{...task,code:'return 2'})
  const poll=request(hub,'/poll',{connectionId:id})
  const blockedResult=await blocked
  assert.equal(blockedResult.isError,true);assert.match(blockedResult.structuredContent.error,/uncertain/)
  const inspect=call(client,'get_metadata',{})
  const next=await (await poll).json()
  assert.equal(next.method,'get_metadata')
  await request(hub,'/result',{connectionId:id,id:next.id,ok:true,result:await f.runtime.run(next.method,next.args)})
  assert.ok(!(await inspect).isError);assert.equal(hub.documents.get(id).uncertain,false)
})


test('metadata-only screenshot responses fail explicitly instead of claiming visual verification',async t=>{
 const {hub,open,call}=await setup(t),client=await open(),id=await connect(hub,'Missing image',8)
 const pending=call(client,'get_screenshot',{nodeId:'1:2'})
 const job=await (await request(hub,'/poll',{connectionId:id})).json()
 await request(hub,'/result',{connectionId:id,id:job.id,ok:true,result:{value:{id:'1:2',name:'Frame'},images:[]}})
 const result=await pending
 assert.equal(result.isError,true)
 assert.equal(result.structuredContent.code,'SCREENSHOT_MISSING')
 assert.equal(result.structuredContent.safeToRetryWithoutCanvasRead,true)
 assert.equal(result.content.some(block=>block.type==='image'),false)
})


test('old companion writes fail before dispatch and invented tools/arguments give local contract guidance',async t=>{
 const {hub,open,call}=await setup(t),client=await open(),id=await connect(hub,'Old companion',4)
 const result=await call(client,'use_figma',{fileKey:`local:${id}`,sessionId:'not-used',description:'Test',code:'return figma.createFrame().id'})
 assert.equal(result.isError,true);assert.equal(result.structuredContent.code,'COMPANION_UPDATE_REQUIRED');assert.equal(hub.documents.get(id).queue.length,0)
 const unknown=await call(client,'create_figma_frame',{})
 assert.equal(unknown.structuredContent.code,'UNKNOWN_TOOL');assert.match(unknown.structuredContent.error,/use_figma/)
 const invalid=await call(client,'figma_connect',{force:true,allowAssistantBinding:true})
 assert.equal(invalid.structuredContent.code,'INVALID_ARGUMENTS');assert.match(invalid.structuredContent.error,/waitSeconds/)
})

test('read-only postprocessing errors stay retry-safe, oversized requests return 413, and run_steps propagates errors and pending lock',async t=>{
 const {hub,open,call,token}=await setup(t),client=await open(),id=await connect(hub,'Postprocess',8),f=await fixtureRuntime()
 const frame=f.figma.createFrame();f.page.appendChild(frame)
 const diff=call(client,'design_diff',{nodeId:frame.id,action:'update',expectedRevision:'wrong'})
 await runJob(hub,id,f.runtime)
 const diffOut=await diff
 assert.equal(diffOut.isError,true);assert.equal(diffOut.structuredContent.safeToRetryWithoutCanvasRead,true)
 assert.equal(diffOut.structuredContent.hostState,'failed');assert.equal(diffOut.structuredContent.canvasState,'read-only')
 assert.equal(hub.documents.get(id).uncertain,false)
 const tooLarge=await new Promise((resolve,reject)=>{
  const req=httpRequest({hostname:'127.0.0.1',port:hub.port,path:'/mf/call',method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','content-length':String(25*1024*1024)}},res=>{let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}))})
  req.on('error',reject);req.end('{}')
 })
 assert.equal(tooLarge.status,413);assert.equal(tooLarge.body.code,'REQUEST_TOO_LARGE')
 const steps=call(client,'run_steps',{action:'start',taskKey:'fail-sel',steps:[{tool:'use_figma',args:{code:'return 1'}}]})
 const poll=await (await request(hub,'/poll',{connectionId:id})).json()
 assert.equal(poll.method,'get_selection')
 assert.equal(hub.clients.get(client).pending,2)
 const switched=await call(client,'figma_select_document',{connectionId:id})
 assert.equal(switched.isError,true);assert.match(switched.structuredContent.error,/in-flight operations/)
 await request(hub,'/result',{connectionId:id,id:poll.id,ok:false,error:'Selection unavailable'})
 const stepOut=await steps
 assert.equal(stepOut.isError,true);assert.equal(hub.clients.get(client).pending,0)
})

test('idempotency and step tasks survive real hub restart on durable fileKey, skip readOnly, and refuse caching unknown timeouts',async t=>{
 const home=await mkdtemp(join(tmpdir(),'mf-restart-')),workspace=join(home,'workspace');await mkdir(workspace)
 t.after(()=>rm(home,{recursive:true,force:true}))
 const connectKey=async(hub,fileKey)=>{
  const r=await request(hub,'/connect',{name:'Durable file',editorType:'figma',fileKey,fileKeyVerified:true,featureVersion:8})
  return (await r.json()).connectionId
 }
 const hub1=await new MfHub({home,port:0,token:await bridgeToken(home),timeoutMs:80}).initialize()
 const tok1=await agentToken(home),c1=(await (await request(hub1,'/mf/open',{workspace},{headers:{authorization:`Bearer ${tok1}`}})).json()).clientId
 const call1=(name,args={})=>request(hub1,'/mf/call',{clientId:c1,name,arguments:args},{headers:{authorization:`Bearer ${tok1}`}}).then(r=>r.json())
 const doc1=await connectKey(hub1,'DurableFile123'),f=await fixtureRuntime()
 const ro=call1('use_figma',{fileKey:'DurableFile123',description:'ro',readOnly:true,idempotencyKey:'ro-key',code:'return 7'})
 await runJob(hub1,doc1,f.runtime)
 assert.equal((await ro).structuredContent.result,7)
 assert.equal(hub1.idempotency.active.size,0)
 const {readdir}=await import('node:fs/promises')
 assert.deepEqual(await readdir(join(home,'figma','requests')).catch(()=>[]),[])
 const idem=call1('use_figma',{fileKey:'DurableFile123',description:'create',idempotencyKey:'k1',code:'const n=figma.createFrame();figma.currentPage.appendChild(n);return {id:n.id}'})
 await runJob(hub1,doc1,f.runtime);const idem1=await idem;assert.ok(!idem1.isError)
 const timeoutCall=call1('use_figma',{fileKey:'DurableFile123',description:'hang',idempotencyKey:'hang-key',code:'return 1'})
 await request(hub1,'/poll',{connectionId:doc1})
 const timed=await timeoutCall;assert.equal(timed.isError,true);assert.equal(timed.structuredContent.executionState,'unknown')
 await hub1.close()
 const hub2=await new MfHub({home,port:0,token:await bridgeToken(home),timeoutMs:2000}).initialize()
 t.after(()=>hub2.close())
 const c2=(await (await request(hub2,'/mf/open',{workspace},{headers:{authorization:`Bearer ${tok1}`}})).json()).clientId
 const call2=(name,args={})=>request(hub2,'/mf/call',{clientId:c2,name,arguments:args},{headers:{authorization:`Bearer ${tok1}`}}).then(r=>r.json())
 const doc2=await connectKey(hub2,'DurableFile123')
 const replay=await call2('use_figma',{fileKey:'DurableFile123',description:'create',idempotencyKey:'k1',code:'const n=figma.createFrame();figma.currentPage.appendChild(n);return {id:n.id}'})
 assert.deepEqual(replay.structuredContent.result,idem1.structuredContent.result)
 assert.equal(hub2.documents.get(doc2).queue.length,0)
 const hangRetry=await call2('use_figma',{fileKey:'DurableFile123',description:'hang',idempotencyKey:'hang-key',code:'return 1'})
 assert.equal(hangRetry.isError,true);assert.match(hangRetry.structuredContent.error,/no retained final result/)
 assert.ok(hangRetry.structuredContent.operationId)
 const stepList=[{tool:'use_figma',args:{code:'return {id:"step1"}'}},{tool:'use_figma',args:{code:'return {id:"step2"}'}}]
 const hub3=await new MfHub({home,port:0,token:await bridgeToken(home),timeoutMs:2000}).initialize()
 t.after(()=>hub3.close())
 const doc3=await connectKey(hub3,'StepFile999'),c3=(await (await request(hub3,'/mf/open',{workspace},{headers:{authorization:`Bearer ${tok1}`}})).json()).clientId
 const call3=(name,args={})=>request(hub3,'/mf/call',{clientId:c3,name,arguments:args},{headers:{authorization:`Bearer ${tok1}`}}).then(r=>r.json())
 const startP=call3('run_steps',{action:'start',taskKey:'durable-steps',steps:stepList,maxSteps:1})
 await runJob(hub3,doc3,f.runtime);await runJob(hub3,doc3,f.runtime)
 const started=await startP;assert.equal(started.structuredContent.progress.completed,1)
 await hub3.close()
 const hub4=await new MfHub({home,port:0,token:await bridgeToken(home),timeoutMs:2000}).initialize()
 t.after(()=>hub4.close())
 const doc4=await connectKey(hub4,'StepFile999'),c4=(await (await request(hub4,'/mf/open',{workspace},{headers:{authorization:`Bearer ${tok1}`}})).json()).clientId
 const call4=(name,args={})=>request(hub4,'/mf/call',{clientId:c4,name,arguments:args},{headers:{authorization:`Bearer ${tok1}`}}).then(r=>r.json())
 const resP=call4('run_steps',{action:'resume',taskId:started.structuredContent.taskId,resumeToken:started.structuredContent.resumeToken,maxSteps:1})
 await runJob(hub4,doc4,f.runtime);await runJob(hub4,doc4,f.runtime)
 const resumed=await resP;assert.equal(resumed.structuredContent.state,'completed');assert.equal(resumed.structuredContent.progress.completed,2)
})

test('hubRequest enforces dual tokens and hostOnly tools track client.pending',async t=>{
 const {hub,home,workspace,open,call}=await setup(t),client=await open()
 await assert.rejects(hubRequest({...hub.config,port:hub.port},await bridgeToken(home),'shutdown'),{code:'INCOMPATIBLE_BRIDGE'})
 assert.equal((await call(client,'figma_status')).isError,undefined)
 const entry=hub.clients.get(client)
 let pendingCount=entry.pending,peakPending=0
 Object.defineProperty(entry,'pending',{configurable:true,enumerable:true,get(){return pendingCount},set(v){pendingCount=v;if(v>peakPending)peakPending=v}})
 await writeFile(join(workspace,'Button.tsx'),'export function Button(){return null}')
 const indexed=await call(client,'project_index',{})
 assert.equal(indexed.isError,undefined)
 assert.equal(peakPending,1)
 assert.equal(entry.pending,0)
 peakPending=0
 const badRecipe=await call(client,'local_recipes',{action:'save',name:'bad',code:'const x = ;'})
 assert.equal(badRecipe.isError,true)
 assert.equal(peakPending,1)
 assert.equal(entry.pending,0)
})

test('verified cloud fileKey auto-rebinds only on clean single-match reconnect',async t=>{
 const {hub,open,call}=await setup(t),client=await open(),f=await fixtureRuntime()
 const connectCloud=async name=>{
  const r=await request(hub,'/connect',{name,editorType:'figma',fileKey:'CloudFileKey123',fileKeyVerified:true,featureVersion:8})
  assert.equal(r.status,200)
  return (await r.json()).connectionId
 }
 const id1=await connectCloud('Cloud Design')
 await call(client,'figma_select_document',{connectionId:id1})
 const sel=call(client,'get_selection',{});await runJob(hub,id1,f.runtime);assert.ok(!(await sel).isError)
 await request(hub,'/disconnect',{connectionId:id1})
 const id2=await connectCloud('Cloud Design')
 const st=await call(client,'figma_status',{compact:true})
 assert.equal(st.structuredContent.documentBinding.state,'connected')
 assert.equal(st.structuredContent.documentBinding.lastSelected.connectionId,id2)
 assert.equal(st.structuredContent.documentBinding.requiresSelection,false)
 const direct=call(client,'use_figma',{fileKey:'CloudFileKey123',description:'rebound write',code:'return figma.currentPage.id'})
 await runJob(hub,id2,f.runtime)
 assert.equal((await direct).structuredContent.result,f.page.id)

 // Barrier-protected reconnect must require explicit inspection/selection.
 const controller=new AbortController()
 const aborted=call(client,'use_figma',{fileKey:'CloudFileKey123',description:'aborted',code:'return 1'},controller.signal).catch(e=>e)
 const polled=await (await request(hub,'/poll',{connectionId:id2})).json()
 controller.abort();await aborted
 for(let i=0;i<30&&!hub.documents.get(id2).uncertain;i++)await new Promise(r=>setTimeout(r,10))
 assert.equal(hub.documents.get(id2).uncertain,true)
 await request(hub,'/result',{connectionId:id2,id:polled.id,ok:true,result:{value:1,images:[]}})
 await request(hub,'/disconnect',{connectionId:id2})
 const id3=await connectCloud('Cloud Design')
 assert.equal(hub.documents.get(id3).uncertain,true)
 const blockedStatus=await call(client,'figma_status',{compact:true})
 assert.equal(blockedStatus.structuredContent.documentBinding.state,'disconnected')
 assert.equal(blockedStatus.structuredContent.documentBinding.requiresSelection,true)
 const blockedWrite=await call(client,'use_figma',{fileKey:'CloudFileKey123',description:'blocked',code:'return 1'})
 assert.equal(blockedWrite.isError,true);assert.match(blockedWrite.structuredContent.error,/disconnected/)
 await call(client,'figma_select_document',{connectionId:id3})
 const meta=call(client,'get_metadata',{});await runJob(hub,id3,f.runtime);assert.ok(!(await meta).isError)
 assert.equal(hub.documents.get(id3).uncertain,false)

 // Ambiguous duplicate fileKey windows must never auto-rebind.
 await connectCloud('Cloud Design Window 2')
 await request(hub,'/disconnect',{connectionId:id3})
 await connectCloud('Cloud Design')
 const ambiguous=await call(client,'figma_status',{compact:true})
 assert.equal(ambiguous.structuredContent.documentBinding.state,'disconnected')
 assert.equal(ambiguous.structuredContent.documentBinding.requiresSelection,true)
})
