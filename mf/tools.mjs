import Ajv from 'ajv'
import {readFile} from 'node:fs/promises'
import {LOCAL_TOOLS,objectSchema} from '../lib/catalog.mjs'
import {ROOT} from './config.mjs'
const bool={type:'boolean'},str={type:'string'}
function localize(value){
  if(typeof value==='string')return value
    .replaceAll('DSH Work','MF MCP connection')
    .replaceAll('DSH','MF')
    .replaceAll('this Work workspace','this workspace')
    .replaceAll('current Work workspace','current workspace')
    .replaceAll('this Work and','this MF connection and')
    .replaceAll('Work/','MF connection/')
  if(Array.isArray(value))return value.map(localize)
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,localize(item)]))
  return value
}
const COMPACT_PROP_DESCRIPTIONS={
  nodeId:'Node ID (12:34) or selection.',
  profile:'summary or full (default).',
  maxBytes:'JSON byte budget.',
  quality:'overview<=800px; detail<=1600px; scale overrides.',
  fileKey:'Selected fileKey (or local:<connectionId>).',
  sessionId:'Task UUID from create_session.',
  pageId:'Target page ID bound before writes; omit for current.',
  skillNames:'Loaded skill names (metadata only).',
  collectionsOnly:'List collections only (query filters names; no variable reads).',
  responseMode:'recovery: full-tree inventory (needs nodeId, full profile, no paging).',
  idempotencyKey:'Opt-in dedupe key; no uncertain replay.',
  screenshot:'Explicit request only; omit for structure-only.',
  layout:'Inspect target + <=19 children layout/locks (no resize).',
  resultPath:'ID path in return value (e.g. frameId or $).',
  readOnly:'Read-only JS (no writes); never sets barriers.',
  trackCreated:'Track created nodes for rollback; skips edited/dependent nodes.',
}
const COMPACT_TOOL_DESCRIPTIONS={
  create_session:'Create local task UUID for selected file; reuse across calls. No cloud session or switch.',
  use_figma:'Execute figma-use 17 JS on selected doc (fileKey, description; optional sessionId, pageId). Use getMainComponentAsync(); return IDs/readback; preview/export manual. Check safeToRetryWithoutCanvasRead on errors; featureVersion 8 (4 motion).',
  get_metadata:'Bounded layer tree (summary; omit nodeId for pages). offset/limit need nodeId+depth>=1. Plain read reconciles uncertain writes.',
  get_screenshot:'Return PNG screenshot as MF attachment and saved path; fails explicitly if missing. maxDimension caps edge.',
  get_design_context:'Subtree structure/CSS (semantic:true, includeCss:true, depth<=30). Screenshots off unless includeScreenshot:true.',
  get_figjam:'FigJam structure/connectors/tables (semantic:true). Screenshots off unless includeScreenshot:true.',
  get_variable_defs:'Local variables or collections (collectionsOnly:true lists collections+limits). Check paging; nodeId gets target deps.',
  search_design_system:'Search local components/variables/styles (queries, pageIds, libraryCollectionKeys). No Code Connect.',
  get_local_component_links:'Read local MF component links in plugin data (not Code Connect).',
  set_local_component_links:'Save local component links in plugin data (not Code Connect).',
  get_capabilities:'Probe Motion/TextStagger/styles/video/shader/library/FigJam/Slides APIs without writing; refreshes figma_status.',
  get_motion_context:'Read reactions, keyframes, animation styles, timelines (recursive+maxBytes; codeFormat:"css" partial).',
  upload_assets:'Import workspace raster/SVG as editable layers or replace raster fills (nodeIds); workspace paths only.',
  download_assets:'Explicit user request only (never auto-verify). Export PNG/JPG/SVG/PDF (or images/SVGs via maxNodes) to .figma/assets.',
  import_scene:'Import local JSON scene as editable nodes (prefer use_figma for components/variables/Slides).',
  get_design_reference:'Read file design reference. Missing source stays marked; no image unless includePreview:true.',
  set_design_reference:'Bind frame or spec reference without editing or navigating canvas.',
  run_steps:'Run checkpointed steps (start: taskKey; resume: untouched steps). No auto-replay on fail; resolve needs inspection. Same connection/workspace/file/page.',
  create_variables:'Create named variables in local collection (literal or aliasOf). Returns journal.',
  add_variable_modes:'Add modes to local collection (caches quota errors; forceRefresh clears). No reorder/delete.',
  design_diff:'Compare semantic snapshot vs workspace baseline (explicit create/update only).',
  project_index:'Scan bounded workspace sources for components, tokens, SVG icons (no execution).',
  project_match:'Suggest workspace component/token/icon candidates (evidence only).',
  project_mappings:'Manage explicit workspace mappings (set_many reports partials); not Code Connect.',
  local_recipes:'Save/read/list/remove local scripts without running; execute via use_figma.',
  generate_diagram:'Build FigJam nodes/connectors from nodes/edges or Mermaid flowchart.',
  generate_deck:'Create editable slides in connected Slides file (title/body layouts; no cloud file).',
  import_dom_snapshot:'Import computed DOM snapshot as editable nodes; reports unsupported CSS.',
  batch_edit:'Apply bounded reversible whitelist edits; rejects unsafe instance/style/binding edits.',
  operation_status:'Op status in this MF connection/doc (no auto-retry; includeResult=cached small result, no video transfer; expired!=success).',
  resolve_fonts:'Resolve fonts against installed styles (explicit fallback/missing; forceRefresh after install).',
  rollback:'Delete eligible unchanged nodes from failed use_figma (trackCreated:true) in this MF connection/file.',
}
function compactSchema(schema,key){
  if(Array.isArray(schema))return schema.map(item=>compactSchema(item))
  if(!schema||typeof schema!=='object')return schema
  const out={...schema}
  if(key&&typeof out.description==='string'&&Object.hasOwn(COMPACT_PROP_DESCRIPTIONS,key))out.description=COMPACT_PROP_DESCRIPTIONS[key]
  if(out.properties&&typeof out.properties==='object')out.properties=Object.fromEntries(Object.entries(out.properties).map(([prop,val])=>[prop,compactSchema(val,prop)]))
  if(out.items!==undefined)out.items=compactSchema(out.items)
  return out
}
export const GUIDES=['workflow','plugin-api','design-to-code','components-variables','assets-scenes','figjam-slides','motion','text-motion','custom-animation-styles','specs','local-workflows']
export const TOOLS=[
  {name:'figma_status',description:'Local bridge, manifest, connected docs, capabilities, binding. No official MCP/OAuth; never switches targets.',inputSchema:objectSchema({compact:bool})},
  {name:'figma_setup',description:'Paired companion manifest path for Desktop import/run. Never read/share generated files or secrets.',inputSchema:objectSchema()},
  {name:'figma_connect',description:'Check/reuse local connection (no edits/Computer Use). Connected gives setupUrl:null, showSetupWizard:false—continue. Disconnected gives setup wizard; wait<=60s. Multi-doc/reconnect needs selection.',inputSchema:objectSchema({waitSeconds:{type:'integer',minimum:0,maximum:60}})},
  {name:'figma_select_document',description:'Bind MCP connection to connected doc (incl. reconnect) by connectionId from figma_status. Never guesses.',inputSchema:objectSchema({connectionId:str},['connectionId'])},
  {name:'figma_read_guide',description:'Read local guide (plugin-api before use_figma; motion guides before animation).',inputSchema:objectSchema({topic:{type:'string',enum:GUIDES}},['topic'])},
  {name:'export_animation',description:'Export animated frame (MP4/GIF/WebM) locally. Explicit user request only (never auto-verify/Computer Use/export_video). Defaults: MP4/12fps/LOW/640w. Pass fileKey, sessionId.',inputSchema:objectSchema({nodeId:str,fileKey:str,sessionId:str,format:{type:'string',enum:['MP4','GIF','WEBM']},fps:{type:'integer',enum:[8,12,15,24,30,60]},width:{type:'integer',minimum:32,maximum:1280},quality:{type:'string',enum:['LOW','MEDIUM','HIGH']},loopCount:{type:'integer',minimum:0,maximum:1000}},['nodeId','fileKey'])},
  ...LOCAL_TOOLS.map(t=>{
    const description=COMPACT_TOOL_DESCRIPTIONS[t.name]??t.description
    const inputSchema=compactSchema(localize(t.inputSchema))
    return {...t,description:localize(description),inputSchema:t.name==='use_figma'?{...inputSchema,required:['code','fileKey','description']}:inputSchema}
  }),
]
const ajv=new Ajv({allErrors:true,strict:false})
const validators=new Map(TOOLS.map(t=>[t.name,ajv.compile(t.inputSchema)]))
export function validateCall(name,args){
  const validate=validators.get(name)
  if(!validate)throw Object.assign(new Error('Unknown local Figma tool: '+name+'. Create/edit with use_figma (create_session is optional); read guides with figma_read_guide. Only use tools advertised by this server. There are no create_figma_frame/set_figma_node_properties/append_figma_node_child tools or use_skill endpoint.'),{code:'UNKNOWN_TOOL'})
  if(!validate(args))throw Object.assign(new Error('Invalid arguments for '+name+': '+ajv.errorsText(validate.errors)+(name==='figma_connect'?'. figma_connect accepts only optional waitSeconds; it does not accept force or allowAssistantBinding.':name==='use_figma'?'. Required: code, fileKey, description; sessionId is optional; optional pageId binds the target page. Do not use _description.':'')),{code:'INVALID_ARGUMENTS'})
  return TOOLS.find(t=>t.name===name)
}
export function textResult(value){return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value&&typeof value==='object'&&!Array.isArray(value)?value:{result:value}}}
export async function readGuide(topic){
  if(!GUIDES.includes(topic))throw new Error('Unknown guide')
  const body=await readFile(new URL(`skills/figma-workbench/references/${topic}.md`,ROOT),'utf8')
  return {content:[{type:'text',text:'MF LOCAL ADAPTER: Finish creation/editing with bounded structure/keyframe readback and brief text. Preview and export are manual user steps; do not automatically screenshot, render or export files for verification. Use only this server’s tools. There is no DSH host, official remote backend, cloud rendering, OAuth, or official MCP quota. DSH-specific installation commands in upstream references do not apply. Lowercase dsh.* script helpers remain part of the upstream runtime. Calls are serialized per document. Check get_capabilities before gated features; unavailable APIs stay unavailable.\n\n'+body}]}
}
