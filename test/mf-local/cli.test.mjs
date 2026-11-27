import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdtemp,mkdir,writeFile,readFile,readdir,realpath,rm,stat,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {agentToken,peerProof} from '../../lib/storage.mjs'
import {PACKAGE,PROTOCOL} from '../../mf/config.mjs'

const cli=fileURLToPath(new URL('../../mf/cli.mjs',import.meta.url))
const root=fileURLToPath(new URL('../../',import.meta.url))
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')

async function mockBridge(t,resultFor){
 const home=await mkdtemp(join(tmpdir(),'mf-cli-')),token=await agentToken(home),calls=[]
 const server=createServer(async(req,res)=>{
  let text=''
  for await(const part of req)text+=part
  const input=JSON.parse(text||'{}')
  const send=value=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value))}
  if(req.url==='/mf/hello'){assert.equal(req.headers.authorization,undefined);return send({product:'myflicker-to-figma',protocol:PROTOCOL,version:PACKAGE.version,ready:true,proof:peerProof(token,input.nonce)})}
  if(req.headers.authorization!==`Bearer ${token}`){res.writeHead(401);res.end('{}');return}
  if(req.url==='/mf/health')return send({product:'myflicker-to-figma',protocol:PROTOCOL,version:PACKAGE.version,ready:true,documents:[]})
  if(req.url==='/mf/open')return send({clientId:'cli-test'})
  if(req.url==='/mf/close')return send({})
  if(req.url==='/mf/call'){
   calls.push(input)
   return send(await resultFor(input.name,input.arguments))
  }
  res.writeHead(404);res.end('{}')
 })
 server.listen(0,'127.0.0.1');await once(server,'listening')
 t.after(async()=>{await new Promise(r=>server.close(r));await rm(home,{recursive:true,force:true})})
 const port=server.address().port
 return {home,calls,async run(args,{workspace=join(home,'workspace'),cwd=root}={}){
  await mkdir(workspace,{recursive:true})
  const child=spawn(process.execPath,[cli,...args],{cwd,env:{...process.env,MF_FIGMA_HOME:home,MF_FIGMA_PORT:String(port),MF_FIGMA_WORKSPACE:workspace},stdio:['ignore','pipe','pipe']})
  let stdout='',stderr=''
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8')
  child.stdout.on('data',part=>{stdout+=part});child.stderr.on('data',part=>{stderr+=part})
  const [code]=await once(child,'close')
  return {code,stdout,stderr,workspace}
 }}
}

async function argumentsFile(home,value){
 const path=join(home,'arguments.json')
 await writeFile(path,JSON.stringify(value))
 return path
}

test('connect --open reuses an existing connection without printing or opening a null setup URL',async t=>{
 const bridge=await mockBridge(t,async name=>{
  assert.equal(name,'figma_connect')
  return {content:[{type:'text',text:'connected'}],structuredContent:{connected:true,setupUrl:null,showSetupWizard:false}}
 })
 const out=await bridge.run(['connect','--open'])
 assert.equal(out.code,0,out.stderr)
 assert.equal(out.stdout.trim(),'Figma 已连接，可以回到 MF 继续操作。')
 assert.ok(!out.stdout.includes('连接向导'))
 assert.ok(!out.stdout.includes('null'))
})

test('get_screenshot reuses hub-saved files without creating a duplicate screenshots directory',async t=>{
 let bridge
 const png=PNG.toString('base64')
 bridge=await mockBridge(t,async(name,args)=>{
  assert.equal(name,'get_screenshot');assert.deepEqual(args,{nodeId:'1:2'})
  const saved=join(await realpath(bridge.home),'workspace','.figma','assets','existing','screenshot.png')
  return {content:[{type:'image',mimeType:'image/png',data:png}],structuredContent:{result:{nodeId:'1:2'},files:[{path:saved,name:'screenshot.png',mimeType:'image/png',bytes:PNG.length}]}}
 })
 const workspace=join(bridge.home,'workspace'),existing=join(workspace,'.figma','assets','existing')
 await mkdir(existing,{recursive:true});await writeFile(join(existing,'screenshot.png'),PNG)
 const args=await argumentsFile(bridge.home,{nodeId:'1:2'})
 const out=await bridge.run(['call-tool','get_screenshot','--args-file',args],{workspace})
 assert.equal(out.code,0,out.stderr)
 const result=JSON.parse(out.stdout)
 assert.equal(result.content[0].path,join(await realpath(workspace),'.figma','assets','existing','screenshot.png'))
 assert.equal(Object.hasOwn(result.content[0],'data'),false)
 assert.deepEqual(await readdir(join(workspace,'.figma','assets')),['existing'])
 await assert.rejects(stat(join(workspace,'.figma','screenshots')),{code:'ENOENT'})
})

test('other inline images save through saveAssets in MF_FIGMA_WORKSPACE',async t=>{
 const bridge=await mockBridge(t,async name=>{
  assert.equal(name,'get_design_context')
  return {content:[{type:'image',mimeType:'image/png',data:PNG.toString('base64')}],structuredContent:{result:{name:'Frame'}}}
 })
 const workspace=join(bridge.home,'chosen-workspace'),cwd=join(bridge.home,'different-cwd')
 await mkdir(cwd)
 const args=await argumentsFile(bridge.home,{nodeId:'1:2'})
 const out=await bridge.run(['call-tool','get_design_context','--args-file',args],{workspace,cwd})
 assert.equal(out.code,0,out.stderr)
 const image=JSON.parse(out.stdout).content[0],canonical=await realpath(workspace)
 assert.ok(image.path.startsWith(join(canonical,'.figma','assets')+ '/'))
 assert.ok(image.path.endsWith('-image-1.png'))
 assert.deepEqual(await readFile(image.path),PNG)
 await assert.rejects(stat(join(cwd,'.figma')),{code:'ENOENT'})
})

test('inline image saving rejects a symlinked workspace output directory',async t=>{
 const bridge=await mockBridge(t,async()=>({content:[{type:'image',mimeType:'image/png',data:PNG.toString('base64')}],structuredContent:{result:{}}}))
 const workspace=join(bridge.home,'workspace'),outside=join(bridge.home,'outside')
 await mkdir(workspace);await mkdir(outside);await symlink(outside,join(workspace,'.figma'),'dir')
 const args=await argumentsFile(bridge.home,{})
 const out=await bridge.run(['call-tool','get_design_context','--args-file',args],{workspace})
 assert.equal(out.code,1)
 assert.match(out.stderr,/Asset output directory cannot be a symlink/)
 assert.deepEqual(await readdir(outside),[])
})
