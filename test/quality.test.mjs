import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFile} from 'node:fs/promises'
import {fixtureRuntime,connect,runJob,request} from './fixtures.mjs'
import {readOnlyProgram} from '../lib/readonly-program.mjs'
import {preflightScript} from '../lib/script-preflight.mjs'
import {requiredQueryFeatureVersion,LOCAL_TOOLS} from '../lib/catalog.mjs'
import {errorDetails} from '../lib/errors.mjs'
import {LocalBridge} from '../lib/bridge.mjs'
const plain=x=>JSON.parse(JSON.stringify(x))
test('quality options require protocol 6; legacy calls keep their gate',()=>{
 assert.equal(requiredQueryFeatureVersion('use_figma',{code:'return 1'}),8)
 for(const name of ['resolve_fonts','rollback'])assert.equal(requiredQueryFeatureVersion(name),8)
 assert.ok(!LOCAL_TOOLS.some(t=>t.name==='compare'))
 for(const option of ['readOnly','trackCreated','verify'])assert.equal(requiredQueryFeatureVersion('use_figma',{[option]:true}),8)
})
test('verify failure preserves successful drawing, undo count and result',async()=>{
 const f=await fixtureRuntime();const out=await f.runtime.run('use_figma',{code:'return figma.createFrame().id',verify:{screenshot:true,nodeId:'missing'}})
 assert.ok(f.nodes.has(out.value));assert.equal(f.undo,1);assert.equal(out.verification.state,'failed');assert.equal(out.verification.writeState,'completed');assert.equal(out.verification.reconcile.tool,'get_screenshot')
 const success=await f.runtime.run('use_figma',{code:'return 42',verify:{screenshot:true,nodeId:out.value,scale:.5}})
 assert.equal(success.value,42);assert.equal(success.images.length,1);assert.equal(success.verification.state,'image-returned');assert.equal(success.verification.visualAcceptance,'not-established')
})
test('readOnly interpreter reads async nodes, maps, loops and templates without undo',async()=>{
 const f=await fixtureRuntime(),node=f.figma.createFrame();f.page.appendChild(node)
 const code=preflightScript('const n=await figma.getNodeByIdAsync("'+node.id+'"); const names = figma.currentPage.children.map(x=>x.name); let count=0; for(const item of names){count=count+1;} return {id:n.id,names,count,label:`items ${count}`};')
 const out=await f.runtime.run('use_figma',{code,readOnly:true,readOnlyProgram:readOnlyProgram(code)})
 assert.equal(out.value.id,node.id);assert.equal(out.value.count,1);assert.equal(out.value.label,'items 1');assert.equal(f.undo,0)
})
test('readOnly optional chains skip receivers, keys, and arguments in evaluation order',async()=>{
 const f=await fixtureRuntime()
 const run=code=>f.runtime.run('use_figma',{code,readOnly:true,readOnlyProgram:readOnlyProgram(code)})
 const {value}=await run(`
   const a=null, b={call:null}, obj={nested:{value:9}}, fn=x=>x
   let order=''
   const receiver=()=>{order=order+'r';return {fn}}
   const key=()=>{order=order+'k';return 'fn'}
   const arg=()=>{order=order+'a';return 4}
   const results=[a?.foo(a.bar),a?.[a.bar].foo, a?.foo.bar, b.call?.(a.bar), (a?.foo)?.(a.bar),
     obj?.nested.value, receiver()?.[key()]?.(arg()), fn?.(5), [3,4]?.map?.(x=>x+1)]
   return {results,order}
 `)
 assert.deepEqual(plain(value),{results:[null,null,null,null,null,9,4,5,[4,5]],order:'rka'})
 for(const code of ['const a=null; return (a?.foo).bar','const a={}; return a?.foo.bar','const a=null; return (a?.foo)()']){
  await assert.rejects(run(code),/Cannot read|not callable/)
 }
})
test('readOnly array callbacks support sort, flatMap, and findIndex with async native reads',async()=>{
 const f=await fixtureRuntime(),first=f.figma.createFrame(),second=f.figma.createText()
 first.name='B';second.name='A'
 const code=`
   const ids=['${first.id}','${second.id}']
   const rows=ids.map(async id=>{const node=figma.getNodeByIdAsync(id);return {id,name:node.name}})
   rows.sort((a,b)=>a.name.localeCompare(b.name))
   return {flat:rows.flatMap(x=>[x.name,x.id]),first:rows.findIndex(x=>x.name==='A'),missing:rows.findIndex(x=>x.name==='Z')}
 `
 const {value}=await f.runtime.run('use_figma',{code,readOnly:true,readOnlyProgram:readOnlyProgram(code)})
 assert.deepEqual(plain(value),{flat:['A',second.id,'B',first.id],first:0,missing:-1})
})
test('readOnly rejects oversized and cumulatively growing allocations',async()=>{
 const f=await fixtureRuntime()
 for(const code of [
  'let s="a"; for(let i=0;i<30;i++)s=s+s; return s',
  'return "x".repeat(1000000000)',
  'return "x".padEnd(1000000000)',
  'return "x".repeat(12000).split("")',
  'let a=[0]; for(let i=0;i<25;i++)a=a.concat(a); return a',
  'let a=[0]; for(let i=0;i<30;i++)a=[a,a]; return JSON.stringify(a)',
  'let a=[0]; for(let i=0;i<30;i++)a=[a,a]; return String(a)',
  'const s="x".repeat(250000); for(let i=0;i<100;i++)s.slice(1); return 1',
 ]){
  await assert.rejects(f.runtime.run('use_figma',{code,readOnly:true,readOnlyProgram:readOnlyProgram(code)}),error=>/allocation limit/.test(error.message)&&error.executionState==='read-only',code)
 }
})
test('companion UI uses bootstrap dimensions and preserves the upstream defaults',async()=>{
 const entry=await readFile(new URL('../companion/main.js',import.meta.url),'utf8')
 for(const [bootstrap,expected] of [
  [undefined,{width:300,height:210,minHeight:158,maxHeight:520}],
  [{ui:{width:320,height:128,minHeight:64,maxHeight:480}},{width:320,height:128,minHeight:64,maxHeight:480}],
 ]){
  const sizes=[],figma={showUI:(_html,{width,height})=>sizes.push([width,height]),ui:{resize:(width,height)=>sizes.push([width,height])}}
  vm.runInNewContext(entry,{figma,__html__:'',DshFigmaRuntime:class{},DSH_FIGMA_BOOTSTRAP:bootstrap})
  await figma.ui.onmessage({type:'resize',height:0})
  await figma.ui.onmessage({type:'resize',height:1000})
  assert.deepEqual(sizes,[[expected.width,expected.height],[expected.width,expected.minHeight],[expected.width,expected.maxHeight]])
 }
})
test('readOnly native write attempts, globals and constructor escapes cannot mutate',async()=>{
 const f=await fixtureRuntime();const count=f.nodes.size
 for(const code of ['figma.createFrame()','globalThis.figma.createFrame()','return [].filter.constructor("return figma")()','return Math.max["con"+"structor"]("return figma")()','return Object.values(figma).find(x=>typeof x==="function")()']){
  await assert.rejects(f.runtime.run('use_figma',{code,readOnly:true,readOnlyProgram:readOnlyProgram(code)}),error=>error.safeToRetryWithoutCanvasRead===true&&error.executionState==='read-only')
  assert.equal(f.nodes.size,count)
 }
 assert.throws(()=>readOnlyProgram('figma.currentPage.name="bad"'),/READ_ONLY_SCRIPT_SUBSET/)
})
test('readOnly JS type error remains safe; existing uncertain write remains protected',async t=>{
 const f=await fixtureRuntime(),b=new LocalBridge({port:0,token:'test'});await b.start();t.after(()=>b.close());const id=await connect(b,'Q',6)
 const failed=b.call(id,'use_figma',{code:'throw Error("write failed")'},{mutation:true,owner:'owner'});const failure=assert.rejects(failed);await runJob(b,id,f.runtime);await failure;assert.equal(b.list()[0].needsInspection,true)
 const code='const n = null; return n.children.find(x=>true)';const read=b.call(id,'use_figma',{code,readOnly:true,readOnlyProgram:readOnlyProgram(code)},{owner:'owner',mutation:false});const check=assert.rejects(read,e=>e.safeToRetryWithoutCanvasRead&&e.executionState==='read-only');await runJob(b,id,f.runtime);await check;assert.equal(b.list()[0].needsInspection,true)
 const blocked=assert.rejects(b.call(id,'use_figma',{code:'return 1'},{mutation:true,owner:'owner'}),e=>e.executionState==='not-started'&&!!e.reconcileOperationId);const polling=request(b,'/poll',{connectionId:id});await blocked;await b.close();await polling
})
test('font resolution caches availability, honors exact styles and explicit fallback policy',async()=>{
 const f=await fixtureRuntime();let calls=0;f.figma.listAvailableFontsAsync=async()=>{calls++;return [{fontName:{family:'Inter',style:'Regular'}},{fontName:{family:'Cascadia Mono',style:'Regular'}},{fontName:{family:'Inter',style:'Medium'}}]}
 let out=await f.runtime.run('resolve_fonts',{specs:[{family:'SF Mono',style:'Regular'},{family:'Inter',style:'Medium'}]})
 assert.equal(out.value.resolved[0].got.family,'Cascadia Mono');assert.equal(out.value.resolved[1].fallback,false)
 out=await f.runtime.run('resolve_fonts',{specs:[{family:'Absent'}],allowFallback:false});assert.equal(out.value.missing.length,1);assert.equal(calls,1)
 await f.runtime.run('resolve_fonts',{specs:[{semantic:'sans'}],forceRefresh:true});assert.equal(calls,2)
})
test('icons produce native nodes; invalid names/colors fail before creation',async()=>{
 const f=await fixtureRuntime();const out=await f.runtime.run('use_figma',{code:'return figma.icon("search",{size:20,color:"#606060"}).name'});assert.equal(out.value,'Icon / search');const count=f.nodes.size
 await assert.rejects(f.runtime.run('use_figma',{code:'figma.icon("search",{color:"red\\\" bad"})'}));assert.equal(f.nodes.size,count)
})

test('native FILL repair stays error-only and names prior blocking operation',()=>{
 const value=errorDetails({message:'FILL can only be set on children of auto-layout frames',reconcileOperationId:'prior',recovery:{needsInspection:true}},{safe:true})
 assert.match(value.messageHuman,/appendChild/);assert.equal(value.blockingOperation.operationId,'prior');assert.equal(value.retryable,false)
})
async function cleanupFixture(){
 const f=await fixtureRuntime(),listeners=new Map();f.page.on=(name,fn)=>listeners.set(name,fn);f.page.off=(name)=>listeners.delete(name);f.figma.on=()=>{};f.figma.off=()=>{}
 const factory=f.figma.createFrame
 f.figma.createFrame=()=>{const node=factory();node.exportAsync=async()=>({document:{id:node.id,name:node.name,width:node.width,children:node.children.map(n=>({id:n.id,name:n.name}))}});node.remove=()=>{for(const n of [node,...node.findAll(()=>true)]){n.removed=true;f.nodes.delete(n.id)}node.parent.children=node.parent.children.filter(n=>n!==node)};return node}
 return {...f,edit:()=>listeners.get('nodechange')?.()}
}
async function failedCreation(f,id,extra=''){
 try{await f.runtime.run('use_figma',{code:'const n=figma.createFrame();figma.currentPage.appendChild(n);n.name="partial";'+extra+'throw Error("stop")',trackCreated:true},{operationId:id});assert.fail('must fail')}catch(e){assert.equal(e.cleanup.available,true);return e.cleanup.createdNodeIds}
}
test('cleanup removes recorded unchanged disposable subtree only and retains other nodes',async()=>{
 const f=await cleanupFixture(),existing=f.figma.createFrame();f.page.appendChild(existing)
 const ids=await failedCreation(f,'failed-1');const out=await f.runtime.run('rollback',{operationId:'failed-1'})
 assert.deepEqual(plain(out.value.removed),plain(ids));assert.ok(f.nodes.has(existing.id));assert.equal(out.value.existingEditsRestored,false);assert.equal(out.value.requiresInspection,true)
})
test('cleanup skips modified nodes, foreign descendants and page change notifications',async()=>{
 for(const reason of ['modified','foreign','event']){
  const f=await cleanupFixture();const [id]=await failedCreation(f,reason),node=f.nodes.get(id)
  if(reason==='modified')node.name='human-edited'
  if(reason==='foreign')node.appendChild(f.figma.createRectangle())
  if(reason==='event')f.edit()
  const out=await f.runtime.run('rollback',{operationId:reason});assert.equal(out.value.removed.length,0);assert.ok(f.nodes.has(id));assert.equal(out.value.skipped.length,1)
 }
})
test('later normal scripts invalidate cleanup receipts; successful creation keeps no watcher',async()=>{
 const f=await cleanupFixture();await failedCreation(f,'failed');await f.runtime.run('use_figma',{code:'return 1'});await assert.rejects(f.runtime.run('rollback',{operationId:'failed'}),/unavailable|invalidated/)
 await f.runtime.run('use_figma',{code:'return figma.createFrame().id',trackCreated:true},{operationId:'success'});assert.equal(f.runtime.cleanupRecords?.has('success'),false)
})
test('verify can capture a newly returned ID; inline images are recognized as returned evidence',async()=>{
 const f=await fixtureRuntime();let out=await f.runtime.run('use_figma',{code:'return {frameId:figma.createFrame().id}',verify:{screenshot:true,resultPath:'frameId'}});assert.equal(out.verification.nodeId,out.value.frameId);assert.equal(out.images.length,1)
 out=await f.runtime.run('use_figma',{code:'const n=figma.createFrame(); await n.screenshot(); return n.id'});assert.equal(out.verification.state,'image-returned')
})
test('editing existing nodes makes automatic ownership evidence unavailable',async()=>{
 const f=await cleanupFixture(),existing=f.figma.createFrame();f.page.appendChild(existing)
 await assert.rejects(f.runtime.run('use_figma',{code:'const n=figma.createFrame();figma.currentPage.appendChild(n);const old=await figma.getNodeByIdAsync("'+existing.id+'");old.reactions=[];throw Error("stop")',trackCreated:true},{operationId:'dependent'}),e=>e.cleanup?.available===false&&/existing/.test(e.cleanup.reason))
 assert.equal(f.runtime.cleanupRecords?.has('dependent')??false,false)
})
test('cleanup bypass is scoped to the failed operation owner and document',async t=>{
 const f=await cleanupFixture(),b=new LocalBridge({port:0,token:'test'});await b.start();t.after(()=>b.close());const id=await connect(b,'Cleanup',6)
 const failed=b.call(id,'use_figma',{code:'const n=figma.createFrame();figma.currentPage.appendChild(n);throw Error("stop")',trackCreated:true},{mutation:true,owner:'owner',operationId:'failed'})
 const rejected=assert.rejects(failed,e=>e.cleanup?.available===true);await runJob(b,id,f.runtime);await rejected
 await assert.rejects(b.call(id,'rollback',{operationId:'failed'},{mutation:true,owner:'other',recoveryOf:'failed'}),/Invalid cleanup/)
 const cleanup=b.call(id,'rollback',{operationId:'failed'},{mutation:true,owner:'owner',recoveryOf:'failed'});await runJob(b,id,f.runtime);assert.equal((await cleanup).value.removed.length,1);assert.equal(b.list()[0].needsInspection,true)
})
