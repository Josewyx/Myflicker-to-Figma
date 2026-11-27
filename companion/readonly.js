/* MIT — read-only scripts are interpreted, never passed to Function/eval. */
;(function(scope){
 const denied=new Set(['constructor','prototype','__proto__','caller','callee','arguments','__defineGetter__','__defineSetter__','__lookupGetter__','__lookupSetter__'])
 const nativeReads=new Set(['getNodeByIdAsync','getLocalPaintStylesAsync','getLocalTextStylesAsync','getLocalEffectStylesAsync','getLocalGridStylesAsync','listAvailableFontsAsync','getLocalVariablesAsync','getLocalVariableCollectionsAsync','getVariableByIdAsync','getVariableCollectionByIdAsync','getCSSAsync','getMainComponentAsync','getPluginData','getPluginDataKeys','getSharedPluginData','getSharedPluginDataKeys','getRangeFontName','getRangeFontSize','getStyledTextSegments','getAvailableLibraryVariableCollectionsAsync'])
 function readonlyFacade(figma,budget){
  const cache=new WeakMap()
  const wrap=value=>{
   if(!value||typeof value!=='object')return budget.scalar(value)
   if(cache.has(value))return cache.get(value)
   if(Array.isArray(value)){
    budget.array(value.length)
    const copy=[]
    cache.set(value,copy)
    for(const item of value)copy.push(wrap(item))
    // Keep separate snapshots so local array edits never change later native reads.
    cache.delete(value)
    return copy
   }
   budget.allocate(64)
   const proxy=new Proxy({}, {get(_,key){
    if(denied.has(key))throw Error('Restricted property in readOnly script')
    const v=value[key]
    if(typeof v==='function'){
     if(!nativeReads.has(key))throw Error('Native method '+String(key)+' is unavailable in readOnly mode')
     return async(...args)=>wrap(await v.apply(value,args))
    }
    return wrap(v)
   },has(_,key){return !denied.has(key)&&key in value},ownKeys(){return Object.keys(value).filter(k=>!denied.has(k)&&typeof value[k]!=='function')},getOwnPropertyDescriptor(){return {configurable:true,enumerable:true}},set(){throw Error('Canvas writes are forbidden in readOnly mode')},defineProperty(){throw Error('Canvas writes are forbidden in readOnly mode')},deleteProperty(){throw Error('Canvas writes are forbidden in readOnly mode')}})
   cache.set(value,proxy);return proxy
  }
  return wrap(figma)
 }
 function allocationBudget(){
  const maxString=1024*1024,maxArray=10000,maxAllocation=16*1024*1024
  let allocated=0
  const fail=()=>{throw Error('readOnly script exceeded its allocation limit')}
  const allocate=bytes=>{allocated+=bytes;if(allocated>maxAllocation)fail()}
  const checkString=length=>{if(length>maxString)fail()}
  const string=length=>{checkString(length);allocate(length*2)}
  const array=(length,added)=>{if(length>maxArray)fail();allocate(added===undefined?32+length*8:added*8)}
  const scalar=value=>{if(typeof value==='string')string(value.length);return value}
  return {allocate,string,checkString,array,scalar,fail}
 }
 async function execute(figma,program){
  if(program?.type!=='Program')throw Error('Missing validated read-only program; update both host and companion')
  const funcs=new WeakSet(),shortCircuit=Symbol(),maxSteps=100000,budget=allocationBudget()
  let steps=0
  const step=()=>{if(++steps>maxSteps)throw Error('readOnly script exceeded 100000 interpreter steps')}
  const append=(array,item)=>{budget.array(array.length+1,1);array.push(item)}
  const join=(items,separator,ancestors=new Set())=>{
   if(ancestors.has(items))return ''
   if(ancestors.size>=100)budget.fail()
   ancestors.add(items)
   const parts=[]
   let size=separator.length*Math.max(0,items.length-1)
   budget.string(size)
   for(const item of items){
    const part=item==null?'':asString(item,ancestors)
    size+=part.length
    budget.checkString(size)
    append(parts,part)
   }
   ancestors.delete(items);budget.string(size)
   return parts.join(separator)
  }
  const asString=(value,ancestors)=>Array.isArray(value)?join(value,',',ancestors):budget.scalar(String(value))
  const concat=(a,b)=>{budget.string(a.length+b.length);return a+b}
  const plus=(a,b)=>typeof a==='string'||typeof b==='string'?concat(asString(a),asString(b)):a+b
  // Count containers and serialized size before JSON expands repeated references.
  function measure(value,ancestors=new Set(),measuredArrays=new WeakMap()){
   step()
   if(typeof value==='string'){budget.string(value.length);return JSON.stringify(value).length}
   if(!value||typeof value!=='object')return JSON.stringify(value)?.length??4
   if(ancestors.has(value)||ancestors.size>=100)throw Error('Cannot serialize circular or deeply nested readOnly values')
   if(funcs.has(value))throw Error('Cannot serialize a readOnly function')
   if(typeof value.toJSON==='function')throw Error('Custom toJSON methods are unavailable in readOnly mode')
   if(measuredArrays.has(value))return measuredArrays.get(value)
   ancestors.add(value)
   let size=2
   if(Array.isArray(value)){
    budget.array(value.length)
    for(const item of value){size+=measure(item,ancestors,measuredArrays)+1;budget.checkString(size)}
    measuredArrays.set(value,size)
   }else{
    const keys=Object.keys(value);budget.array(keys.length)
    for(const key of keys){size+=measure(key,ancestors,measuredArrays)+measure(value[key],ancestors,measuredArrays)+2;budget.checkString(size)}
   }
   ancestors.delete(value)
   return size
  }
  const stringify=(value,replacer,space)=>{
   if(replacer!==undefined&&replacer!==null||space!==undefined)throw Error('readOnly JSON.stringify accepts only the value')
   budget.string(measure(value))
   return JSON.stringify(value)
  }
  const parse=value=>{
   const decoded=JSON.parse(asString(value));measure(decoded);return decoded
  }
  const objectList=(method,value)=>{
   if(typeof value==='string')budget.array(value.length,0)
   const keys=Object.keys(value);budget.array(keys.length)
   if(method==='keys')return keys
   if(method==='values')return keys.map(key=>value[key])
   budget.allocate(keys.length*16)
   return keys.map(key=>[key,value[key]])
  }
  const fromEntries=entries=>{
   if(!Array.isArray(entries))throw Error('readOnly Object.fromEntries requires an array')
   budget.array(entries.length)
   budget.allocate(entries.length*64)
   return Object.fromEntries(entries.map(entry=>[asString(get(entry,0)),get(entry,1)]))
  }
  const coerceArray=value=>Array.isArray(value)?asString(value):value
  const numeric=value=>Number(coerceArray(value))
  const math=Object.fromEntries(Object.getOwnPropertyNames(Math).map(key=>[key,typeof Math[key]==='function'?(...args)=>Math[key](...args.map(coerceArray)):Math[key]]))
  const globals=Object.assign(Object.create(null),{figma:readonlyFacade(figma,budget),undefined,NaN,Infinity,Math:math,JSON:{parse,stringify},Object:{keys:v=>objectList('keys',v),values:v=>objectList('values',v),entries:v=>objectList('entries',v),fromEntries},Array:{isArray:Array.isArray},Number:{isFinite:Number.isFinite,isInteger:Number.isInteger},String:(v='')=>asString(v),Boolean:v=>Boolean(v),Error:message=>Error(message===undefined?undefined:asString(message))})
  const env=parent=>{budget.allocate(64);return {values:Object.create(null),parent}}
  const root=env(null);Object.assign(root.values,globals)
  const find=(e,key)=>Object.hasOwn(e.values,key)?e:e.parent?find(e.parent,key):null
  const read=(e,key)=>{const owner=find(e,key);if(!owner)throw Error('Unknown identifier in readOnly script: '+key);return owner.values[key]}
  const write=(e,key,value)=>{const owner=find(e,key);if(!owner||owner===root)throw Error('Cannot assign a global in readOnly script');owner.values[key]=value;return value}
  const keyOf=async(n,e)=>n.computed?await value(n.property,e):n.property.name
  const get=(object,key)=>{
   if(typeof key!=='string'&&typeof key!=='number'||denied.has(String(key)))throw Error('Restricted property in readOnly script')
   if(funcs.has(object)||typeof object==='function')throw Error('Functions are opaque in readOnly scripts')
   if(object==null)throw Error('Cannot read '+String(key)+' of '+object)
   const member=object[key]
   if(typeof member!=='function')return member
   if(Array.isArray(object))return (...args)=>arrayMethod(object,key,args)
   if(typeof object==='string')return (...args)=>stringMethod(object,key,args)
   return member
  }
  async function invoke(fn,args,receiver){
   if(funcs.has(fn)){const e=env(fn.env);fn.node.params.forEach((p,i)=>e.values[p.name]=args[i]);if(fn.node.body.type==='BlockStatement'){const r=await block(fn.node.body.body,e);return r?.kind==='return'?r.value:undefined}return value(fn.node.body,e)}
   if(typeof fn!=='function')throw Error('Value is not callable in readOnly script')
   return fn.apply(receiver,args)
  }
  const requireCallback=fn=>{if(!funcs.has(fn)&&typeof fn!=='function')throw Error('Value is not callable in readOnly script')}
  function flatten(array,depth,output){
   if(depth>0&&Array.isArray(array)){
    for(let i=0;i<array.length;i++)if(i in array){step();flatten(array[i],depth-1,output)}
   }else append(output,array)
  }
  async function sort(items,compare){
   if(compare!==undefined)requireCallback(compare)
   budget.array(items.length);budget.array(items.length)
   const length=items.length
   let ordered=items.filter(()=>true),scratch=new Array(ordered.length)
   const before=async(a,b)=>{
    step()
    if(a===undefined||b===undefined)return b===undefined
    return compare===undefined?asString(a)<=asString(b):!(numeric(await invoke(compare,[a,b]))>0)
   }
   for(let width=1;width<ordered.length;width*=2){
    for(let start=0;start<ordered.length;start+=width*2){
     let left=start,right=Math.min(start+width,ordered.length)
     const middle=right,end=Math.min(start+width*2,ordered.length)
     for(let i=start;i<end;i++)scratch[i]=right===end||left<middle&&await before(ordered[left],ordered[right])?ordered[left++]:ordered[right++]
    }
    ;[ordered,scratch]=[scratch,ordered]
   }
   for(let i=0;i<ordered.length;i++)items[i]=ordered[i]
   for(let i=ordered.length;i<length;i++)delete items[i]
   return items
  }
  async function arrayMethod(items,key,args){
   const [first,second]=args
   switch(key){
    case 'sort':return sort(items,first)
    case 'join':return join(items,first===undefined?',':asString(first))
    case 'toString':case 'toLocaleString':return asString(items)
    case 'concat':{
     const output=[]
     for(const item of [items,...args]){
      if(!Array.isArray(item)){append(output,item);continue}
      const start=output.length
      budget.array(start+item.length,item.length)
      output.length+=item.length
      for(let i=0;i<item.length;i++)if(i in item)output[start+i]=item[i]
     }
     return output
    }
    case 'flat':{
     const depth=first===undefined?1:numeric(first),output=[]
     if(depth>99)throw Error('readOnly flat depth exceeds 99')
     flatten(items,1+Math.max(0,Math.trunc(depth)||0),output)
     return output
    }
    case 'push':case 'unshift':
     budget.array(items.length+args.length,args.length)
     return Array.prototype[key].apply(items,args)
    case 'splice':{
     const start=numeric(first),index=Number.isNaN(start)?0:start<0?Math.max(0,items.length+Math.trunc(start)):Math.min(items.length,Math.trunc(start))
     const count=args.length===0?0:args.length===1?items.length-index:Math.min(items.length-index,Math.max(0,Math.trunc(numeric(second))||0))
     const inserted=Math.max(0,args.length-2)
     budget.array(items.length-count+inserted,inserted)
     budget.array(count)
     return items.splice(index,count,...args.slice(2))
    }
    case 'slice':{
     budget.array(items.length)
     return items.slice(coerceArray(first),coerceArray(second))
    }
    case 'at':return items.at(coerceArray(first))
    case 'includes':case 'indexOf':case 'lastIndexOf':
     return args.length<2?items[key](first):items[key](first,coerceArray(second))
    case 'fill':return items.fill(first,coerceArray(second),coerceArray(args[2]))
    case 'copyWithin':return items.copyWithin(...args.map(coerceArray))
    case 'pop':case 'shift':case 'reverse':return items[key]()
    case 'map':case 'filter':case 'flatMap':case 'find':case 'findIndex':case 'some':case 'every':case 'forEach':case 'reduce':break
    default:throw Error('Array method '+key+' is unavailable in readOnly mode')
   }
   requireCallback(first)
   const length=items.length,output=[]
   let accumulator=second,start=0
   if(key==='reduce'&&args.length<2){
    while(start<length&&!(start in items))start++
    if(start===length)throw Error('Reduce of empty array')
    accumulator=items[start++]
   }
   if(key==='map'){budget.array(length);output.length=length}
   for(let i=start;i<length;i++){
    step()
    if(!(i in items)&&key!=='find'&&key!=='findIndex')continue
    const item=items[i],result=await invoke(first,key==='reduce'?[accumulator,item,i,items]:[item,i,items])
    if(key==='map')output[i]=result
    if(key==='filter'&&result)append(output,item)
    if(key==='flatMap')flatten(result,1,output)
    if(key==='find'&&result)return item
    if(key==='findIndex'&&result)return i
    if(key==='some'&&result)return true
    if(key==='every'&&!result)return false
    if(key==='reduce')accumulator=result
   }
   if(key==='reduce')return accumulator
   if(key==='some')return false
   if(key==='every')return true
   if(key==='findIndex')return -1
   if(key==='find'||key==='forEach')return undefined
   return output
  }
  function stringMethod(text,key,args){
   const [first,second]=args
   switch(key){
    case 'repeat':{
     const count=Math.trunc(numeric(first))
     if(count<0||count===Infinity)throw Error('Invalid repeat count')
     budget.string(text.length*(count||0))
     return text.repeat(count)
    }
    case 'padStart':case 'padEnd':{
     const length=Math.trunc(numeric(first))
     budget.string(Math.max(text.length,length||0))
     return text[key](length,second===undefined?undefined:asString(second))
    }
    case 'concat':{
     let output=text
     for(const arg of args)output=concat(output,asString(arg))
     return output
    }
    case 'split':{
     const limit=second===undefined?10001:Math.min(10001,numeric(second)>>>0)
     const output=text.split(first===undefined?undefined:asString(first),limit)
     budget.array(output.length)
     for(const item of output)budget.scalar(item)
     return output
    }
    case 'replace':case 'replaceAll':{
     if(typeof second==='function'||funcs.has(second))throw Error('readOnly string replacement requires text')
     const search=asString(first),replacement=asString(second)
     const occurrences=key==='replace'?1:Math.floor(text.length/Math.max(1,search.length))+(search===''?1:0)
     let contextCopies=0
     for(let i=0;i<replacement.length;i++)if(replacement[i]==='$'&&(replacement[i+1]==='`'||replacement[i+1]==="'"))contextCopies++
     budget.checkString(text.length+occurrences*(replacement.length+contextCopies*text.length))
     return budget.scalar(text[key](search,replacement))
    }
    case 'at':case 'charAt':case 'charCodeAt':case 'codePointAt':case 'slice':case 'substring':case 'substr':
    case 'includes':case 'startsWith':case 'endsWith':case 'indexOf':case 'lastIndexOf':case 'localeCompare':
    case 'toLowerCase':case 'toUpperCase':case 'trim':case 'trimStart':case 'trimEnd':case 'toString':case 'valueOf':
     return budget.scalar(text[key](...args.map(coerceArray)))
    default:throw Error('String method '+key+' is unavailable in readOnly mode')
   }
  }
  async function value(n,e){
   step()
   if(!n)return undefined
   switch(n.type){
    case 'Literal':return budget.scalar(n.value)
    case 'Identifier':return read(e,n.name)
    case 'ChainExpression':{const result=await value(n.expression,e);return result===shortCircuit?undefined:result}
    case 'AwaitExpression':return value(n.argument,e)
    case 'MemberExpression':{const object=await value(n.object,e);return object===shortCircuit||n.optional&&object==null?shortCircuit:get(object,await keyOf(n,e))}
    case 'ArrayExpression':{budget.array(n.elements.length);const a=new Array(n.elements.length);for(let i=0;i<n.elements.length;i++)if(n.elements[i])a[i]=await value(n.elements[i],e);return a}
    case 'ObjectExpression':{budget.allocate(64+n.properties.length*64);const o=Object.create(null);for(const p of n.properties){const k=p.computed?asString(await value(p.key,e)):p.key.name??p.key.value;if(denied.has(String(k)))throw Error('Restricted object key');o[k]=await value(p.value,e)}return o}
    case 'ArrowFunctionExpression':case 'FunctionExpression':{const f={node:n,env:e};funcs.add(f);return f}
    case 'ConditionalExpression':return await value(n.test,e)?value(n.consequent,e):value(n.alternate,e)
    case 'LogicalExpression':{const a=await value(n.left,e);return n.operator==='&&'?(a?value(n.right,e):a):n.operator==='||'?(a?a:value(n.right,e)):(a??await value(n.right,e))}
    case 'UnaryExpression':{const a=await value(n.argument,e);if(n.operator==='!')return !a;if(n.operator==='-')return -numeric(a);if(n.operator==='+')return numeric(a);if(n.operator==='typeof')return typeof a;if(n.operator==='void')return undefined;throw Error('Unsupported unary operator')}
    case 'BinaryExpression':{
     const left=await value(n.left,e),right=await value(n.right,e)
     if(n.operator==='===')return left===right
     if(n.operator==='!==')return left!==right
     if(n.operator==='in')return coerceArray(left) in right
     if((n.operator==='=='||n.operator==='!=')&&typeof left==='object'&&typeof right==='object')return n.operator==='=='?left===right:left!==right
     const a=coerceArray(left),b=coerceArray(right)
     switch(n.operator){case '+':return plus(a,b);case '-':return a-b;case '*':return a*b;case '/':return a/b;case '%':return a%b;case '**':return a**b;case '==':return a==b;case '!=':return a!=b;case '<':return a<b;case '>':return a>b;case '<=':return a<=b;case '>=':return a>=b;default:throw Error('Unsupported binary operator')}
    }
    case 'AssignmentExpression':return write(e,n.left.name,await value(n.right,e))
    case 'UpdateExpression':{const old=numeric(read(e,n.argument.name)),next=n.operator==='++'?old+1:old-1;write(e,n.argument.name,next);return n.prefix?next:old}
    case 'TemplateLiteral':{let out=budget.scalar(n.quasis[0].value.cooked);for(let i=0;i<n.expressions.length;i++)out=concat(concat(out,asString(await value(n.expressions[i],e))),n.quasis[i+1].value.cooked);return out}
    case 'NewExpression':return globals.Error(await value(n.arguments[0],e))
    case 'CallExpression':{
     const grouped=n.callee.type==='ChainExpression'
     const callee=grouped?n.callee.expression:n.callee
     let receiver,fn
     if(callee.type==='MemberExpression'){
      receiver=await value(callee.object,e)
      if(receiver===shortCircuit||callee.optional&&receiver==null)fn=shortCircuit
      else fn=get(receiver,await keyOf(callee,e))
     }else fn=await value(callee,e)
     if(fn===shortCircuit&&grouped)fn=undefined
     if(fn===shortCircuit||n.optional&&fn==null)return shortCircuit
     budget.array(n.arguments.length)
     const args=[];for(const arg of n.arguments)args.push(await value(arg,e))
     return invoke(fn,args,receiver)
    }
    default:throw Error('Unsupported readOnly expression: '+n.type)
   }
  }
  async function statement(n,e){
   step()
   switch(n.type){
    case 'EmptyStatement':return
    case 'BlockStatement':return block(n.body,env(e))
    case 'ExpressionStatement':await value(n.expression,e);return
    case 'VariableDeclaration':for(const d of n.declarations)e.values[d.id.name]=await value(d.init,e);return
    case 'FunctionDeclaration':{const f={node:n,env:e};funcs.add(f);e.values[n.id.name]=f;return}
    case 'ReturnStatement':return {kind:'return',value:await value(n.argument,e)}
    case 'ThrowStatement':throw await value(n.argument,e)
    case 'BreakStatement':return {kind:'break'}
    case 'ContinueStatement':return {kind:'continue'}
    case 'IfStatement':return await value(n.test,e)?statement(n.consequent,e):n.alternate?statement(n.alternate,e):undefined
    case 'ForOfStatement':{
     const items=await value(n.right,e);if(!Array.isArray(items)&&typeof items!=='string')throw Error('readOnly for-of requires an array or string')
     for(const item of items){const local=env(e);if(n.left.type==='VariableDeclaration')local.values[n.left.declarations[0].id.name]=item;else write(e,n.left.name,item);const r=await statement(n.body,local);if(r?.kind==='return')return r;if(r?.kind==='break')break}return
    }
    case 'ForStatement':case 'WhileStatement':{const local=env(e);if(n.init){if(n.init.type==='VariableDeclaration')await statement(n.init,local);else await value(n.init,local)}while(!n.test||await value(n.test,local)){const r=await statement(n.body,local);if(r?.kind==='return')return r;if(r?.kind==='break')break;if(n.update)await value(n.update,local)}return}
    default:throw Error('Unsupported readOnly statement: '+n.type)
   }
  }
  async function block(nodes,e){for(const n of nodes){const r=await statement(n,e);if(r)return r}}
  const result=(await block(program.body,env(root)))?.value
  budget.string(measure(result))
  return result
 }
 scope.DshFigmaReadonly={execute}
})(globalThis)
