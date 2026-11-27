import {readFile,readdir,access,cp,mkdir,mkdtemp,rm} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import vm from 'node:vm'
import {ICON_NAMES} from '../lib/icon-names.mjs'
import {packageFiles} from '../mf/package-files.mjs'
const root=fileURLToPath(new URL('../',import.meta.url))
if(process.platform!=='win32'){
  const shell=spawnSync('/bin/sh',['-n',join(root,'mf','launch-mcp.sh')],{encoding:'utf8'})
  if(shell.error||shell.status!==0)throw new Error(shell.stderr||'Shell syntax check failed',{cause:shell.error})
}
for(const name of ['setup-page.html','install-page.html'])new vm.Script((await readFile(join(root,'mf',name),'utf8')).match(/<script>([\s\S]*?)<\/script>/)[1],{filename:name})
const bootstrap=spawnSync(process.execPath,['--check',join(root,'setup.mjs')],{encoding:'utf8'})
if(bootstrap.error||bootstrap.status!==0)throw new Error(bootstrap.stderr||'Bootstrap syntax check failed',{cause:bootstrap.error})
for(const dir of ['mf','lib','companion','scripts'])for(const name of await readdir(join(root,dir)))if(/\.(mjs|js)$/.test(name)){
  const result=spawnSync(process.execPath,['--check',join(root,dir,name)],{encoding:'utf8'})
  if(result.error||result.status!==0)throw new Error(result.stderr||'Syntax check failed: '+name,{cause:result.error})
}
const temp=await mkdtemp(join(tmpdir(),'mf-companion-check-'))
try{
  await mkdir(join(temp,'scripts'))
  await cp(join(root,'scripts','build-companion.mjs'),join(temp,'scripts','build-companion.mjs'))
  await cp(join(root,'companion'),join(temp,'companion'),{recursive:true})
  const output=join(temp,'companion','code.js')
  await rm(output)
  const build=spawnSync(process.execPath,[join(temp,'scripts','build-companion.mjs')],{encoding:'utf8'})
  if(build.error||build.status!==0)throw new Error(build.stderr||'Companion build check failed',{cause:build.error})
  if(!(await readFile(output)).equals(await readFile(join(root,'companion','code.js'))))throw new Error('companion/code.js is stale; run npm run build:companion')
}finally{await rm(temp,{recursive:true,force:true})}
const icons={}
vm.runInNewContext(await readFile(join(root,'companion','icons.js'),'utf8'),icons,{filename:'companion/icons.js'})
if(JSON.stringify(icons.DshFigmaIcons.names)!==JSON.stringify(ICON_NAMES))throw new Error('lib/icon-names.mjs does not match companion/icons.js')
const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'))
for(const path of pkg.files)await access(join(root,path))
if((await packageFiles(root)).some(path=>path.split(/[\\/]/).join('/')==='lib/dom-capture.mjs'))throw new Error('Distributable includes lib/dom-capture.mjs')
for(const path of ['.mcp.json','.claude-plugin/plugin.json','.claude-plugin/marketplace.json','companion/manifest.json'])JSON.parse(await readFile(join(root,path),'utf8'))
const manifest=JSON.parse(await readFile(join(root,'.claude-plugin/plugin.json'),'utf8'))
const marketplace=JSON.parse(await readFile(join(root,'.claude-plugin/marketplace.json'),'utf8'))
const lockBytes=await readFile(join(root,'package-lock.json')),lock=JSON.parse(lockBytes)
const payload=JSON.parse(await readFile(join(root,'runtime-payload','manifest.json'),'utf8'))
if(payload.lockHash!==createHash('sha256').update(lockBytes).digest('hex'))throw new Error('Runtime payload lock hash does not match package-lock.json')
if([manifest.version,marketplace.plugins[0].version,lock.version,lock.packages[''].version].some(v=>v!==pkg.version))throw new Error('Package, lockfile and MF plugin versions must match')
const discovered=[]
for(const entry of await readdir(join(root,'skills'))){
  try{await access(join(root,'skills',entry,'SKILL.md'));discovered.push(entry)}catch{}
}
if(discovered.length!==1||discovered[0]!=='myflicker-to-figma')throw new Error('MF must discover only the local adapter skill, not the archived DSH workflow')
console.log('PASS: syntax, plugin manifests, package files')
