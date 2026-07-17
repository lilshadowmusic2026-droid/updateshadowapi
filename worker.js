// GridQuest API — Cloudflare Workers AI Edition
// Real LLM inference via env.AI (Cloudflare Workers AI binding)
// Endpoints: /v1/scrape, /v1/transform, /v1/extract, /v1/relay,
//            /v1/classify, /v1/validate, /v1/chat, /v1/summarize

const MODEL = '@cf/meta/llama-3-8b-instruct';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: CORS });
}
function err(msg, status = 400) {
  return json({ success: false, error: msg }, status);
}
function auth(request) {
  const key = (request.headers.get('Authorization') || '').replace('Bearer ', '').trim();
  if (!key) return { ok: false, reason: 'Missing Authorization header. Use: Bearer YOUR_API_KEY' };
  if (!key.startsWith('GQ-')) return { ok: false, reason: 'Invalid API key format. Keys begin with GQ-' };
  return { ok: true, key };
}

async function llmChat(env, system, user, maxTokens = 512) {
  const res = await env.AI.run(MODEL, {
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: maxTokens,
  });
  return (res.response || '').trim();
}
async function llmComplete(env, prompt, maxTokens = 512) {
  const res = await env.AI.run(MODEL, { prompt, max_tokens: maxTokens });
  return (res.response || '').trim();
}

async function handleScrape(body, env) {
  const { url, format = 'text' } = body;
  if (!url) return err('Missing field: url');
  let target; try { target = new URL(url); } catch { return err('Invalid URL'); }
  const res = await fetch(target.toString(), { headers: { 'User-Agent': 'GridQuestBot/2.0' }, redirect: 'follow' });
  if (!res.ok) return err(`Target returned HTTP ${res.status}`, 502);
  const html = await res.text();
  const strip = h => h.replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
  let output = html;
  if (format === 'text' || format === 'summary') output = strip(html);
  else if (format === 'markdown') {
    output = html.replace(/<h([1-6])[^>]*>(.*?)<\/h\1>/gi,(_,l,t)=>'#'.repeat(+l)+' '+t.replace(/<[^>]+>/g,'')+"\n")
      .replace(/<a[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>/gi,'[$2]($1)').replace(/<strong[^>]*>(.*?)<\/strong>/gi,'**$1**')
      .replace(/<[^>]+>/g,'').replace(/\s+\n/g,"\n").trim();
  }
  if (format === 'summary') {
    const summary = await llmChat(env,'You are a precise web content summarizer. Return a concise summary in 3-5 bullet points. No preamble.',`Summarize:\n\n${output.slice(0,4000)}`);
    return json({ success:true, url:target.toString(), format, summary, raw_char_count:output.length });
  }
  return json({ success:true, url:target.toString(), format, char_count:output.length, content:output });
}

async function handleTransform(body, env) {
  const { data, operations = [] } = body;
  if (data === undefined) return err('Missing field: data');
  let result = JSON.parse(JSON.stringify(data));
  for (const op of operations) {
    switch (op.op) {
      case 'pick': result=Array.isArray(result)?result.map(i=>Object.fromEntries(op.keys.map(k=>[k,i[k]]))):Object.fromEntries(op.keys.map(k=>[k,result[k]])); break;
      case 'rename': { const ren=o=>{const x={...o};for(const[f,t]of Object.entries(op.map||{})){if(f in x){x[t]=x[f];delete x[f];}}return x;};result=Array.isArray(result)?result.map(ren):ren(result);break;}
      case 'filter': if(Array.isArray(result))result=result.filter(i=>i[op.key]===op.value);break;
      case 'sort': if(Array.isArray(result))result=result.sort((a,b)=>op.order==='desc'?(b[op.key]>a[op.key]?1:-1):(a[op.key]>b[op.key]?1:-1));break;
      case 'flatten': if(Array.isArray(result))result=result.flat(op.depth||1);break;
      case 'llm_map': {
async function handleRelay(body) {
  const {payload,endpoints=[],mode='fanout'}=body;
  if(!endpoints.length)return err('Missing field: endpoints');
  if(endpoints.length>10)return err('Max 10 endpoints per call');
  const callOne=async ep=>{
    const start=Date.now();
    try{
      const res=await fetch(ep.url,{method:ep.method||'POST',headers:{'Content-Type':'application/json',...(ep.headers||{})},body:JSON.stringify(payload)});
      return{url:ep.url,status:res.status,ok:res.ok,ms:Date.now()-start};
    }catch(e){return{url:ep.url,status:0,ok:false,error:e.message,ms:Date.now()-start};}
  };
  let results;
  if(mode==='fanout'){
    results=(await Promise.allSettled(endpoints.map(callOne))).map(s=>s.status==='fulfilled'?s.value:{error:s.reason});
  }else{results=[];for(const ep of endpoints)results.push(await callOne(ep));}
  return json({success:true,mode,total:endpoints.length,succeeded:results.filter(r=>r.ok).length,results});
}
async function handleClassify(body,env){
  const{text,labels,mode='llm'}=body;
  if(!text)return err('Missing field: text');
  if(mode==='llm'||(!labels&&mode!=='sentiment'&&mode!=='intent')){
    const labelList=labels?.length?`Classify into EXACTLY one of these labels: ${labels.join(', ')}.`:'Classify the overall sentiment or intent.';
    const raw=await llmChat(env,`You are a text classification engine. ${labelList} Respond ONLY with JSON: {"label":"...","confidence":0.95,"reasoning":"one sentence"}`,text.slice(0,2000));
    try{const parsed=JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0]||raw);return json({success:true,mode:'llm',model:MODEL,...parsed});}
    catch{return json({success:true,mode:'llm',model:MODEL,label:raw,confidence:null,raw});}
  }
  const t=text.toLowerCase();
  if(mode==='sentiment'){
    const pos=['great','good','love','excellent','amazing','happy','thank','best','awesome','fantastic'].filter(w=>t.includes(w)).length;
    const neg=['bad','worst','hate','terrible','awful','poor','disappointed','broken','fail','error'].filter(w=>t.includes(w)).length;
    return json({success:true,mode:'keyword',result:pos>neg?'positive':neg>pos?'negative':'neutral',confidence:+(Math.min(.99,.5+Math.abs(pos-neg)*.1)).toFixed(2)});
  }
  if(mode==='intent'){
    const intents={question:/\?|what|how|why|when|where|who/i,command:/^(do|make|create|build|run|start|stop|delete)/i,complaint:/not working|broken|fails|error|problem|bug/i,purchase:/buy|purchase|order|checkout|subscribe/i};
    const matched=Object.entries(intents).filter(([,re])=>re.test(text)).map(([k])=>k);
    return json({success:true,mode:'keyword',result:matched[0]||'general',all_matched:matched});
  }
  if(mode==='custom'&&labels?.length){
    const tokens=new Set(t.split(/\W+/));
    const scored=labels.map(l=>({label:l,score:+(l.toLowerCase().split(/\W+/).filter(w=>tokens.has(w)).length/Math.max(l.split(/\W+/).length,1)).toFixed(2)})).sort((a,b)=>b.score-a.score);
    return json({success:true,mode:'keyword',result:scored[0].label,confidence:scored[0].score,scores:scored});
  }
  return err(`Unknown mode: ${mode}. Supported: llm, sentiment, intent, custom`);
}
async function handleValidate(body){
  const{data,schema}=body;
  if(!schema)return err('Missing field: schema');
  const errors=[];
  function validate(val,s,path='root'){
    if(s.type){const actual=Array.isArray(val)?'array':typeof val;if(s.type==='array'&&!Array.isArray(val))errors.push(`${path}: expected array, got ${actual}`);else if(s.type!=='array'&&actual!==s.type)errors.push(`${path}: expected ${s.type}, got ${actual}`);}
    if(s.required&&typeof val==='object'&&!Array.isArray(val))for(const req of s.required)if(!(req in val))errors.push(`${path}: missing required field "${req}"`);
    if(s.properties&&typeof val==='object')for(const[k,sub]of Object.entries(s.properties))if(k in val)validate(val[k],sub,`${path}.${k}`);
    if(s.minLength&&typeof val==='string'&&val.length<s.minLength)errors.push(`${path}: too short`);
    if(s.minimum!==undefined&&typeof val==='number'&&val<s.minimum)errors.push(`${path}: ${val} < minimum ${s.minimum}`);
    if(s.maximum!==undefined&&typeof val==='number'&&val>s.maximum)errors.push(`${path}: ${val} > maximum ${s.maximum}`);
    if(s.enum&&!s.enum.includes(val))errors.push(`${path}: not in enum [${s.enum.join(', ')}]`);
    if(s.items&&Array.isArray(val))val.forEach((item,i)=>validate(item,s.items,`${path}[${i}]`));
  }
  validate(data,schema);
  return json({success:true,valid:errors.length===0,error_count:errors.length,errors});
}
async function handleChat(body,env){
  const{messages,system,max_tokens=1024,model=MODEL}=body;
  if(!messages?.length)return err('Missing field: messages (array of {role, content})');
  const fullMessages=[];
  if(system)fullMessages.push({role:'system',content:system});
  for(const m of messages){
    if(!m.role||!m.content)return err('Each message must have role and content fields');
    if(!['system','user','assistant'].includes(m.role))return err(`Invalid role: ${m.role}`);
    fullMessages.push(m);
  }
  const result=await env.AI.run(model,{messages:fullMessages,max_tokens});
  return json({success:true,model,message:{role:'assistant',content:(result.response||'').trim()},usage:result.usage||null});
}
async function handleSummarize(body,env){
  const{text,style='bullets',max_words=150}=body;
  if(!text)return err('Missing field: text');
  const styleInstructions={
    bullets:`Return a bullet-point summary (prefix). Max ${max_words} words total.`,
    paragraph:`Return a single clear paragraph. Max ${max_words} words.`,
    tldr:`Return a single sentence TL;DR. Max 30 words.`,
    executive:`Return an executive summary with: 1 sentence overview, 3 key points, 1 recommended action. Use plain text.`,
  };
  const instruction=styleInstructions[style];
  if(!instruction)return err(`Unknown style: ${style}. Supported: bullets, paragraph, tldr, executive`);
  const summary=await llmChat(env,`You are a precise summarization engine. ${instruction} Return ONLY the summary, no preamble.`,text.slice(0,4000));
  return json({success:true,style,model:MODEL,word_count:summary.split(/\s+/).length,summary});
}
export default {
  async fetch(request,env){
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:CORS});
    const path=new URL(request.url).pathname;
    if(path==='/'||path==='/health'){
      return json({name:'GridQuest API',version:'2.0.0',status:'operational',ai_model:MODEL,
        endpoints:{'/v1/scrape':'Scrape & extract web content','/v1/transform':'Reshape/filter/map JSON',
          '/v1/extract':'Regex + LLM field extraction','/v1/relay':'Fan-out or sequential webhook relay',
          '/v1/classify':'LLM-powered text classification','/v1/validate':'JSON Schema validation',
          '/v1/chat':'Agent-to-agent LLM chat (OpenAI format)','/v1/summarize':'LLM text summarization'},
        free_key:'GQ-FREE-TIER-DEMO-KEY-2026',docs:'https://gridquestx402.website'});
    }
    if(!path.startsWith('/v1/'))return err('Not found',404);
    const a=auth(request);
    if(!a.ok)return err(a.reason,401);
    if(request.method!=='POST')return err('All /v1/ endpoints require POST',405);
    let body;
    try{body=await request.json();}catch{return err('Invalid JSON body');}
    if(!env.AI&&['/v1/chat','/v1/summarize','/v1/classify'].includes(path)){
      return err('Cloudflare AI binding (env.AI) not configured. Add [ai] binding in wrangler.toml.',503);
    }
    switch(path){
      case '/v1/scrape':    return handleScrape(body,env);
      case '/v1/transform': return handleTransform(body,env);
      case '/v1/extract':   return handleExtract(body,env);
      case '/v1/relay':     return handleRelay(body);
      case '/v1/classify':  return handleClassify(body,env);
      case '/v1/validate':  return handleValidate(body);
      case '/v1/chat':      return handleChat(body,env);
      case '/v1/summarize': return handleSummarize(body,env);
      default:              return err(`Unknown endpoint: ${path}`,404);
    }
  },
};
        if(!op.instruction)return err('llm_map requires an instruction field');
        const mapped=[];
        for(const item of(Array.isArray(result)?result:[result])){
          const raw=await llmComplete(env,`${op.instruction}\n\nInput:\n${JSON.stringify(item)}\n\nReturn only valid JSON.`,256);
          try{mapped.push(JSON.parse(raw));}catch{mapped.push({_raw:raw,_original:item});}
        }
        result=Array.isArray(result)?mapped:mapped[0];break;
      }
      default: return err(`Unknown op: ${op.op}`);
    }
  }
  return json({ success:true, operations_applied:operations.length, result });
}
