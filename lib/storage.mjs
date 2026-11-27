import { constants, closeSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, chmod, lstat, link, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

export async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Figma state directory must be a real directory')
  await chmod(directory, 0o700)
  return directory
}
export function privateDirectory(home) { return ensurePrivateDirectory(join(home, 'figma')) }

export async function readJson(path, fallback = {}) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
}

async function regularFile(path) {
  try {
    const info = await lstat(path)
    if (!info.isFile()) throw new Error('Figma state must be a regular file: '+path)
    return info
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function readPrivateText(path, {touch=false, repairMode=false}={}) {
  if (!await regularFile(path)) return undefined
  let file
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch(error) { if(error.code==='ENOENT')return undefined;throw error }
  try {
    if (!(await file.stat()).isFile()) throw new Error('Figma state must be a regular file: '+path)
    if (repairMode) await file.chmod(0o600)
    const value = await file.readFile('utf8')
    if (touch) await file.utimes(new Date(), new Date())
    return value
  } finally { await file.close() }
}

export async function readPrivateJson(path, options) {
  const value = await readPrivateText(path, options)
  return value === undefined ? undefined : JSON.parse(value)
}

async function privateText(path, value, {exclusive=false}={}) {
  await regularFile(path)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(value); await file.sync() } finally { await file.close() }
    if (exclusive) await link(temporary, path)
    else await rename(temporary, path)
    if(process.platform==='win32')return
    const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      await directory.sync().catch(error=>{if(!['EINVAL','ENOTSUP','EBADF','EPERM'].includes(error.code))throw error})
    } finally { await directory.close() }
  } finally { await rm(temporary, { force: true }) }
}

export function privateJson(path, value, options) { return privateText(path, JSON.stringify(value), options) }

// Bridge dispatch and result handling must commit the barrier without yielding.
export function writeBarrierRecord(path, value) {
  try { if (!lstatSync(path).isFile()) throw new Error('Figma barrier must be a regular file') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  if (value===undefined) rmSync(path,{force:true})
  else {
    const temporary=path+'.'+randomUUID()+'.tmp'
    try {
      const file=openSync(temporary,'wx',0o600)
      try { writeFileSync(file,JSON.stringify(value));fsyncSync(file) } finally { closeSync(file) }
      renameSync(temporary,path)
    } finally { rmSync(temporary,{force:true}) }
  }
  if(process.platform==='win32')return
  const directory=openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
  try { fsyncSync(directory) }
  catch(error){if(!['EINVAL','ENOTSUP','EBADF','EPERM'].includes(error.code))throw error}
  finally { closeSync(directory) }
}

async function privateValue(home, name, pattern, generate) {
  const directory = await privateDirectory(home), path = join(directory, name)
  let value = await readPrivateText(path, {repairMode:true})
  if (value === undefined) {
    try { await privateText(path, await generate(directory), {exclusive:true}) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    value = await readPrivateText(path, {repairMode:true})
  }
  value = value?.trim()
  if (!pattern.test(value ?? '')) throw new Error('Invalid Figma '+name)
  return value
}

const tokenPattern = /^[a-f0-9]{64}$/
const generateToken = () => randomBytes(32).toString('hex')
export const bridgeToken = home => privateValue(home, 'bridge-token', tokenPattern, generateToken)
export const agentToken = home => privateValue(home, 'agent-token', tokenPattern, generateToken)
const pluginIdPattern = /^myflicker-to-figma-[a-f0-9]{12}$/
export const companionPluginId = home => privateValue(home, 'plugin-id', pluginIdPattern, async directory => {
  const folder = join(directory, 'companion')
  // Keep the development plugin identity that users have already imported.
  if ((await lstat(folder).catch(error=>{if(error.code!=='ENOENT')throw error}))?.isDirectory()) {
    const manifest = await readPrivateJson(join(folder, 'manifest.json'))
    if (pluginIdPattern.test(manifest?.id ?? '')) return manifest.id
  }
  return 'myflicker-to-figma-'+randomBytes(6).toString('hex')
})

export const credentialsEqual = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
export const peerProof = (secret, nonce) => createHmac('sha256', secret).update('mf-peer:'+nonce).digest('hex')

const allocations=new Map()
export async function allocatePrivateRecord(directory,allocate){
  const previous=allocations.get(directory)
  let release
  const lock=new Promise(resolve=>{release=resolve})
  allocations.set(directory,lock)
  try { await previous;return await allocate() }
  finally {
    release()
    if(allocations.get(directory)===lock)allocations.delete(directory)
  }
}

export async function prunePrivateRecords(directory, {limit, ttl, active, settled}) {
  const names = (await readdir(directory)).filter(name=>/^[a-f0-9]{64}\.json$/.test(name))
  const now = Date.now()
  const entries = (await Promise.all(names.map(async name=>{
    const path = join(directory,name)
    const info = await regularFile(path)
    return info && {path,id:name.slice(0,-5),lastAccess:info.mtimeMs}
  }))).filter(Boolean).sort((a,b)=>a.lastAccess-b.lastAccess)
  let count = entries.length
  for (const entry of entries) {
    if (count < limit && entry.lastAccess > now-ttl) break
    if (active.has(entry.id)) continue
    const record = await readPrivateJson(entry.path)
    if (record === undefined) { count--; continue }
    if (!settled(record)) continue
    await rm(entry.path,{force:true})
    count--
  }
  return count < limit
}
