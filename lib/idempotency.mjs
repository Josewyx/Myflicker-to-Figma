import {createHash,randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {allocatePrivateRecord,ensurePrivateDirectory,privateDirectory,privateJson,prunePrivateRecords,readPrivateJson} from './storage.mjs'
const hash=v=>createHash('sha256').update(v).digest('hex')
export const stable=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x)
const settled=record=>['completed','failed'].includes(record?.state)&&record.output?.structuredContent?.executionState!=='unknown'
export class IdempotencyStore {
  constructor(home,{limit=1000,ttl=7*24*60*60*1000}={}){this.home=home;this.directory=join(home,'figma','requests');this.active=new Map();this.limit=limit;this.ttl=ttl}
  async begin(scope,key,method,args,operationId=randomUUID()){
    if(typeof key!=='string'||!key||key.length>200)throw Error('idempotencyKey must contain 1–200 characters')
    const id=hash(stable([scope,key])),path=join(this.directory,id+'.json')
    const {sessionId,description,skillNames,idempotencyKey,...payload}=args,digest=hash(stable([method,payload]))
    if(this.active.has(id))throw Object.assign(Error('This idempotent request is already running; do not replay.'),{executionState:'unknown',operationId:this.active.get(id)})
    this.active.set(id,operationId)
    try{
      await privateDirectory(this.home)
      await ensurePrivateDirectory(this.directory)
      const record=await readPrivateJson(path,{touch:true})
      if(record){
        if(record.version!==undefined&&record.version!==2)throw Error('Unsupported idempotency record version; inspect before retrying')
        if(record.digest!==digest)throw Error('Idempotency key conflict: use a new key for a different request')
        if(settled(record)&&record.output!==undefined){this.active.delete(id);return {output:record.output}}
        throw this.unconfirmed(record)
      }
      const pending={version:2,digest,operationId,state:'pending',createdAt:new Date().toISOString()}
      try{await allocatePrivateRecord(this.directory,async()=>{
        if(!await prunePrivateRecords(this.directory,{limit:this.limit,ttl:this.ttl,active:this.active,settled}))throw Error(`Idempotency history capacity reached (${this.limit}); unresolved keys remain protected`)
        await privateJson(path,pending,{exclusive:true})
      })}catch(error){
        if(error.code!=='EEXIST')throw error
        throw this.unconfirmed(await readPrivateJson(path))
      }
      return {id,path,record:pending}
    }catch(e){this.active.delete(id);throw e}
  }
  unconfirmed(record){
    return Object.assign(Error('Idempotent request has no retained final result; do not replay. Inspect affected resources.'),{executionState:'unknown',operationId:record?.operationId})
  }
  async finish(lease,output){
    if(!lease?.id)return
    try{
      const unknown=output.isError&&output.structuredContent?.executionState==='unknown'
      const record={...lease.record,state:unknown?'unknown':output.isError?'failed':'completed',finishedAt:new Date().toISOString()}
      if(!unknown){
        if(Buffer.byteLength(JSON.stringify(output))<=1024*1024)record.output=output
        else record.resultUnavailable='result-too-large'
      }
      await privateJson(lease.path,record)
    }finally{this.active.delete(lease.id)}
  }
}
