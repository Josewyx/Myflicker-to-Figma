import {spawn} from 'node:child_process'
import {open} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash,randomBytes} from 'node:crypto'
import {agentToken,credentialsEqual,peerProof,privateDirectory,privateJson} from '../lib/storage.mjs'
import {configuration,PROTOCOL,PACKAGE} from './config.mjs'

async function request(config,path,data,signal,token){
  const response=await fetch(`http://127.0.0.1:${config.port}/mf/${path}`,{method:'POST',redirect:'error',headers:{...(token?{authorization:`Bearer ${token}`}:{}),'content-type':'application/json'},body:JSON.stringify(data),signal})
  if(!response.ok){let body={};try{body=await response.json()??{}}catch{}throw Object.assign(new Error(body.error??`Local bridge ${path} failed (${response.status})`),{status:response.status,code:body.code})}
  return response.json()
}
const occupied=cause=>Object.assign(new Error('无法验证此端口的 Myflicker-to-Figma 服务。请保留现有服务，使用另一个 MF_FIGMA_PORT。',{cause}),{status:409,code:'INCOMPATIBLE_BRIDGE'})
async function verifyPeer(config,token,signal){
  const nonce=randomBytes(32).toString('hex')
  const timeout=AbortSignal.timeout(1000)
  let result
  try{result=await request(config,'hello',{nonce},signal?AbortSignal.any([signal,timeout]):timeout)}
  catch(error){
    signal?.throwIfAborted()
    if(error.cause?.code==='ECONNREFUSED')throw error
    throw occupied(error)
  }
  if(result?.product!=='myflicker-to-figma'||result.protocol!==PROTOCOL||typeof result.ready!=='boolean'||!credentialsEqual(result.proof,peerProof(token,nonce)))throw occupied()
  return result
}
export async function hubRequest(config,token,path,data={},signal){
  const timeout=AbortSignal.timeout((config.timeoutMs??120000)+5000)
  signal=signal?AbortSignal.any([signal,timeout]):timeout
  const peer=await verifyPeer(config,token,signal)
  if(!peer.ready)throw Object.assign(new Error('Preparing local bridge'),{status:503})
  return request(config,path,data,signal,token)
}
export async function ensureHub(config=configuration()){
  const token=await agentToken(config.home)
  const newer=(a,b)=>{
    const parse=value=>/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value)
    const aa=parse(a),bb=parse(b)
    if(!aa||!bb)throw Object.assign(new Error('无法识别现有本地服务版本，保留该服务。'),{status:409,code:'INCOMPATIBLE_BRIDGE'})
    for(let i=1;i<=3;i++)if(Number(aa[i])!==Number(bb[i]))return Number(aa[i])>Number(bb[i])
    if(!aa[4]||!bb[4])return !aa[4]&&!!bb[4]
    const ap=aa[4].split('.'),bp=bb[4].split('.')
    for(let i=0;i<Math.max(ap.length,bp.length);i++){
      if(ap[i]===bp[i])continue
      if(ap[i]===undefined||bp[i]===undefined)return bp[i]===undefined
      const an=/^\d+$/.test(ap[i]),bn=/^\d+$/.test(bp[i])
      return an&&bn?Number(ap[i])>Number(bp[i]):an!==bn?!an:ap[i]>bp[i]
    }
    return false
  }
  const probe=async()=>{
    try{
      const peer=await verifyPeer(config,token)
      if(!peer.ready)return {starting:true}
      const out=await request(config,'health',{},AbortSignal.timeout(1000),token)
      if(out.product!=='myflicker-to-figma'||out.protocol!==PROTOCOL)throw occupied()
      if(newer(PACKAGE.version,out.version)){
        // Only our authenticated, compatible service may be upgraded. Busy work is preserved.
        if(out.documents?.some(d=>d.busy))throw Object.assign(new Error('当前 Figma 操作尚未完成，请等待完成后再更新连接。'),{status:409,code:'BRIDGE_BUSY'})
        await request(config,'shutdown',{},AbortSignal.timeout(2000),token)
        await new Promise(r=>setTimeout(r,150));return null
      }
      return out.ready?out:null
    }catch(e){if(e.status===503)return {starting:true};if(e.cause?.code==='ECONNREFUSED')return null;throw e}
  }
  let existing
  try{existing=await probe();if(existing?.ready)return {config,token}}catch(e){
    if(config.portExplicit===false&&!config.alternateSelected&&e.code==='INCOMPATIBLE_BRIDGE'){
      // Every process for this home picks the same sequence, so simultaneous starts
      // converge on one daemon rather than racing to publish different ports.
      const base=15000+parseInt(createHash('sha256').update(config.home).digest('hex').slice(0,8),16)%20000
      for(let i=0;i<20;i++){
        const candidate={...config,port:base+i,alternateSelected:true}
        try{
          await verifyPeer(candidate,token)
        }catch(error){if(error.cause?.code!=='ECONNREFUSED')continue}
        const selected=await ensureHub(candidate)
        await privateJson(join(config.home,'runtime.json'),{port:candidate.port})
        return selected
      }
      throw new Error('无法准备本地连接端口。请稍后重新运行安装器；不会关闭其他程序。')
    }
    throw e
  }
  const dir=await privateDirectory(config.home)
  if(!existing?.starting){
    const log=await open(join(dir,'mf-bridge.log'),'a',0o600)
    try{
      const child=spawn(process.execPath,[fileURLToPath(new URL('daemon.mjs',import.meta.url))],{detached:true,stdio:['ignore',log.fd,log.fd],env:{...process.env,MF_FIGMA_HOME:config.home,MF_FIGMA_PORT:String(config.port),MF_FIGMA_IMPORT_PARENT:config.importParent??'',...(config.workspace?{MF_FIGMA_WORKSPACE:config.workspace}:{})}})
      child.on('error',()=>{});child.unref()
    }finally{await log.close()}
  }
  for(let i=0;i<60;i++){await new Promise(r=>setTimeout(r,100));if((await probe())?.ready)return {config,token}}
  throw new Error('Local bridge did not start. Check '+join(dir,'mf-bridge.log')+'; the port may be occupied.')
}
export class HubClient{
  constructor(config=configuration()){this.config=config;this.owner=randomBytes(32).toString('hex')}
  async connect(workspace=this.config.workspace??process.env.MF_FIGMA_WORKSPACE??process.cwd()){
    this.workspace=resolve(workspace)
    const {token,config}=await ensureHub(this.config);this.token=token;this.config=config
    const out=await hubRequest(this.config,token,'open',{workspace:this.workspace,owner:this.owner})
    this.id=out.clientId
    return this
  }
  async call(name,args={},signal,retried=false){
    const controls=new Set(['figma_status','figma_setup','figma_connect','figma_read_guide','figma_select_document'])
    if(!this.id){
      if(!controls.has(name))throw Object.assign(new Error('连接需要恢复。先调用 figma_status 并明确选择目标文件，再创建新任务；不会自动重放操作。'),{code:'CONNECTION_RESET'})
      await this.connect(this.workspace)
    }
    if(this.recoveryRequired&&!controls.has(name))throw Object.assign(new Error('本地服务已恢复，请先用 figma_select_document 明确选择目标文件，再创建新任务。'),{code:'DOCUMENT_CONFIRMATION_REQUIRED'})
    let result
    try{result=await hubRequest(this.config,this.token,'call',{clientId:this.id,name,arguments:args},signal)}catch(e){
      if(e.status===404||e.code==='INCOMPATIBLE_BRIDGE'||e.cause?.code==='ECONNREFUSED'||e.cause?.code==='ECONNRESET'){
        this.id=null;this.recoveryRequired=true
        // Retry only connection/help/status, never a canvas action or export.
        if(!retried&&['figma_status','figma_setup','figma_connect','figma_read_guide'].includes(name)){await this.connect(this.workspace);return this.call(name,args,signal,true)}
      }
      throw e
    }
    if(name==='figma_select_document'&&!result.isError)this.recoveryRequired=false
    if(this.recoveryRequired&&result.structuredContent){
      const value={...result.structuredContent,documentBinding:{...result.structuredContent.documentBinding,state:'connection-reset',requiresSelection:true}}
      if(name==='figma_connect'&&value.connected)value.nextAction='Use figma_select_document to confirm the intended document before resuming.'
      result={...result,structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]}
    }
    return result
  }
  async close(){if(this.id){const id=this.id;this.id=null;await hubRequest(this.config,this.token,'close',{clientId:id}).catch(()=>{})}}
}
