import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {HubClient} from './client.mjs'
import {TOOLS,textResult} from './tools.mjs'
import {PACKAGE} from './config.mjs'

export async function startMcp({workspace}={}){
  const client=new HubClient()
  const server=new Server({name:'myflicker-to-figma',version:PACKAGE.version},{capabilities:{tools:{}},instructions:'Local Myflicker-to-Figma bridge (no official MCP/OAuth/Computer Use). Read myflicker-to-figma skill. Silently call figma_connect(waitSeconds:0); if connected, run task immediately and reuse connection/session. If disconnected: when pairedBefore:true tell user to run Myflicker-to-Figma in Figma (setupUrl as fallback); else show setupUrl once. Never ask for ports/secrets. After upgrades or ambiguous/barrier reconnects, reselect via figma_select_document (clean verified fileKey reconnects auto-rebind); never replay writes—check operation_status/reconcile on error. Use advertised schemas only. Read plugin-api before scripts, motion guides before animation, local-workflows for steps/recovery. Verify with bounded readback + use_figma.verify.layout; preview/exports are manual. Never auto-call export_animation, download_assets, exportAsync, or sample frames unless explicitly asked.'})
  let connecting
  const connected=()=>connecting??=(client.connect(workspace).catch(e=>{connecting=undefined;throw e}))
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:TOOLS.map(({name,description,inputSchema})=>({name,description,inputSchema}))}))
  server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{
    try{await connected();return await client.call(request.params.name,request.params.arguments??{},extra.signal)}catch(e){return {...textResult({error:e.message,code:e.code??null,safeToRetryWithoutCanvasRead:false}),isError:true}}
  })
  const close=async()=>{await client.close();await server.close()}
  process.once('SIGINT',()=>void close());process.once('SIGTERM',()=>void close());process.stdin.once('end',()=>void client.close())
  await server.connect(new StdioServerTransport())
  return {server,client,close}
}
