/* Adapted from Duoasa/DSH-to-Figma, MIT. Connection/recovery semantics retained. */

const base='http://localhost:3057', button=document.querySelector('#connect'), status=document.querySelector('#status')
let endpoint=base,token='',connectionId=null,metadata=null,active=false,inFlight=null,desired=true,connecting=false,blocked=false,generation=0,retryTimer=null,retries=0,compactPref=null,autoCompactTimer=null
// Figma's opaque-origin UI exposes getRandomValues, but not randomUUID.
function newClientId(){const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`}
const clientId=newClientId(),pending=new Map()
const show=(text,state='connecting')=>{status.textContent=text.split(' / ')[0];document.body.dataset.notice=/操作失败|请等待|正在构建/.test(text)?'true':'false';document.body.dataset.state=state;document.querySelector('#hint').textContent=state==='paused'?'展开连接设置后可恢复连接':'关闭会断开连接，收起不会。';document.querySelector('#state-label').textContent=({connected:'已连接',connecting:'连接中',paused:'已暂停',blocked:'需要检查',unpaired:'等待配对'})[state]}
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
const utf8=s=>Uint8Array.from(Array.from(unescape(encodeURIComponent(s)),c=>c.charCodeAt(0)))
const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]
function sha256(msg){
 const len=msg.length,pad=((len+9+63)>>6)<<6,buf=new Uint8Array(pad),view=new DataView(buf.buffer)
 buf.set(msg);buf[len]=0x80;view.setUint32(pad-8,Math.floor((len*8)/0x100000000));view.setUint32(pad-4,(len*8)>>>0)
 const H=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]),w=new Uint32Array(64)
 const r=(x,n)=>(x>>>n)|(x<<(32-n))
 for(let o=0;o<pad;o+=64){
  for(let i=0;i<16;i++)w[i]=view.getUint32(o+i*4)
  for(let i=16;i<64;i++)w[i]=(w[i-16]+(r(w[i-15],7)^r(w[i-15],18)^(w[i-15]>>>3))+w[i-7]+(r(w[i-2],17)^r(w[i-2],19)^(w[i-2]>>>10)))>>>0
  let [a,b,c,d,e,f,g,h]=H
  for(let i=0;i<64;i++){const t1=(h+(r(e,6)^r(e,11)^r(e,25))+((e&f)^(~e&g))+K[i]+w[i])>>>0,t2=((r(a,2)^r(a,13)^r(a,22))+((a&b)^(a&c)^(b&c)))>>>0;h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0}
  H[0]+=a;H[1]+=b;H[2]+=c;H[3]+=d;H[4]+=e;H[5]+=f;H[6]+=g;H[7]+=h
 }
 const out=new Uint8Array(32),ov=new DataView(out.buffer);for(let i=0;i<8;i++)ov.setUint32(i*4,H[i]);return out
}
function hmacSha256Hex(secret,message){
 let key=utf8(secret);if(key.length>64)key=sha256(key)
 const msg=utf8(message),ipad=new Uint8Array(64+msg.length),opad=new Uint8Array(96)
 for(let i=0;i<64;i++){const b=i<key.length?key[i]:0;ipad[i]=b^0x36;opad[i]=b^0x5c}
 ipad.set(msg,64);opad.set(sha256(ipad),64);return hex(sha256(opad))
}
async function verifyPeer(url,secret,signal){
 const nonce=hex(crypto.getRandomValues(new Uint8Array(32)))
 const response=await fetch(url+'/hello',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({nonce}),signal})
 const peer=response.ok?await response.json():null
 if(peer?.product!=='myflicker-to-figma'||peer.protocol!==1||typeof peer.ready!=='boolean'||typeof peer.proof!=='string')throw new Error('Unverified local bridge')
 // Figma plugin UIs run in opaque origins where crypto.subtle is unavailable.
 const expected=hmacSha256Hex(secret,'mf-peer:'+nonce)
 let diff=/^[a-f0-9]{64}$/.test(peer.proof)&&peer.proof.length===expected.length?0:1
 if(!diff)for(let i=0;i<expected.length;i++)diff|=peer.proof.charCodeAt(i)^expected.charCodeAt(i)
 if(diff!==0)throw Object.assign(new Error('Local bridge pairing could not be verified'),{status:401})
 if(!peer.ready)throw new Error('Local bridge is starting')
}
async function request(path,data,timeout=25000){
 const url=endpoint,secret=token,signal=AbortSignal.timeout(timeout)
 await verifyPeer(url,secret,AbortSignal.any([signal,AbortSignal.timeout(3000)]))
 const response=await fetch(url+path,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(data),signal})
 const value=await response.json()
 if(!response.ok){const error=new Error(value.error||'Bridge unavailable');error.status=response.status;throw error}
 return value
}
function schedule(){clearTimeout(retryTimer);if(desired&&!blocked&&token){const delay=Math.min(10000,1000*2**Math.min(retries++,4));retryTimer=setTimeout(()=>void connect(),delay)}}
function fail(error){clearTimeout(autoCompactTimer);setCompact(false,false);active=false;button.disabled=false;if(inFlight){blocked=true;desired=false;show('连接在执行中中断，操作不会重放。请重新打开插件，并先让 MyFlicker 检查画布。 / Interrupted during an operation; reopen and inspect before editing.','blocked');button.textContent='请重新打开插件 / Reopen plugin';button.disabled=true;return}if(error.status===401){desired=false;show('配对已失效。回到 MyFlicker 说“连接本地 Figma”，在向导点“重新准备导入文件”，然后关闭此插件，从下载目录重新导入并运行。 / Pairing expired; use figma_setup.','unpaired');button.textContent='重试 / Retry';return}show('正在等待 Myflicker-to-Figma 本地服务，将自动重连。可回到 MyFlicker 说“连接 Figma”。 / Waiting for local MyFlicker; reconnecting automatically.');button.textContent='立即重试 / Retry now';schedule()}
async function connect(){if(connecting||active||blocked||!desired||!metadata||!token)return;clearTimeout(retryTimer);connecting=true;button.disabled=true;const attempt=++generation
 try{
  if(connectionId){try{await request('/heartbeat',{connectionId},5000)}catch(error){if(error.status!==404&&error.status!==410)throw error;connectionId=null}}
  if(!connectionId){let fileKey=metadata.fileKey||null;const value=document.querySelector('#file').value.trim();if(!fileKey&&value){const url=new URL(value);if(!['figma.com','www.figma.com'].includes(url.hostname)||!['design','file','board','slides'].includes(url.pathname.split('/')[1]))throw new Error('Invalid Figma file URL');fileKey=url.pathname.split('/')[2];if(!/^[A-Za-z0-9]{5,128}$/.test(fileKey))throw new Error('Invalid Figma file URL')}
   const result=await request('/connect',{name:metadata.name,editorType:metadata.editorType,fileKey,fileKeyVerified:!!metadata.fileKey,clientId,featureVersion:metadata.featureVersion,capabilities:metadata.capabilities,companionVersion:metadata.companionVersion},5000);connectionId=result.connectionId}
  if(attempt!==generation||!desired)return
  active=true;retries=0;button.textContent='暂停连接 / Pause';show('可以回到 MyFlicker 开始操作。请保持此窗口打开。 / Ready. Return to MyFlicker; keep this window open.','connected');clearTimeout(autoCompactTimer);if(compactPref!==false&&!advanced.open)autoCompactTimer=setTimeout(()=>{if(active&&!advanced.open&&compactPref!==false)setCompact(true,false)},800);void poll(attempt)
 }catch(error){if(attempt===generation&&desired)fail(error)}finally{connecting=false;if(!blocked)button.disabled=false}
}
async function poll(epoch){while(active&&desired&&generation===epoch){try{const job=await request('/poll',{connectionId});if(!active||!desired||generation!==epoch)break;if(job.id){inFlight=job.id;show('正在执行 / Running: '+job.method,'connected');const result=await new Promise(resolve=>{pending.set(job.id,resolve);parent.postMessage({pluginMessage:{type:'execute',...job}},'*')});await request('/result',{connectionId,...result});inFlight=null;show(result.ok?'操作完成，等待下一步。 / Done. Ready for the next task.':'操作失败，请让 MyFlicker 检查画布。 / Failed; inspect canvas.','connected')}}catch(error){if(generation===epoch&&desired)fail(error);break}}}
window.onmessage=event=>{if(event.source!==parent&&!(event.source===top&&['https://www.figma.com','https://figma.com'].includes(event.origin)))return;const message=event.data?.pluginMessage;if(!message)return
 if(message.type==='document'){
  metadata={name:message.name,editorType:message.editorType,fileKey:message.fileKey,featureVersion:message.featureVersion,capabilities:message.capabilities,companionVersion:message.companionVersion??null};document.querySelector('#document').textContent=message.name+' · '+message.editorType
  if(typeof message.compact==='boolean'){compactPref=message.compact;setCompact(message.compact,false)}
  const config=message.connection
  if(config&&/^[a-f0-9]{64}$/.test(config.token)&&Number.isInteger(config.port)&&config.port>=1024&&config.port<=65535){token=config.token;endpoint='http://localhost:'+config.port;document.querySelector('#version').textContent=config.version||'';void connect()}
  else if(!token){show('首次使用：在 MF 中说“帮我连接 Figma”，导入它提供的已配对 manifest，然后运行该插件。 / Ask MyFlicker to prepare the paired companion and import its manifest once.','unpaired');button.textContent='重试 / Retry'}
 }
 if(message.type==='progress'&&inFlight){const nodes=Array.isArray(message.nodes)?message.nodes:[];show(nodes.length?'正在构建：'+nodes.slice(0,2).map(n=>String(n.name).slice(0,40)).join('、')+(nodes.length>2?' 等 '+nodes.length+' 项':'')+' / Building':'正在执行 / Running','connected')}
 if(message.type==='result'){const resolve=pending.get(message.id);if(resolve){pending.delete(message.id);resolve(message)}}
}
parent.postMessage({pluginMessage:{type:'describe'}},'*')
setInterval(()=>{if(active)void request('/heartbeat',{connectionId},5000).catch(()=>{})},10000)
button.onclick=async()=>{
 if(blocked)return
 if(active||connecting){if(inFlight){show('请等待当前操作完成。 / Wait for the current operation.','connected');return}clearTimeout(autoCompactTimer);setCompact(false,false);desired=false;active=false;generation++;clearTimeout(retryTimer);try{if(connectionId)await request('/disconnect',{connectionId},5000)}catch{}connectionId=null;button.textContent='恢复连接 / Resume';show('已暂停。点击恢复连接。 / Paused. Click Resume to reconnect.','paused');return}
 desired=true;if(token)void connect();else{document.querySelector('#advanced').open=true;clearTimeout(autoCompactTimer);setCompact(false,false);show('推荐使用 MyFlicker 生成的已配对插件。手动连接可在高级设置粘贴密钥。 / Use the paired companion, or enter a token in Advanced.','unpaired')}
}
document.querySelector('#advanced-connect').onclick=()=>{if(active||connecting||inFlight||blocked)return;const value=document.querySelector('#token').value.trim();if(!/^[a-f0-9]{64}$/.test(value)){show('请输入完整的配对密钥。 / Enter the complete pairing token.','unpaired');return}token=value;document.querySelector('#token').value='';desired=true;void connect()}


// Measure actual rendered content so state changes never reserve phantom space.
const advanced=document.querySelector('#advanced'),settings=document.querySelector('#settings')
let lastPanelHeight=0
function resizePanel(){
 const height=Math.ceil(document.querySelector('#panel').getBoundingClientRect().height)
 if(height!==lastPanelHeight){
  lastPanelHeight=height
  parent.postMessage({pluginMessage:{type:'resize',height}},'*')
 }
 settings.setAttribute('aria-expanded',String(advanced.open))
 button.title=button.textContent.split(' / ')[0];button.setAttribute('aria-label',button.title)
}
settings.onclick=()=>{advanced.open=!advanced.open;if(advanced.open){clearTimeout(autoCompactTimer);setCompact(false,false)}else resizePanel()}
advanced.ontoggle=resizePanel
if(typeof MutationObserver!=='undefined'){
 new MutationObserver(resizePanel).observe(document.body,{attributes:true,attributeFilter:['data-state','data-notice'],subtree:true,childList:true,characterData:true})
 if(typeof ResizeObserver!=='undefined')new ResizeObserver(resizePanel).observe(document.querySelector('#panel'))
 resizePanel()
}

// Collapse the companion without stopping its polling connection.
const compactButton=document.querySelector('#compact');
function setCompact(compact,persist=false){document.body.dataset.compact=String(compact);compactButton.textContent=compact?'展开':'收起';compactButton.setAttribute('aria-label',compact?'展开插件窗口':'收起插件窗口');resizePanel();if(persist)parent.postMessage({pluginMessage:{type:'set-compact',compact}},'*')}
compactButton.onclick=()=>{clearTimeout(autoCompactTimer);const compact=document.body.dataset.compact!=='true';compactPref=compact;setCompact(compact,true)};
