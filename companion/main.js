/* Entry appended by scripts/build-companion.mjs. */
const {width = 300, height = 210, minHeight = 158, maxHeight = 520} = globalThis.DSH_FIGMA_BOOTSTRAP?.ui ?? {}
figma.showUI(__html__, {width, height, themeColors: true})
const runtime = new globalThis.DshFigmaRuntime(figma, {onProgress: nodes => figma.ui.postMessage({type:'progress',nodes})})
let busy = false
figma.ui.onmessage = async message => {
  if (message.type === 'resize') {
    if (Number.isFinite(message.height)) figma.ui.resize(width, Math.max(minHeight, Math.min(maxHeight, Math.round(message.height))))
    return
  }
  if (message.type === 'set-compact') {
    try { await figma.clientStorage?.setAsync?.('mf.compact', Boolean(message.compact)) } catch {}
    return
  }
  if (message.type === 'describe') {
    let capabilities, compact = null
    try { capabilities = await globalThis.DshFigmaCapabilities.probe(figma) } catch {} // Discovery must not prevent pairing.
    try { const saved = await figma.clientStorage?.getAsync?.('mf.compact'); if (typeof saved === 'boolean') compact = saved } catch {}
    figma.ui.postMessage({ type: 'document', name: figma.root.name, editorType: figma.editorType, fileKey: figma.fileKey || null, featureVersion: 8, capabilities, compact, companionVersion: globalThis.DSH_FIGMA_BOOTSTRAP?.version || null, connection: globalThis.DSH_FIGMA_BOOTSTRAP || null })
    return
  }
  if (message.type !== 'execute') return
  if (busy) { figma.ui.postMessage({ type: 'result', id: message.id, ok: false, error: 'An operation is already running' }); return }
  busy = true
  try { const result = await runtime.run(message.method, message.args,{operationId:message.id}); figma.ui.postMessage({ type: 'result', id: message.id, ok: true, result }) }
  catch (error) { figma.ui.postMessage({ type: 'result', id: message.id, ok: false, error: String(error && error.message || error), safeToRetryWithoutCanvasRead: error?.safeToRetryWithoutCanvasRead === true, executionState:error?.executionState,cleanup:error?.cleanup,batchResult:error?.batchResult,createdNodeIds:error?.createdNodeIds,journal:error?.journal,affected:error?.affected,failureClass:error?.failureClass }) }
  finally { busy = false }
}
