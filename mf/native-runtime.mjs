import {access,cp,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,utimes,writeFile} from 'node:fs/promises'
import {rmSync} from 'node:fs'
import {execFile} from 'node:child_process'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {copyPackage,packageFiles,packageFingerprint} from './package-files.mjs'
import {privateDirectory,privateJson} from '../lib/storage.mjs'
import {unpackDependencies} from './dependency-bundle.mjs'

const dependencies=['@modelcontextprotocol/sdk/package.json','@modelcontextprotocol/sdk/dist/esm/server/index.js','ajv/package.json','ajv/dist/ajv.js','acorn/package.json','acorn/dist/acorn.js']
const versionPattern=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const exec=promisify(execFile),activeMarkers=new Set()
const staleAfter=24*60*60*1000
async function complete(root){
 try{for(const name of dependencies)await access(join(root,'node_modules',name));return true}catch{return false}
}
async function privateFolder(path){
 await mkdir(path,{recursive:true,mode:0o700})
 if(!(await lstat(path)).isDirectory()||(await lstat(path)).isSymbolicLink())throw new Error('Runtime directory must not be a symlink')
}
function processIsAlive(pid){
 try{process.kill(pid,0);return true}catch(error){return error.code!=='ESRCH'}
}
async function markActive(path){
 const marker=join(path,'.active-'+process.pid)
 try{await writeFile(marker,'',{flag:'wx',mode:0o600})}catch(error){if(error.code!=='EEXIST')throw error}
 if(!activeMarkers.has(marker)){
  if(!activeMarkers.size)process.once('exit',()=>{for(const file of activeMarkers){try{rmSync(file,{force:true})}catch{}}})
  activeMarkers.add(marker)
 }
 const time=new Date()
 await utimes(path,time,time)
}
async function pruning(path){
 try{
  const info=await lstat(path)
  if(Date.now()-info.mtimeMs<staleAfter)return true
  await rm(path,{force:true})
  return false
 }catch(error){if(error.code==='ENOENT')return false;throw error}
}
async function enterVersion(base,version){
 const path=join(base,version),guard=join(base,'.pruning-'+version)
 for(let attempt=0;attempt<50;attempt++){
  try{
   await privateFolder(path)
   await markActive(path)
   // A pruner claims the guard before checking active processes. If it already
   // claimed this version, let it finish and recreate our marker if necessary.
   if(!await pruning(guard)){
    await access(join(path,'.active-'+process.pid))
    return path
   }
  }catch(error){if(error.code!=='ENOENT')throw error}
  await delay(100)
 }
 throw new Error('Timed out waiting for cached runtime cleanup')
}
async function pruneRuntimes(base,current){
 const candidates=[]
 for(const entry of await readdir(base,{withFileTypes:true})){
  if(!entry.isDirectory()||!versionPattern.test(entry.name)||entry.name===current)continue
  const path=join(base,entry.name)
  try{candidates.push({path,version:entry.name,mtime:(await lstat(path)).mtimeMs})}catch(error){if(error.code!=='ENOENT')throw error}
 }
 candidates.sort((a,b)=>b.mtime-a.mtime)
 const stale=candidates.slice(2).filter(({mtime})=>Date.now()-mtime>staleAfter)
 if(!stale.length)return
 // The detached bridge and setup processes can outlive the bootstrap PID.
 // Check their command lines too, including for caches created by older releases.
 const [file,args]=process.platform==='win32'
  ? ['powershell.exe',['-NoProfile','-NonInteractive','-Command','[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }']]
  : ['/bin/ps',['-axww','-o','command=']]
 let commands
 try{commands=(await exec(file,args,{timeout:3000,maxBuffer:8*1024*1024,windowsHide:true})).stdout}catch{return}
 const normalize=path=>process.platform==='win32'?path.replaceAll('\\','/').toLowerCase():path
 const commandPaths=normalize(commands)
 for(const {path,version,mtime} of stale){
  const guard=join(base,'.pruning-'+version)
  if(await pruning(guard))continue
  try{await writeFile(guard,'',{flag:'wx',mode:0o600})}catch(error){if(error.code==='EEXIST')continue;throw error}
  try{
   if([path,await realpath(path)].some(prefix=>commandPaths.includes(normalize(prefix)+'/')))continue
   const names=await readdir(path)
   if(names.some(name=>/^\.active-[1-9]\d*$/.test(name)&&processIsAlive(Number(name.slice(8)))))continue
   const info=await lstat(path)
   if(info.isDirectory()&&info.mtimeMs===mtime)await rm(path,{recursive:true,force:true})
  }catch(error){if(error.code!=='ENOENT')throw error}finally{await rm(guard,{force:true})}
 }
}
export async function ensureNativeRuntime(root,{home=resolve(process.env.MF_FIGMA_HOME??join(homedir(),'.mf-figma'))}={}){
 if(Number(process.versions.node.split('.')[0])<22)throw new Error('MyFlicker 内置 Node 版本过旧，请更新 MyFlicker。')
 // Source installs and legacy stable installations already have dependencies.
 if(await complete(root))return root
 const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'))
 const packed=pkg.files?.includes('runtime-payload')
 if(pkg.name!=='myflicker-to-figma'||!versionPattern.test(pkg.version)||!packed&&!pkg.files?.includes('vendor'))throw new Error('请使用完整的 MyFlicker 本地插件发行包；不需要另装 Node 或 npm。')
 const lock=await readFile(join(root,'package-lock.json'))
 const bundle=JSON.parse(await readFile(join(root,packed?'runtime-payload/manifest.json':'vendor/.bundle.json'),'utf8'))
 if(bundle.lockHash!==createHash('sha256').update(lock).digest('hex'))throw new Error('插件依赖校验失败，请重新获取完整发行包。')
 const paths=await packageFiles(root),fingerprint=await packageFingerprint(root,paths)
 const runtimeBase=join(await privateDirectory(home),'runtimes')
 await privateFolder(runtimeBase)
 const parent=await enterVersion(runtimeBase,pkg.version)
 const destination=join(parent,fingerprint)
 const ready=async()=>{
  let info
  try{info=await lstat(destination)}catch(e){if(e.code==='ENOENT')return false;throw e}
  if(!info.isDirectory()||info.isSymbolicLink())throw new Error('Runtime destination must be a regular directory')
  try{
   const receipt=JSON.parse(await readFile(join(destination,'.native-runtime.json'),'utf8'))
   if(receipt.fingerprint!==fingerprint||!await complete(destination))throw new Error('本地插件运行文件不完整，请移走损坏的运行目录后重试。')
   return true
  }catch(e){if(e.code==='ENOENT')throw new Error('本地插件运行文件不完整，请移走损坏的运行目录后重试。');throw e}
 }
 const useRuntime=async()=>{
  await pruneRuntimes(runtimeBase,pkg.version).catch(()=>{}) // Cache cleanup is best effort.
  return destination
 }
 if(await ready())return useRuntime()
 const staging=await mkdtemp(join(parent,'.preparing-'))
 try{
  await copyPackage(root,staging,paths)
  if(packed){
   const payload=join(staging,'runtime-payload')
   await unpackDependencies(payload,join(staging,'node_modules'),bundle.lockHash)
   await rm(payload,{recursive:true,force:true})
  }
  else await cp(join(staging,'vendor'),join(staging,'node_modules'),{recursive:true})
  if(!await complete(staging))throw new Error('发行包缺少运行依赖，请重新获取完整插件包。')
  await privateJson(join(staging,'.native-runtime.json'),{version:pkg.version,fingerprint})
  try{await rename(staging,destination)}catch(e){if(!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes(e.code)||!await ready())throw e}
 }finally{await rm(staging,{recursive:true,force:true})}
 return useRuntime()
}
