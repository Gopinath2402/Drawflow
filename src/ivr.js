/* =========================================================================
   IVR add-on for Drawflow.

     const editor = new Drawflow(el); editor.start();
     const ivr = DrawflowIVR.init(editor, {palette, nameInput, onSave});
     ivr.importIvr(payload);

   One editor per page: node HTML calls back through DrawflowIVR.h.
   ========================================================================= */
(function(global){
// Listeners that need the editor; registered by init().
const binds=[];
function onInit(fn){binds.push(fn);}

/* =========================================================================
   CONSTANTS
   ========================================================================= */
const POOL = ['1','2','3','4','5','6','7','8','9','0','*','#'];
// Defaults; init({limits}) can change them. MAX_KEYS can't exceed the 12 keys in POOL.
let MAX_KEYS = 12, MAX_LEVELS = 5, MAX_MSG = 1000, MAX_NAME = 100, PHONE_MIN = 7, PHONE_MAX = 15;
// Node labels truncate past this, with the full text in a tooltip.
const MAX_LABEL = 30;
// Two different strings in the product: the menu row shows the first, while
// the handler dialog re-fills the second whenever the name is left empty.
const HANDLER_DEFAULT_NAME = 'Default Action Handler';
const HANDLER_PREFILL_NAME = 'Default Call Handler';
// Stand-in for frmRegex.multiLan — replace with the shared pattern from
// mixins/utils/validator.js before this leaves POC status.
const RX_MULTILAN = /[^\p{L}\p{M}0-9.\-\\_\s+@#*'"!:,?()&\/%]/u;
const RX_AUDIONAME = /^[A-Za-z0-9\-_.*'#+ ]{1,1000}$/;
// The number this IVR is attached to. Drives the "no Indian destination" rule.
let NUMBER_COUNTRY = 'US';

const AUDIO_LIB = [
  {id:'aud_001', name:'welcome_greeting.mp3'},
  {id:'aud_002', name:'sales_menu.mp3'},
  {id:'aud_003', name:'support_menu.mp3'},
  {id:'aud_004', name:'after_hours.mp3'},
  {id:'aud_005', name:'voicemail_prompt.mp3'},
  {id:'aud_006', name:'goodbye.mp3'}
];
const LANGS = ['en-US','en-GB','en-AU','en-IN','es-ES','es-MX','fr-FR','de-DE','it-IT','pt-BR','nl-NL','sv-SE','da-DK','pl-PL','ja-JP','ko-KR','zh-CN'];
const VOICES = [{v:'2',n:'Female'},{v:'1',n:'Male'}];
const AGENTS = [
  {id:'ag_01', name:'Alex Morgan', type:'agent'},
  {id:'ag_02', name:'Priya Nair', type:'agent'},
  {id:'ag_03', name:'Sam Okafor', type:'agent'},
  {id:'gr_01', name:'Sales Queue', type:'group'},
  {id:'gr_02', name:'Support Queue', type:'group'}
];
const TRUNKS = [{id:'tr_01',name:'Primary trunk'},{id:'tr_02',name:'Backup trunk'}];

// A Play IVR key wires straight to the next menu. An optional Message node
// from the palette can still sit in front of a menu. Agent, queue, extension and SIP trunk still carry a welcome on the
// node itself. Their Not answered port is left unwired; the user connects
// it to a handler action from the palette.
const HAS_WELCOME = ['agent','queue','extension','siptrunk'];
const HAS_HANDLER = ['agent','queue','extension','siptrunk'];
// First hop off Not answered. A nested agent/queue may only go to voicemail
// or hangup — the same fallback the product offers after a sub-agent.
const NA_FIRST = ['voicemail','hangup','agent','queue','forward','siptrunk'];
const NA_NESTED = ['voicemail','hangup'];
const NA_ENDS = ['voicemail','hangup'];

function newMsg(text){return{mode:'text',text:text||'',file:'',lang:'en-US',voice:'2'}}
function newHandler(){return{name:HANDLER_DEFAULT_NAME,action:'voicemail',msg:newMsg('Please leave a message after the tone.'),fwd:'',subId:'',subType:'',subFallback:'voicemail',trunkId:''}}

// IVR-level settings: what the caller hears on a wrong key or on no key at
// all, plus the handler that answers both. In the product these live in the
// Incoming IVR section of the number configuration page, not in this editor.
const ivrCfg = {
  invalid: newMsg('Sorry, that is not a valid option.'),
  noinput: newMsg('Sorry, I did not get your selection.'),
  handler: newHandler()
};

// Incoming call is always on the canvas and cannot be deleted.
const FIXED = ['entry'];
const DEFAULT_GREETING = 'Thank you for calling Acme Corp. Please listen to the following options.';
const PHONE_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.6a1 1 0 0 1-.25 1z"/></svg>';

/* =========================================================================
   EDITOR SETUP
   ========================================================================= */
let cv = null, editor = null, uiRoot = null, nameInput = null, ivrNameVal = '', saveHook = null;
let panelHook = null, panelCleanup = null, getAgentsHook = null, dataSources = null, pickCleanup = null;
const store = {};
const FIX = {}; // ids of the nodes that always exist

const META = {
  dtmf:      {cls:'menu dtmf',     i:1,o:0,badge:'#',      color:'var(--ivr-accent-ink)',title:'DTMF Menu',        action:'ivr'},
  message:   {cls:'pass message',  i:1,o:1,badge:'&#9834;',color:'var(--zv-primary-font-light)',title:'Message',          action:'message',         sub:'Played before the next action'},
  agent:     {cls:'leaf agent',    i:1,o:1,badge:'&#8594;',color:'var(--ivr-teal-ink)',title:'Agent',            action:'agent',           sub:'Agent routing'},
  queue:     {cls:'leaf queue',    i:1,o:1,badge:'&#8594;',color:'var(--ivr-teal-ink)',title:'Queue',            action:'agent',           sub:'Queue routing'},
  extension: {cls:'leaf extension',i:1,o:1,badge:'#',      color:'var(--ivr-teal-ink)',title:'Extension',        action:'extension',       sub:'Dial by extension'},
  forward:   {cls:'leaf forward',  i:1,o:0,badge:'&#8594;',color:'var(--ivr-teal-ink)',title:'Forward Number',   action:'forwardnumber',   sub:'External number'},
  siptrunk:  {cls:'leaf siptrunk', i:1,o:1,badge:'&#8644;',color:'var(--ivr-teal-ink)',title:'Elastic SIP Trunk',action:'elasticsiptrunk', sub:'Elastic SIP'},
  voicemail: {cls:'leaf voicemail',i:1,o:0,badge:'&#9993;',color:'var(--ivr-orange-ink)',title:'Voicemail',        action:'voicemail',       sub:'Leave a message'},
  hangup:    {cls:'leaf hangup',   i:1,o:0,badge:'&#9742;',color:'var(--ivr-orange-ink)',title:'Hangup',           action:'hangup',          sub:'End the call'},
  gotoprev:  {cls:'nav gotoprev',  i:1,o:0,badge:'&#8617;',color:'var(--ivr-yellow-ink)',title:'Go to Previous',   action:'gotoprev',        sub:'Previous menu'},
  gotomain:  {cls:'nav gotomain',  i:1,o:0,badge:'&#8617;',color:'var(--ivr-yellow-ink)',title:'Go to Main',       action:'gotomain',        sub:'Root menu'},
  repeat:    {cls:'nav repeat',    i:1,o:0,badge:'&#8635;',color:'var(--ivr-yellow-ink)',title:'Repeat Menu',      action:'repeatcurrentmenu',sub:'Replays this menu'},
  handler:   {cls:'leaf handler',  i:1,o:0,badge:'&#8618;',color:'var(--ivr-orange-ink)',title:'Call action handler'},
  entry:     {cls:'start entry',   i:0,o:1,badge:PHONE_SVG,color:'var(--zv-secondary)',title:'Incoming call',    tag:'entry'},
  invalid:   {cls:'fixmsg invalid',i:1,o:0,badge:'&#10005;',color:'var(--ivr-orange-ink)',title:'Invalid Selection',tag:'wrong key'},
  noinput:   {cls:'fixmsg noinput',i:1,o:0,badge:'&#8943;',color:'var(--ivr-orange-ink)',title:'No Selection',     tag:'no key'}
};
// Action list on a key, in the product's order. Enable/disable is decided by
// actionOff(): Go to Prev / Go to Main stay off on the root, Play IVR stays
// off at the depth cap, and each nav action can be used only once per menu.
const ACTIONS = [
  {type:'dtmf',      label:'Play IVR'},
  {type:'agent',     label:'Call an Agent'},
  {type:'queue',     label:'Call a Queue'},
  {type:'forward',   label:'Forward To'},
  {type:'extension', label:'Call an Extension'},
  {type:'repeat',    label:'Repeat Current Menu'},
  {type:'siptrunk',  label:'External SIP URI'},
  {type:'hangup',    label:'Hangup'},
  {type:'gotoprev',  label:'Go to Prev'},
  {type:'gotomain',  label:'Go to Main Menu'}
];
const NAV_ONCE = ['repeat','gotoprev','gotomain'];

function blankStore(type){
  if(type==='entry')return{name:'Incoming call',wel:newMsg(DEFAULT_GREETING)};
  if(type==='invalid'||type==='noinput')return{name:META[type].title,ref:type};
  if(type==='handler')return{owner:null};
  const s = {name:META[type].title, wel:newMsg('')};
  if(type==='dtmf'){s.menuMode='text';s.menuFile='';s.keyData=[];}
  if(type==='agent'){s.agentId='';}
  if(type==='queue'){s.queueId='';}
  if(type==='extension'){s.digits=3;}
  if(type==='forward'){s.fwd='';}
  if(type==='siptrunk'){s.trunkId='';}
  if(type==='voicemail')s.msg=newMsg('Please leave a message after the tone.');
  if(type==='hangup')s.msg=newMsg('');
  return s;
}

/* =========================================================================
   GRAPH HELPERS
   ========================================================================= */
function graph(){return editor.drawflow.drawflow.Home.data}
function typeOf(id){return graph()[id]?.name}
function parentOf(id){return graph()[id]?.inputs?.input_1?.connections?.[0]?.node ?? null}
function targetOf(id,idx){return graph()[id]?.outputs?.['output_'+(idx+1)]?.connections?.[0]?.node ?? null}
function childrenOf(id){
  const n=graph()[id];if(!n)return[];
  const out=[];Object.keys(n.outputs||{}).forEach(oc=>n.outputs[oc].connections.forEach(c=>out.push(c.node)));
  return out;
}
// Level 1 is the root menu. Mirrors the spec's index length: root index is "0"
// and every nested Play IVR appends its key, so level N has an N-character index.
function levelOf(id){
  let lvl=1,cur=parentOf(id),guard=0;
  while(cur&&guard++<50){if(typeOf(cur)==='dtmf')lvl++;cur=parentOf(cur);}
  return lvl;
}
// The main menu is whatever Incoming call leads to, stepping over a Message
// node. If Incoming call is unwired, the first parentless DTMF is used.
function rootMenu(){
  let t=FIX.entry?targetOf(FIX.entry,0):null;
  while(t&&typeOf(t)==='message')t=targetOf(t,0);
  if(t&&typeOf(t)==='dtmf')return t;
  return Object.keys(graph()).find(id=>typeOf(id)==='dtmf'&&!menuParent(id))||null;
}
// The nearest DTMF menu above a node, stepping over Message and Incoming call.
function menuParent(id){
  let cur=parentOf(id),guard=0;
  while(cur&&typeOf(cur)!=='dtmf'&&guard++<10)cur=parentOf(cur);
  return cur||null;
}
// What the key's action dropdown should show. A Message node in front of the
// next menu is still Play IVR.
function wiredAction(nodeId){
  if(!nodeId)return '';
  if(typeOf(nodeId)==='message'){
    const next=targetOf(nodeId,0);
    return next?wiredAction(next):'';
  }
  return typeOf(nodeId);
}
function usedKeys(id){return(store[id]?.keyData||[]).map(d=>d.key)}
function nextKey(id){return POOL.find(k=>!usedKeys(id).includes(k))}
function menuHasAction(menuId,type,exceptIdx){
  const kd=store[menuId]?.keyData||[];
  return kd.some((_,i)=>i!==exceptIdx&&wiredAction(targetOf(menuId,i))===type);
}
// Same rules the product uses on the key action dropdown.
function actionOff(type,menuId,keyIdx){
  if(wiredAction(targetOf(menuId,keyIdx))===type)return false;
  if(type==='dtmf'&&levelOf(menuId)+1>MAX_LEVELS)return true;
  if((type==='gotoprev'||type==='gotomain')&&!menuParent(menuId))return true;
  if(NAV_ONCE.includes(type)&&menuHasAction(menuId,type,keyIdx))return true;
  return false;
}
function actionOffReason(type,menuId,keyIdx){
  if(type==='dtmf'&&levelOf(menuId)+1>MAX_LEVELS)
    return t('maxLevels',{max:MAX_LEVELS});
  if((type==='gotoprev'||type==='gotomain')&&!menuParent(menuId))
    return t('navOnRoot');
  if(NAV_ONCE.includes(type)&&menuHasAction(menuId,type,keyIdx))
    return t('navOnce',{label:ACTIONS.find(a=>a.type===type)?.label||type});
  return t('actionUnavailable');
}

/* =========================================================================
   NODES
   ========================================================================= */
const KEBAB_HTML=`<button type="button" class="kebab" aria-haspopup="menu" aria-expanded="false" aria-label="Node options" onclick="DrawflowIVR.h.showKebab(event)"><span aria-hidden="true">&#8942;</span></button>`;
function nodeHtml(type){
  const m=META[type];
  if(type==='dtmf') return `<div class="nd menu"><div class="hd"><span class="ic" style="color:${m.color}" aria-hidden="true">${m.badge}</span><b class="tt">${m.title}</b><span class="lv"></span><button type="button" class="mtg" onclick="DrawflowIVR.h.toggleBranch(event)"></button>${KEBAB_HTML}</div><div class="rows"></div><div class="ft" role="button" tabindex="0" onclick="DrawflowIVR.h.ftAddKey(event)">+ add key</div><div class="fbfoot"><div class="fl">If the caller</div><div class="row" role="button" tabindex="0" onclick="DrawflowIVR.h.openFixFromMenu(event,'invalid')">presses a wrong key</div><div class="row" role="button" tabindex="0" onclick="DrawflowIVR.h.openFixFromMenu(event,'noinput')">presses nothing</div></div></div>`;
  if(type==='entry'){
    return `<div class="nd card"><div class="hd"><span class="eic" style="color:${m.color};background:var(--zv-blue-lighter)" aria-hidden="true">${m.badge}</span><b class="tt">${m.title}</b><span class="etag">${m.tag}</span></div><div class="prev"></div></div>`;
  }
  if(type==='invalid'||type==='noinput'){
    return `<div class="nd card"><div class="hd"><span class="eic" style="color:${m.color};background:var(--zv-orange-light)" aria-hidden="true">${m.badge}</span><b class="tt">${m.title}</b><span class="etag">${m.tag}</span></div><div class="prev"></div></div>`;
  }
  if(type==='handler')
    return `<div class="nd leaf"><div class="hd"><span class="ic" style="color:${m.color}" aria-hidden="true">${m.badge}</span><b class="tt">${HANDLER_DEFAULT_NAME}</b>${KEBAB_HTML}</div><div class="sub"></div></div>`;
  const w=type==='message'?'message':['gotoprev','gotomain','repeat'].includes(type)?'nav':'leaf';
  const na=HAS_HANDLER.includes(type)?`<div class="na">Not answered</div>`:'';
  return `<div class="nd ${w}"><div class="hd"><span class="ic" style="color:${m.color}" aria-hidden="true">${m.badge}</span><b class="tt">${m.title}</b>${KEBAB_HTML}</div><div class="sub">${m.sub||''}</div>${na}</div>`;
}
// Nodes take keyboard focus and are announced by their name and type.
function a11yNode(id){
  const el=document.getElementById('node-'+id),m=META[typeOf(id)];if(!el||!m)return;
  const name=(el.querySelector('.tt')?.textContent||'').trim()||m.title;
  const label=name===m.title?m.title:name+', '+m.title;
  el.tabIndex=0;el.setAttribute('role','group');el.setAttribute('aria-label',label);
  const kb=el.querySelector('.kebab');if(kb)kb.setAttribute('aria-label','Options for '+name);
}
function a11yNodes(){Object.keys(graph()).forEach(a11yNode);}
function isNaSource(id){return HAS_HANDLER.includes(typeOf(id));}
function isHandlerTarget(id){const p=parentOf(id);return !!(p&&isNaSource(p));}
function allowedNa(src){
  if(isHandlerTarget(src))
    return ['agent','queue','siptrunk'].includes(typeOf(src))?NA_NESTED:[];
  if(typeOf(src)==='extension')return ['voicemail','hangup','forward','siptrunk'];
  return NA_FIRST;
}
function naReject(src,dst){
  const allowed=allowedNa(src),dt=typeOf(dst);
  if(!allowed.length)return t('naNoMore');
  if(!allowed.includes(dt)){
    if(isHandlerTarget(src))return t('naOnlyEnd');
    if(typeOf(src)==='extension')return t('naExtension');
    return t('naAllowed');
  }
  return null;
}
let wiringInternally=false;
function wireInternal(a,b,oc,ic){
  wiringInternally=true;
  try{editor.addConnection(a,b,oc,ic);}finally{wiringInternally=false;}
}
function addNode(type,x,y){
  const m=META[type],isMenu=type==='dtmf';
  const id=editor.addNode(type,m.i,isMenu?0:m.o,x,y,m.cls,{actionType:type},nodeHtml(type));
  store[id]=blankStore(type);
  if(isMenu){renderRows(id);attachMenuFixes(id);tryAddKey(id,'1');placeMenuFixes(id);}
  if(type==='entry'||type==='invalid'||type==='noinput')renderCard(id);
  if(type==='voicemail'||type==='hangup'||type==='message'||HAS_WELCOME.includes(type))renderPrompt(id);
  if(HAS_HANDLER.includes(type))renderNa(id);
  a11yNode(id);
  return id;
}
// `owner` is the routing node, or '__ivr' for the invalid / no-key fallback.
function addHandlerNode(owner,x,y){
  const m=META.handler;
  const hid=editor.addNode('handler',1,0,x,y,m.cls,{actionType:'handler'},nodeHtml('handler'));
  store[hid]={owner};
  if(owner!=='__ivr')wireInternal(owner,hid,'output_1','input_1');
  renderHandlerNode(hid);markFallbackWires();a11yNode(hid);
  return hid;
}
function renderRows(id){
  const wrap=document.querySelector('#node-'+id+' .rows');if(!wrap)return;
  const kd=store[id].keyData;
  wrap.innerHTML=kd.map((d,i)=>{
    const wired=!!targetOf(id,i);
    const l=d.name||('Key '+d.key);
    const cut=l.length>MAX_LABEL;const s=cut?l.slice(0,MAX_LABEL)+'…':l;
    const tip=wired?` title="${escapeHtml(l)}"`:'';
    const col=wired&&isCollapsed(id,i);
    const chev=wired?`<button type="button" class="ktg${col?' on':''}" aria-expanded="${!col}" aria-label="${col?'Expand':'Collapse'} key ${escapeHtml(d.key)} branch" title="${col?'Show '+subtreeIds(targetOf(id,i)).length+' hidden node(s) under':'Hide the nodes under'} key ${escapeHtml(d.key)}" onclick="DrawflowIVR.h.toggleBranch(event,${id},${i})">${foldIcon(col)}</button>`:'';
    return`<div class="row${wired?'':' nowire'}"${tip}><span class="kk">${d.key}</span><span class="kl"${tip}>${wired?escapeHtml(s):'no action'}</span>${chev}</div>`;
  }).join('');
  const lv=document.querySelector('#node-'+id+' .lv');if(lv)lv.textContent='L'+levelOf(id);
  updateMenuToggle(id);
  positionPorts(id);editor.updateConnectionNodes('node-'+id);
}
function refreshAllRows(){
  Object.keys(graph()).forEach(id=>{
    if(typeOf(id)==='dtmf')renderRows(id);
    if(isNaSource(id))renderNa(id);
  });
  refreshPalette();
  applyCollapse();
  a11yNodes();
}
function renderNa(id){
  const el=document.querySelector('#node-'+id+' .na');if(!el)return;
  const wired=!!targetOf(id,0);
  el.classList.toggle('nowire',!wired);
  el.textContent=wired?'Not answered':'Not answered — connect';
}
// The palette follows the key action dropdown. Go to Previous and Go to Main
// can't be used on the main menu, so they stay disabled until a nested menu
// exists. Repeat is allowed on every menu, including the root.
function refreshPalette(){
  const nested=Object.keys(graph()).some(id=>typeOf(id)==='dtmf'&&menuParent(id));
  ['gotoprev','gotomain'].forEach(t=>{
    document.querySelectorAll(`.palette .drag[data-node="${t}"]:not([data-locked])`).forEach(el=>{
      el.classList.toggle('off',!nested);
      el.setAttribute('aria-disabled',String(!nested));
      el.title=nested?(el.dataset.tip||''):'Needs a nested menu. Not available on the main menu.';
    });
  });
}
function outCount(id){return Object.keys(graph()[id]?.outputs||{}).length;}
function isFixPort(menuId,oc){
  const i=parseInt(String(oc).split('_')[1],10);
  return typeOf(menuId)==='dtmf'&&i>(store[menuId]?.keyData||[]).length;
}
function stripFixPorts(id){
  const keys=(store[id]?.keyData||[]).length;
  while(outCount(id)>keys){
    const oc='output_'+outCount(id);
    const conns=[...(graph()[id].outputs[oc]?.connections||[])];
    conns.forEach(c=>{
      wiringInternally=true;
      try{editor.removeSingleConnection(id,c.node,oc,c.output);}finally{wiringInternally=false;}
    });
    editor.removeNodeOutput(id,oc);
  }
}
function addFixPorts(id){
  const s=store[id];
  editor.addNodeOutput(id);editor.addNodeOutput(id);
  const k=s.keyData.length;
  wiringInternally=true;
  try{
    if(s.invalidId&&graph()[s.invalidId])editor.addConnection(id,s.invalidId,'output_'+(k+1),'input_1');
    if(s.noinputId&&graph()[s.noinputId])editor.addConnection(id,s.noinputId,'output_'+(k+2),'input_1');
  }finally{wiringInternally=false;}
}
// Every DTMF menu carries Invalid Selection and No Selection as child nodes.
function attachMenuFixes(id){
  const n=graph()[id],s=store[id];if(!n||!s)return;
  const x=n.pos_x+280,y=n.pos_y+120;
  if(!s.invalidId||!graph()[s.invalidId]){
    s.invalidId=addNode('invalid',x,y);
    store[s.invalidId].owner=id;
  }
  if(!s.noinputId||!graph()[s.noinputId]){
    s.noinputId=addNode('noinput',x,y+100);
    store[s.noinputId].owner=id;
  }
  stripFixPorts(id);addFixPorts(id);renderRows(id);
  renderCard(s.invalidId);renderCard(s.noinputId);markFallbackWires();
}
function msgPreview(m){
  if(m.mode==='audio')return m.file?'Audio: '+(AUDIO_LIB.find(a=>a.id===m.file)?.name||m.file):'No audio selected';
  return m.text||'No message';
}
function welPreview(m){
  if(!m)return '';
  if(m.mode==='audio')return m.file?(AUDIO_LIB.find(a=>a.id===m.file)?.name||m.file):'';
  return (m.text||'').trim();
}
function renderPrompt(id){
  const el=document.querySelector('#node-'+id+' .sub');
  if(!el||!store[id])return;
  const t=typeOf(id);
  if(HAS_WELCOME.includes(t)||t==='message'){
    const preview=welPreview(store[id].wel);
    if(preview){
      el.textContent=preview;
      el.title=preview;
      el.classList.add('has-wel');
    }else{
      el.textContent=META[t].sub||'';
      el.removeAttribute('title');
      el.classList.remove('has-wel');
    }
  }else{
    const m=store[id].msg;if(!m)return;
    const txt=msgPreview(m);
    el.textContent=txt;el.title=txt;
  }
  if(isNaSource(id)){positionPorts(id);editor.updateConnectionNodes('node-'+id);}
}
function cardMsg(id){return typeOf(id)==='entry'?store[id].wel:ivrCfg[store[id].ref];}
function renderCard(id){
  const el=document.querySelector('#node-'+id+' .prev');
  if(el){
    const t=msgPreview(cardMsg(id));
    el.textContent=t;
    el.title=t;
  }
}
function handlerOfNode(hid){const o=store[hid]?.owner;return o==='__ivr'?ivrCfg.handler:store[o]?.handler;}
function handlerSummary(h){
  if(h.action==='subagent')return 'Sub-agent, then '+(h.subFallback==='hangup'?'hangup':'voicemail');
  return {voicemail:'Voicemail',forward:'Forward To',hangup:'Hangup',siptrunk:'Elastic SIP Trunk'}[h.action]||h.action;
}
function renderHandlerNode(hid){
  const h=handlerOfNode(hid),el=document.getElementById('node-'+hid);if(!h||!el)return;
  el.querySelector('.tt').textContent=h.name||HANDLER_PREFILL_NAME;
  el.querySelector('.sub').textContent=handlerSummary(h);
  a11yNode(hid);
}
// Wires into a handler are drawn dashed: they are the not-answered path.
function markFallbackWires(){
  cv.querySelectorAll('.connection').forEach(c=>{
    const inCls=[...c.classList].find(x=>x.startsWith('node_in_node-'));
    const outCls=[...c.classList].find(x=>x.startsWith('node_out_node-'));
    const inId=inCls?inCls.replace('node_in_node-',''):null;
    const outId=outCls?outCls.replace('node_out_node-',''):null;
    const fb=!!inId&&(typeOf(inId)==='handler'||typeOf(inId)==='invalid'||typeOf(inId)==='noinput'||isNaSource(outId));
    c.classList.toggle('fallback',fb);
  });
}
function yInNode(el,node){
  let y=0,n=el;
  while(n&&n!==node){y+=n.offsetTop;n=n.offsetParent;}
  return y;
}
function positionPorts(id){
  const node=document.getElementById('node-'+id);if(!node)return;
  const outs=[...node.querySelectorAll('.outputs .output')];
  const rows=[...node.querySelectorAll('.rows .row')];
  const frows=[...node.querySelectorAll('.fbfoot .row')];
  const ph=13;
  outs.forEach((o,i)=>{
    o.classList.toggle('fbport',i>=rows.length);
    const target=i<rows.length?rows[i]:frows[i-rows.length];
    if(!target)return;
    o.style.top=(yInNode(target,node)+target.offsetHeight/2-ph/2)+'px';
  });
  const inp=node.querySelector('.inputs .input');
  const hd=node.querySelector('.hd');
  if(inp&&hd)inp.style.top=(yInNode(hd,node)+hd.offsetHeight/2-ph/2)+'px';
  const na=node.querySelector('.na');
  const naOut=node.querySelector('.outputs .output');
  if(na&&naOut)naOut.style.top=(yInNode(na,node)+na.offsetHeight/2-ph/2)+'px';
}
function placeMenuFixes(id){
  const n=graph()[id],s=store[id];if(!n||!s)return;
  const el=document.getElementById('node-'+id);
  const h=el?el.offsetHeight:160;
  const x=n.pos_x+280,y=n.pos_y+Math.max(h-20,80);
  if(s.invalidId)setPos(s.invalidId,x,y);
  if(s.noinputId)setPos(s.noinputId,x,y+100);
}
function openFixFromMenu(e,kind){
  e.stopPropagation();
  const nodeEl=e.target.closest('.drawflow-node');if(!nodeEl)return;
  const id=nodeEl.id.replace('node-','');
  const sid=kind==='invalid'?store[id]?.invalidId:store[id]?.noinputId;
  if(sid)openInsp(sid);
}

/* ---- keys -------------------------------------------------------------- */
// One gate for both add-key paths: the node footer and the inspector button.
function canAddKey(id){
  const s=store[id];if(!s)return false;
  if(levelOf(id)>MAX_LEVELS){toast(t('maxLevels',{max:MAX_LEVELS}),'err');return false;}
  if(s.keyData.length>=MAX_KEYS){toast(t('maxKeys',{max:MAX_KEYS}),'err');return false;}
  if(!nextKey(id)){toast(t('maxKeys',{max:MAX_KEYS}),'err');return false;}
  return true;
}
function addKey(id,key,name){
  const s=store[id];if(!s)return false;
  if(!key)return false;
  const exist=s.keyData.findIndex(d=>d.key===key);
  if(exist>=0){
    if(!s.keyData[exist].name&&!targetOf(id,exist)){s.keyData[exist].name=name||'';renderRows(id);return true;}
    toast('Key already used','err');return false;
  }
  stripFixPorts(id);
  s.keyData.push({key,name:name||'',lang:'en-US',voice:'2'});
  editor.addNodeOutput(id);addFixPorts(id);renderRows(id);
  return true;
}
function tryAddKey(id,key){
  if(!canAddKey(id))return false;
  return addKey(id,key||nextKey(id));
}
// Deleting a key deletes the branch hanging off it, per spec.
function removeKey(id,idx){
  const s=store[id];const d=s?.keyData?.[idx];if(!d)return;
  const t=targetOf(id,idx);
  stripFixPorts(id);
  setCollapsed(id,idx,false);
  s.keyData.splice(idx,1);
  editor.removeNodeOutput(id,'output_'+(idx+1));
  if(t)deleteBranch(t);
  addFixPorts(id);renderRows(id);
}
function deleteBranch(id){
  childrenOf(id).forEach(deleteBranch);
  if(curInspId==id)closeInsp();
  editor.removeNodeId('node-'+id);
  delete store[id];
}
// Picking an action builds the destination node and wires this key to it.
// Changing the action deletes the old branch, matching the product: children
// of the previous action are not kept.
function setKeyAction(menuId,idx,type){
  const cur=targetOf(menuId,idx);
  if(!type){
    if(cur)deleteBranch(cur);
    rebaseDraft(menuId);renderRows(menuId);openInsp(menuId);return;
  }
  if(!META[type]){openInsp(menuId);return;}
  if(cur&&wiredAction(cur)===type)return;
  if(actionOff(type,menuId,idx)){
    toast(actionOffReason(type,menuId,idx),'err');openInsp(menuId);return;
  }
  if(cur)deleteBranch(cur);
  setCollapsed(menuId,idx,false);
  const src=graph()[menuId];
  const nid=addNode(type,src.pos_x+280,src.pos_y+idx*130);
  editor.addConnection(menuId,nid,'output_'+(idx+1),'input_1');
  rebaseDraft(menuId);renderRows(menuId);openInsp(menuId);
}
/* A select for a node's single output (Not answered, or what follows a
   Message or Incoming call), so it can be wired without dragging. */
function nextOff(id,type){
  if(typeOf(id)!=='message')return false;
  if(type==='dtmf')return levelOf(id)>MAX_LEVELS;
  if(NAV_ONCE.includes(type)){const menu=menuParent(id);return !menu||actionOff(type,menu,-1);}
  return false;
}
function nextHtml(id,label,hint,types){
  const cur=targetOf(id,0),curType=cur?typeOf(cur):'';
  const title=t=>ACTIONS.find(a=>a.type===t&&typeOf(id)==='message')?.label||META[t].title;
  let o=`<option value="">Not connected</option>`;
  if(cur&&!types.includes(curType))o+=`<option value="node:${cur}" selected>${escapeHtml(wireLabel(cur))}</option>`;
  o+=types.map(t=>`<option value="${t}"${curType===t?' selected':''}${nextOff(id,t)&&curType!==t?' disabled':''}>${escapeHtml(title(t))}</option>`).join('');
  const free=Object.keys(graph()).filter(n=>n!==String(id)&&!parentOf(n)&&types.includes(typeOf(n)));
  if(free.length)o+=`<optgroup label="Connect an existing node">`+
    free.map(n=>`<option value="node:${n}">${escapeHtml(wireLabel(n))} (${escapeHtml(META[typeOf(n)].title)})</option>`).join('')+`</optgroup>`;
  return `<div class="fieldwrap"><label>${label} <span class="note">${hint}</span></label>`+
    `<select data-field="next" onchange="DrawflowIVR.h.setNext(${id},this.value)">${o}</select></div>`;
}
// The new wire goes through the normal connection rules. If they refuse it,
// the previous wire is put back and a node created for it is removed.
function setNext(id,val){
  const cur=targetOf(id,0);
  const quiet=fn=>{wiringInternally=true;try{fn();}finally{wiringInternally=false;}};
  const done=()=>{rebaseDraft(id);refreshAllRows();markFallbackWires();openInsp(id);};
  if(!val){if(cur)deleteBranch(cur);return done();}
  let nid=null,created=false;
  if(val.startsWith('node:')){nid=val.slice(5);if(!graph()[nid]||String(nid)===String(cur))return done();}
  else{
    if(!META[val]||(cur&&typeOf(cur)===val))return done();
    const src=graph()[id];
    nid=addNode(val,src.pos_x+300,src.pos_y+(isNaSource(id)?90:0));created=true;
  }
  const old=cur?graph()[id].outputs.output_1.connections.map(c=>({node:c.node,ic:c.output})):[];
  quiet(()=>old.forEach(c=>editor.removeSingleConnection(id,c.node,'output_1',c.ic)));
  editor.addConnection(id,nid,'output_1','input_1');
  if(String(targetOf(id,0))===String(nid)){old.forEach(c=>deleteBranch(c.node));}
  else{
    if(created){editor.removeNodeId('node-'+nid);delete store[nid];}
    quiet(()=>old.forEach(c=>editor.addConnection(id,c.node,'output_1',c.ic)));
  }
  done();
}
function setKeyDigit(id,idx,key){
  const s=store[id],d=s.keyData[idx];if(!d)return;
  if(key===d.key)return;
  if(usedKeys(id).includes(key)){toast('Key already used','err');openInsp(id);return;}
  const was=isCollapsed(id,idx);setCollapsed(id,idx,false);
  d.key=key;if(was)setCollapsed(id,idx,true);
  renderRows(id);openInsp(id);
}
function setKeyField(id,idx,field,val){
  const d=store[id]?.keyData?.[idx];if(!d)return;
  d[field]=val;if(field==='name')renderRows(id);
}
function ftAddKey(e){
  e.stopPropagation();
  const nodeEl=e.target.closest('.drawflow-node');if(!nodeEl)return;
  const id=nodeEl.id.replace('node-','');
  if(tryAddKey(id)){inspKeyIdx=store[id].keyData.length-1;rebaseDraft(id);if(curInspId==id)openInsp(id);}
}
function addKeyFromInsp(id){
  const sel=document.getElementById('ivr-newKeySel');if(!sel||!sel.value)return;
  if(tryAddKey(id,sel.value)){inspKeyIdx=store[id].keyData.length-1;rebaseDraft(id);openInsp(id);}
}

/* =========================================================================
   CANVAS INTERACTIONS
   ========================================================================= */
/* click a node to edit it, click bare canvas to close — decided on mouseup so
   dragging a node or panning the canvas is not mistaken for a click */
let downPt=null;
onInit(()=>cv.addEventListener('mousedown',e=>{
  if(e.target.closest('.insp')||e.target.closest('.kpop')){downPt=null;return;}
  downPt={x:e.clientX,y:e.clientY,target:e.target};
}));
onInit(()=>document.addEventListener('mouseup',e=>{
  const d=downPt;downPt=null;if(!d)return;
  if(Math.abs(e.clientX-d.x)>4||Math.abs(e.clientY-d.y)>4)return;
  const t=d.target;
  if(t.closest('.kebab')||t.closest('.mtg')||t.closest('.ktg')||t.closest('.ft')||t.closest('.fbfoot')||t.closest('.helpbtn')||t.closest('.helppop')||t.classList.contains('input')||t.classList.contains('output'))return;
  const nodeEl=t.closest('.drawflow-node');
  if(nodeEl){
    if(t.closest('.sub')||t.closest('.prev'))inspFocusWel=true;
    openInsp(nodeEl.id.replace('node-',''));
  }
  else requestClose();
}));
function drag(e){
  const item=e.target.closest('.drag');
  if(!item||item.classList.contains('off')){e.preventDefault();return;}
  e.dataTransfer.setData('node',item.getAttribute('data-node'));
  e.dataTransfer.setData('nodetitle',item.dataset.nodeTitle||'');
}
function allowDrop(e){e.preventDefault();}
function drop(e){
  e.preventDefault();
  if(!resolveDraft())return;
  closeInsp();
  const type=e.dataTransfer.getData('node');if(!type||!META[type])return;
  const z=editor.zoom,r=editor.precanvas.getBoundingClientRect();
  const id=addNode(type,(e.clientX-r.x)/z,(e.clientY-r.y)/z);
  const title=e.dataTransfer.getData('nodetitle');if(title)setName(id,title);
  autoWireRoot(id,false);
}
// The first menu added goes straight under Incoming call.
function autoWireRoot(id,place){
  if(typeOf(id)!=='dtmf'||parentOf(id))return;
  if(FIX.entry&&targetOf(FIX.entry,0))return;
  if(place){const e=graph()[FIX.entry];setPos(id,e.pos_x+320,e.pos_y);}
  editor.addConnection(FIX.entry,id,'output_1','input_1');
}
/* click a palette item: drop it in view and open its editor right away */
const INSP_W=380;let spawnSeq=0;
function paletteClick(e){
  const item=e.target.closest('.drag');if(!item)return;
  if(item.classList.contains('off')){toast(item.title||'Not available here.','err');return;}
  const type=item.getAttribute('data-node');if(!type||!META[type])return;
  if(!resolveDraft())return;
  const p=spawnPoint();
  const id=addNode(type,p.x,p.y);
  if(item.dataset.nodeTitle)setName(id,item.dataset.nodeTitle);
  autoWireRoot(id,true);
  openInsp(id);
  document.getElementById('ivr-fName')?.focus();
}
// first free slot inside the visible canvas, left of the inspector
function spawnPoint(){
  const W=212,H=110,GAP=24;
  const z=editor.zoom,r=editor.precanvas.getBoundingClientRect(),c=cv.getBoundingClientRect();
  const vx=(c.left-r.x)/z,vy=(c.top-r.y)/z,vw=(c.width-INSP_W)/z,vh=c.height/z;
  const data=graph();
  const boxes=Object.keys(data).map(id=>{const el=document.getElementById('node-'+id);return{x:data[id].pos_x,y:data[id].pos_y,w:el?el.offsetWidth:W,h:el?el.offsetHeight:H};});
  const free=(x,y)=>!boxes.some(b=>x<b.x+b.w+GAP&&x+W+GAP>b.x&&y<b.y+b.h+GAP&&y+H+GAP>b.y);
  const x0=vx+40,y0=vy+40;
  for(let col=0;x0+col*(W+GAP)+W<vx+vw;col++)
    for(let row=0;y0+row*(H+GAP)+H<vy+vh;row++){
      const x=x0+col*(W+GAP),y=y0+row*(H+GAP);
      if(free(x,y))return{x,y};
    }
  const n=spawnSeq++%8;return{x:x0+n*26,y:y0+n*26};
}

/* ---- connection rules -------------------------------------------------- */
onInit(()=>editor.on('connectionCreated',info=>{
  if(wiringInternally){markFallbackWires();return;}
  const src=info.output_id,dst=info.input_id,st=typeOf(src),dt=typeOf(dst);
  const drop=msg=>{editor.removeSingleConnection(info.output_id,info.input_id,info.output_class,info.input_class);toast(msg,'err');};
  if(dt==='handler')return drop(t('wireHandler'));
  if(isNaSource(src)){
    const msg=naReject(src,dst);
    if(msg)return drop(msg);
    if(wouldLoop(src,dst))return drop(t('wireLoop'));
    if(needsRewire(info))return offerRewire(info);
    refreshAllRows();markFallbackWires();return;
  }
  if(dt==='voicemail')return drop(t('wireVoicemail'));
  if(dt==='hangup'&&st!=='dtmf'&&st!=='message')return drop(t('wireHangup'));
  if(dt==='invalid'||dt==='noinput')return drop(t('wireFixed'));
  if(isFixPort(src,info.output_class))return drop(t('wireFixed'));
  if(wouldLoop(src,dst))return drop(t('wireLoop'));
  // MAX_LEVELS of menus. A Message node between them does not count.
  if(dt==='dtmf'){
    const next=st==='dtmf'?levelOf(src)+1:levelOf(src);
    if(next>MAX_LEVELS)return drop(t('maxLevels',{max:MAX_LEVELS}));
  }
  // Message sits between a menu key (or Incoming call) and the next action.
  if(dt==='message'&&st!=='dtmf'&&st!=='entry')return drop(t('wireMessage'));
  // Nav actions follow the same dropdown rules: off on the root (except
  // Repeat), and only one of each per menu.
  if((st==='dtmf'||st==='message')&&NAV_ONCE.includes(dt)){
    const menu=st==='dtmf'?src:(menuParent(src)||parentOf(src));
    const idx=st==='dtmf'?parseInt(info.output_class.split('_')[1],10)-1:-1;
    if(menu&&actionOff(dt,menu,idx))return drop(actionOffReason(dt,menu,idx));
  }
  // One node per port and one parent per node: ask before replacing the old wire.
  if(needsRewire(info))return offerRewire(info);
  if(st==='dtmf'){const ki=parseInt(info.output_class.split('_')[1],10)-1;setCollapsed(src,ki,false);}
  // A key wired straight to the next menu stays a direct wire.
  refreshAllRows();markFallbackWires();
}));

/* ---- re-wiring ----------------------------------------------------------
   A port leads to one node and a node has one parent. Dropping a wire on a
   busy port or node asks whether to move the connection instead of refusing. */
function wouldLoop(src,dst){return String(src)===String(dst)||subtreeIds(dst).includes(String(src));}
function wireLabel(id){return((store[id]?.name||'').trim())||META[typeOf(id)]?.title||'this node';}
function replacedWires(info){
  const g=graph(),src=info.output_id,dst=info.input_id,oc=info.output_class,ic=info.input_class,out=[];
  (g[src]?.outputs?.[oc]?.connections||[]).forEach(c=>{if(String(c.node)!==String(dst))out.push({o:src,i:c.node,oc,ic:c.output});});
  (g[dst]?.inputs?.[ic]?.connections||[]).forEach(c=>{if(!(String(c.node)===String(src)&&c.input===oc))out.push({o:c.node,i:dst,oc:c.input,ic});});
  return out;
}
function portLabel(id,oc){
  if(typeOf(id)==='dtmf'){const d=store[id].keyData[parseInt(oc.split('_')[1],10)-1];if(d)return`key ${d.key} of "${wireLabel(id)}"`;}
  if(isNaSource(id))return`"${wireLabel(id)}" (not answered)`;
  return`"${wireLabel(id)}"`;
}
function needsRewire(info){return replacedWires(info).length>0;}
function offerRewire(info){
  const src=info.output_id,dst=info.input_id,olds=replacedWires(info);
  const quiet=fn=>{wiringInternally=true;try{fn();}finally{wiringInternally=false;}};
  quiet(()=>editor.removeSingleConnection(src,dst,info.output_class,info.input_class)); // hold the new wire back
  const lines=[`Connect ${portLabel(src,info.output_class)} to "${wireLabel(dst)}"?`,''];
  olds.forEach(w=>lines.push(`${portLabel(w.o,w.oc)} → "${wireLabel(w.i)}" will be disconnected. The node stays on the canvas.`));
  if(!confirm(lines.join('\n'))){refreshAllRows();markFallbackWires();toast('Kept the existing connection','ok');return;}
  quiet(()=>olds.forEach(w=>editor.removeSingleConnection(w.o,w.i,w.oc,w.ic)));
  editor.addConnection(src,dst,info.output_class,info.input_class); // runs the normal rules again
  const kept=(graph()[src]?.outputs?.[info.output_class]?.connections||[]).some(c=>String(c.node)===String(dst));
  if(!kept)quiet(()=>olds.forEach(w=>editor.addConnection(w.o,w.i,w.oc,w.ic))); // new wire was refused: put the old ones back
  else toast('Connection moved','ok');
  refreshAllRows();markFallbackWires();
}
onInit(()=>editor.on('connectionRemoved',()=>refreshAllRows()));
onInit(()=>editor.on('nodeRemoved',()=>refreshAllRows()));

/* ---- wire removal ------------------------------------------------------ */
let selConn=null;
onInit(()=>editor.on('connectionSelected',c=>{selConn=c;}));
onInit(()=>editor.on('connectionUnselected',()=>{selConn=null;}));
function removeWire(outN,inN,outC,inC){
  if(typeOf(inN)==='invalid'||typeOf(inN)==='noinput'){toast('Invalid and no selection stay attached to the menu.','err');return;}
  editor.removeSingleConnection(outN,inN,outC,inC);toast('Wire removed','ok');
}
onInit(()=>cv.addEventListener('contextmenu',e=>{
  const path=e.target.closest('.main-path');if(!path)return;e.preventDefault();
  const conn=path.closest('.connection');if(!conn)return;
  let outN,outC,inN,inC;conn.classList.forEach(c=>{if(c.startsWith('node_in_node-'))inN=c.replace('node_in_node-','');if(c.startsWith('node_out_node-'))outN=c.replace('node_out_node-','');if(c.startsWith('output_'))outC=c;if(c.startsWith('input_'))inC=c;});
  if(outN&&inN&&outC&&inC)removeWire(outN,inN,outC,inC);
}));
// Drawflow's own Delete handler removes the selected node or wire directly,
// skipping the guards. Catch the key first and route it through them.
onInit(()=>window.addEventListener('keydown',e=>{
  if(e.key!=='Delete'&&e.key!=='Backspace')return;
  if(!cv.contains(e.target))return;
  e.stopPropagation();
  const t=e.target;if(t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT'||t.isContentEditable))return;
  e.preventDefault();
  if(t&&t.classList&&t.classList.contains('drawflow-node')){
    removeNode(t.id.replace('node-',''));
    if(!t.isConnected)cv.focus({preventScroll:true});
    return;
  }
  if(selConn){const c=selConn;selConn=null;removeWire(c.output_id,c.input_id,c.output_class,c.input_class);return;}
  if(editor.node_selected)removeNode(editor.node_selected.id.replace('node-',''));
},true));

/* ---- keyboard ----------------------------------------------------------
   The canvas pans with the arrow keys and zooms with + and -. Tab moves
   through the nodes; Enter opens a node's edit panel, Shift+F10 its menu. */
const PAN_STEP=60;
onInit(()=>cv.addEventListener('keydown',e=>{
  if(e.altKey||e.ctrlKey||e.metaKey)return;
  const t=e.target;
  if(t===cv){
    const step=e.shiftKey?PAN_STEP*4:PAN_STEP;
    const d={ArrowLeft:[step,0],ArrowRight:[-step,0],ArrowUp:[0,step],ArrowDown:[0,-step]}[e.key];
    if(d){e.preventDefault();setView(editor.canvas_x+d[0],editor.canvas_y+d[1],editor.zoom);return;}
    if(e.key==='+'||e.key==='='){e.preventDefault();stepZoom(1);return;}
    if(e.key==='-'||e.key==='_'){e.preventDefault();stepZoom(-1);}
    return;
  }
  if(!t.classList||!t.classList.contains('drawflow-node'))return;
  const id=t.id.replace('node-','');
  if(e.key==='Enter'||e.key===' '){e.preventDefault();openInsp(id);return;}
  if(e.key==='ContextMenu'||(e.key==='F10'&&e.shiftKey)){
    const kb=t.querySelector('.kebab');if(kb){e.preventDefault();kb.click();}
  }
}));
// A node reached with Tab is panned into view. Focus can scroll the
// overflow:hidden canvas element itself, which Drawflow does not expect.
onInit(()=>cv.addEventListener('focusin',e=>{
  if(cv.scrollLeft||cv.scrollTop){cv.scrollLeft=0;cv.scrollTop=0;}
  const node=e.target.closest&&e.target.closest('.drawflow-node');
  if(!node||!e.target.matches(':focus-visible'))return;
  const c=cv.getBoundingClientRect(),r=node.getBoundingClientRect(),M=40;
  const insp=document.getElementById('ivr-insp');
  const right=insp&&insp.classList.contains('open')?insp.getBoundingClientRect().left:c.right;
  let dx=0,dy=0;
  if(r.left<c.left+M)dx=c.left+M-r.left;else if(r.right>right-M)dx=Math.max(right-M-r.right,c.left+M-r.left);
  if(r.top<c.top+M)dy=c.top+M-r.top;else if(r.bottom>c.bottom-M)dy=Math.max(c.bottom-M-r.bottom,c.top+M-r.top);
  if(dx||dy)setView(editor.canvas_x+dx,editor.canvas_y+dy,editor.zoom);
}));
// Enter and Space activate the elements that act as buttons but are not <button>.
onInit(()=>document.addEventListener('keydown',e=>{
  if(e.key!=='Enter'&&e.key!==' ')return;
  const t=e.target;
  if(!t.matches||!t.matches('[role="button"]')||!t.closest('.ivr-ui'))return;
  e.preventDefault();t.click();
}));

/* ---- kebab ------------------------------------------------------------- */
let kpopEl=null,kpopBtn=null;
function closeKebab(refocus){
  if(kpopEl){kpopEl.remove();kpopEl=null;}
  const b=kpopBtn;kpopBtn=null;
  if(b){b.setAttribute('aria-expanded','false');if(refocus&&b.isConnected)b.focus();}
}
onInit(()=>document.addEventListener('click',e=>{if(kpopEl&&!kpopEl.contains(e.target)&&!e.target.closest('.kebab'))closeKebab();}));
function showKebab(e){
  e.stopPropagation();
  const btn=e.target.closest('.kebab');
  if(kpopEl&&kpopBtn===btn){closeKebab(true);return;}
  closeKebab();
  const nodeEl=e.target.closest('.drawflow-node');if(!nodeEl||!btn)return;
  const id=nodeEl.id.replace('node-','');
  const rect=btn.getBoundingClientRect();
  const pop=document.createElement('div');pop.className='kpop';pop.style.left=rect.right+'px';pop.style.top=rect.bottom+'px';
  pop.setAttribute('role','menu');pop.setAttribute('aria-label',btn.getAttribute('aria-label')||'Node options');
  const item=(cls,act,icon,label)=>`<button type="button" role="menuitem" tabindex="-1" class="ki${cls}" onclick="DrawflowIVR.h.kebabAct('${act}',${id})"><span aria-hidden="true">${icon}</span> ${label}</button>`;
  const sep='<div class="sep" role="separator"></div>';
  pop.innerHTML=typeOf(id)==='handler'
    ? item('','openInsp','&#9998;','Edit')+sep+item(' danger','removeNode','&#8634;','Reset to default')
    : item('','openInsp','&#9998;','Edit')+item('','dupNode','&#10697;','Duplicate')+sep+item(' danger','removeNode','&#128465;','Delete');
  pop.addEventListener('keydown',ev=>{
    const items=[...pop.querySelectorAll('[role="menuitem"]')],i=items.indexOf(document.activeElement);
    const go=n=>{ev.preventDefault();items[(n+items.length)%items.length].focus();};
    if(ev.key==='ArrowDown')go(i+1);
    else if(ev.key==='ArrowUp')go(i-1);
    else if(ev.key==='Home')go(0);
    else if(ev.key==='End')go(items.length-1);
    else if(ev.key==='Escape'){ev.preventDefault();ev.stopPropagation();closeKebab(true);}
    else if(ev.key==='Tab')closeKebab(true);
  });
  uiRoot.appendChild(pop);kpopEl=pop;kpopBtn=btn;
  btn.setAttribute('aria-expanded','true');
  pop.querySelector('[role="menuitem"]').focus();
}
function kebabAct(act,id){
  const b=kpopBtn;closeKebab();
  ({openInsp,dupNode,removeNode})[act](id);
  const a=document.activeElement;
  if(!a||a===document.body){if(b&&b.isConnected)b.focus();else cv.focus({preventScroll:true});}
}

/* =========================================================================
   INSPECTOR
   ========================================================================= */
let curInspId=null;

function selHtml(dataField,onchange,options,current,placeholder,locked,ariaLabel){
  // A saved id missing from the loaded list stays selected so saving does not drop it.
  const cur=current==null?'':String(current);
  const missing=cur&&!options.some(o=>String(o.id)===cur)
    ?`<option value="${escapeHtml(cur)}" selected>Unknown (${escapeHtml(cur)})</option>`:'';
  return `<select data-field="${dataField}"${ariaLabel?` aria-label="${escapeHtml(ariaLabel)}"`:''} ${locked?'disabled':''} onchange="DrawflowIVR.h.${onchange}"><option value="">${placeholder}</option>`+missing+
    options.map(o=>`<option value="${escapeHtml(o.id)}" ${cur===String(o.id)?'selected':''}>${escapeHtml(o.name)}</option>`).join('')+`</select>`;
}
function langVoiceRow(setter,id,m,locked){
  const dis=locked?' disabled':'';
  return `<div class="klv"><select${dis} aria-label="Language" onchange="DrawflowIVR.h.${setter}(${id},'lang',this.value)">`+
    LANGS.map(l=>`<option ${m.lang===l?'selected':''}>${l}</option>`).join('')+`</select>`+
    `<select${dis} aria-label="Voice" onchange="DrawflowIVR.h.${setter}(${id},'voice',this.value)">`+
    VOICES.map(v=>`<option value="${v.v}" ${m.voice===v.v?'selected':''}>${v.n}</option>`).join('')+`</select></div>`;
}
function modeTog(isTxt,onText,onAudio,locked){
  const dis=locked?' disabled':'';
  return `<div class="modetog" role="group"><button type="button" class="${isTxt?'on':''}" aria-pressed="${isTxt}"${dis} ${onText}>Text</button>`+
    `<button type="button" class="${!isTxt?'on':''}" aria-pressed="${!isTxt}"${dis} ${onAudio}>Audio</button></div>`;
}
// Shared text / audio message control used by the welcome message and by
// every message inside the call action handler.
function msgControl(setter,id,m,fieldPrefix,label,hint,locked){
  const isTxt=m.mode==='text';
  const click=(mode)=>locked?'':`onclick="DrawflowIVR.h.${setter}(${id},'mode','${mode}')"`;
  return `<div class="fieldwrap${locked?' is-locked':''}"><label>${label}${hint?` <span class="note">${hint}</span>`:''}</label>`+
    modeTog(isTxt,click('text'),click('audio'),locked)+
    (isTxt
      ? `<textarea data-field="${fieldPrefix}Text" maxlength="${MAX_MSG}" ${locked?'disabled':''} oninput="DrawflowIVR.h.${setter}(${id},'text',this.value)">${escapeHtml(m.text)}</textarea>`+langVoiceRow(setter,id,m,locked)
      : selHtml(fieldPrefix+'File',`${setter}(${id},'file',this.value)`,AUDIO_LIB,m.file,'-- Select audio --',locked))+
    `</div>`;
}

let inspKeyIdx=0,inspKeyForce=null,inspFocusWel=false;
function toggleKey(id,i){inspKeyIdx=inspKeyIdx===i?-1:i;openInsp(id);}
function actionLabel(type){return ACTIONS.find(a=>a.type===type)?.label||'No action';}
function openInsp(id){
  const type=typeOf(id);if(!type)return;
  // Switching to another node settles the open draft first.
  if(draft&&draft.id!==String(id)&&!resolveDraft())return;
  clearErrors();
  const switching=String(curInspId)!==String(id);
  curInspId=id;
  if(!draft)beginEdit(id);
  const m=META[type],s=store[id]||(store[id]=blankStore(type));
  if(switching&&type==='dtmf'){
    if(inspKeyForce!=null){inspKeyIdx=inspKeyForce;inspKeyForce=null;}
    else{
      const empty=(s.keyData||[]).findIndex((_,i)=>!targetOf(id,i));
      inspKeyIdx=empty>=0?empty:0;
    }
  }
  document.getElementById('ivr-iBadge').innerHTML=m.badge;
  document.getElementById('ivr-iBadge').style.color=m.color;
  document.getElementById('ivr-iTitle').textContent=FIXED.includes(type)||type==='handler'||type==='invalid'||type==='noinput'?m.title:'Edit '+m.title;

  if(type==='entry')
    return showInsp(id,type,msgControl('setWel',id,s.wel,'wel','Greeting','')+
      nextHtml(id,'Then','what the caller reaches after the greeting',['dtmf','message']));
  if(type==='message')
    return showInsp(id,type,msgControl('setWel',id,s.wel,'wel','Message','played before the next menu')+
      nextHtml(id,'Then','what happens after the message',ACTIONS.map(a=>a.type)));
  if(type==='invalid'||type==='noinput'){
    const hint=type==='invalid'?'played when the caller presses a key that is not on the menu':'played when the caller presses nothing at all';
    return showInsp(id,type,msgControl('setFixMsg',id,ivrCfg[s.ref],s.ref,'Message',hint)+
      `<div class="ro">Applies to every menu in this IVR. The call then goes to the IVR fallback handler.</div>`);
  }
  if(type==='handler')
    return showInsp(id,type,handlerInsp(id)+`<span class="note">Remove replaces this with the Default Action Handler.</span>`);

  let html=`<div class="fieldwrap"><label>Name</label><input id="ivr-fName" data-field="name" value="${escapeHtml(s.name)}" maxlength="${MAX_NAME}" oninput="DrawflowIVR.h.setName(${id},this.value)"></div>`;

  if(type==='dtmf'){
    const kd=s.keyData,isTxt=s.menuMode==='text';
    html=`<div class="sec"><div class="sh">Menu</div>`+
      `<div class="fieldwrap"><label>Name</label><input id="ivr-fName" data-field="name" value="${escapeHtml(s.name)}" maxlength="${MAX_NAME}" oninput="DrawflowIVR.h.setName(${id},this.value)"></div>`+
      `<div class="fieldwrap" style="margin-top:12px"><label>Prompt</label>`+
      modeTog(isTxt,`onclick="DrawflowIVR.h.setMenuMode(${id},'text')"`,`onclick="DrawflowIVR.h.setMenuMode(${id},'audio')"`);
    if(!isTxt){
      html+=selHtml('menuFile',`setMenuFile(${id},this.value)`,AUDIO_LIB,s.menuFile,'-- Select audio --')+
        `<span class="note">One file plays the whole prompt. Each key only needs a short label.</span>`;
    }
    html+=`</div></div>`;
    html+=`<div class="sec"><div class="sh">Keys <span>${kd.length}/${MAX_KEYS} · level ${levelOf(id)} of ${MAX_LEVELS}</span></div><div class="keys">`;
    kd.forEach((d,i)=>{
      const free=POOL.filter(k=>k===d.key||!usedKeys(id).includes(k));
      const t=targetOf(id,i),curType=wiredAction(t),open=inspKeyIdx===i;
      const title=d.name||('Key '+d.key);
      const act=curType?actionLabel(curType):'No action';
      html+=`<div class="k${open?' open':''}${curType?'':' nowire'}" data-ki="${i}">`+
        `<div class="ksum" onclick="DrawflowIVR.h.toggleKey(${id},${i})"><button type="button" class="kopen" aria-expanded="${open}"><span class="kb"><span class="ivr-sr">Key </span>${d.key}</span>`+
        `<span class="ks"><b>${escapeHtml(title)}</b><i>${escapeHtml(act)}</i></span></button>`+
        `<button type="button" class="kx" title="Remove key" aria-label="Remove key ${escapeHtml(d.key)}" onclick="event.stopPropagation();DrawflowIVR.h.removeKeyFromInsp(${id},${i})">&times;</button></div>`;
      if(open){
        html+=`<div class="kbody"><div class="khead"><select aria-label="Key" style="width:auto;flex:1" onchange="DrawflowIVR.h.setKeyDigit(${id},${i},this.value)">`+
          free.map(k=>`<option value="${k}" ${k===d.key?'selected':''}>Key ${k}</option>`).join('')+`</select></div>`;
        html+=`<label>Action</label><select data-field="action" onchange="DrawflowIVR.h.setKeyAction(${id},${i},this.value)">`+
          `<option value="">-- Select action --</option>`+
          ACTIONS.map(a=>{
            const off=actionOff(a.type,id,i);
            return `<option value="${a.type}" ${curType===a.type?'selected':''} ${off?'disabled':''}>${a.label}</option>`;
          }).join('')+`</select>`;
        if(isTxt){
          html+=`<label>What the caller hears</label><textarea data-field="keyName" placeholder="Press ${d.key} for …" maxlength="${MAX_MSG}" oninput="DrawflowIVR.h.setKeyField(${id},${i},'name',this.value)">${escapeHtml(d.name)}</textarea>`+
            `<div class="klv"><select aria-label="Language" onchange="DrawflowIVR.h.setKeyField(${id},${i},'lang',this.value)">`+
            LANGS.map(l=>`<option ${d.lang===l?'selected':''}>${l}</option>`).join('')+`</select>`+
            `<select aria-label="Voice" onchange="DrawflowIVR.h.setKeyField(${id},${i},'voice',this.value)">`+
            VOICES.map(v=>`<option value="${v.v}" ${d.voice===v.v?'selected':''}>${v.n}</option>`).join('')+`</select></div>`;
        } else {
          html+=`<label>Key label</label><input data-field="keyName" placeholder="Menu name (e.g. Sales)" maxlength="${MAX_MSG}" value="${escapeHtml(d.name)}" oninput="DrawflowIVR.h.setKeyField(${id},${i},'name',this.value)">`;
        }
        html+=`</div>`;
      }
      html+=`</div>`;
    });
    const avail=POOL.filter(k=>!usedKeys(id).includes(k));
    html+=`</div><div class="addkey"><select id="ivr-newKeySel" aria-label="Key to add" ${avail.length?'':'disabled'}>`+
      avail.map(k=>`<option value="${k}">Key ${k}</option>`).join('')+
      `</select><button onclick="DrawflowIVR.h.addKeyFromInsp(${id})" ${avail.length?'':'disabled'}>Add key</button></div></div>`;
  }
  else if(type==='agent'){
    html+=`<div class="fieldwrap"><label>Agent</label>`+
      selHtml('agentId',`setField(${id},'agentId',this.value)`,AGENTS.filter(a=>a.type==='agent'),s.agentId,'-- Select agent --')+`</div>`;
  }
  else if(type==='queue'){
    html+=`<div class="fieldwrap"><label>Queue</label>`+
      selHtml('queueId',`setField(${id},'queueId',this.value)`,AGENTS.filter(a=>a.type==='group'),s.queueId,'-- Select queue --')+`</div>`;
  }
  else if(type==='extension'){
    html+=`<div class="fieldwrap"><label>Collect digits</label><input type="number" min="1" max="10" value="${s.digits}" oninput="DrawflowIVR.h.setField(${id},'digits',this.value)" style="width:90px"></div>`;
  }
  else if(type==='forward'){
    html+=`<div class="fieldwrap"><label>Forward to <span class="note">number country: ${NUMBER_COUNTRY}</span></label>`+
      `<input data-field="fwd" placeholder="+1 415 555 0100" value="${escapeHtml(s.fwd)}" oninput="DrawflowIVR.h.setField(${id},'fwd',this.value)"></div>`;
  }
  else if(type==='siptrunk'){
    html+=`<div class="fieldwrap"><label>Elastic SIP Trunk</label>`+
      selHtml('trunkId',`setField(${id},'trunkId',this.value)`,TRUNKS,s.trunkId,'-- Select trunk --')+`</div>`;
  }
  else if(type==='voicemail'){
    html+=msgControl('setNodeMsg',id,s.msg,'hMsg','Voicemail greeting','played if no one answers');
  }
  else if(type==='hangup'){
    html+=msgControl('setNodeMsg',id,s.msg,'hMsg','Hangup message','optional — played before the call ends');
  }
  else if(type==='gotoprev'){
    html+=`<div class="ro">Returns the caller to the previous menu level.</div>`;
  }
  else if(type==='gotomain'){
    html+=`<div class="ro">Returns the caller to the root (main) menu.</div>`;
  }
  else if(type==='repeat'){
    html+=`<div class="ro">Replays the current menu prompt.</div>`;
  }

  if(HAS_HANDLER.includes(type)){
    html+=nextHtml(id,'When not answered','where the call goes if no one answers',allowedNa(id));
  }
  if(HAS_WELCOME.includes(type)){
    html+=`<div class="sec" id="welSec">`+msgControl('setWel',id,s.wel,'wel','Welcome message','played after the caller presses the key that leads here')+`</div>`;
  }

  showInsp(id,type,html);
}
function runPanelCleanup(){
  if(pickCleanup){const fn=pickCleanup;pickCleanup=null;try{fn();}catch(e){console.error(e);}}
  const fn=panelCleanup;panelCleanup=null;
  if(typeof fn==='function'){try{fn();}catch(e){console.error(e);}}
}
/* ---- panel accessibility -------------------------------------------------
   Labels are tied to the control that follows them. The panel is redrawn on
   most changes, so focus is put back on the matching control afterwards. */
let a11ySeq=0,inspOpener=null;
const FOCUSABLE='button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
function a11yFields(root){
  const CTRL='input,select,textarea';
  root.querySelectorAll('label:not(.glabel)').forEach(lab=>{
    if(lab.htmlFor||lab.querySelector(CTRL))return;
    if(!lab.id)lab.id='ivr-l'+(++a11ySeq);
    let ctrl=null;
    for(let s=lab.nextElementSibling;s&&s.tagName!=='LABEL';s=s.nextElementSibling){
      if(s.classList.contains('modetog')){s.setAttribute('aria-labelledby',lab.id);continue;}
      if(s.matches(CTRL)){ctrl=s;break;}
    }
    if(!ctrl||ctrl.hasAttribute('aria-label'))return;
    if(ctrl.classList.contains('rpick-native')){
      const btn=ctrl.nextElementSibling&&ctrl.nextElementSibling.querySelector('.rpick-val');
      if(btn){if(!btn.id)btn.id='ivr-f'+(++a11ySeq);btn.setAttribute('aria-labelledby',lab.id+' '+btn.id);}
    }
    if(!ctrl.id)ctrl.id='ivr-f'+(++a11ySeq);
    lab.htmlFor=ctrl.id;
  });
}
function focusSig(el,root){
  if(!el||!root.contains(el))return null;
  const ki=el.closest('[data-ki]')?.dataset.ki??'',field=el.dataset.field||'',cls=el.classList[0]||'',tag=el.tagName;
  const same=[...root.querySelectorAll(tag)].filter(x=>(x.closest('[data-ki]')?.dataset.ki??'')===ki&&(x.dataset.field||'')===field&&(x.classList[0]||'')===cls);
  return {ki,field,cls,tag,n:same.indexOf(el)};
}
function focusBySig(sig,root){
  if(!sig)return false;
  const same=[...root.querySelectorAll(sig.tag)].filter(x=>(x.closest('[data-ki]')?.dataset.ki??'')===sig.ki&&(x.dataset.field||'')===sig.field&&(x.classList[0]||'')===sig.cls);
  const el=same[Math.min(sig.n,same.length-1)];
  if(el&&el.matches(FOCUSABLE)&&el.offsetParent!==null){el.focus({preventScroll:true});return true;}
  return false;
}
function showInsp(id,type,html){
  runPanelCleanup();
  const insp=document.getElementById('ivr-insp'),wasOpen=insp.classList.contains('open');
  const sig=wasOpen?focusSig(document.activeElement,insp):null;
  if(!wasOpen||!insp.contains(document.activeElement)){
    const a=document.activeElement;
    if(a&&a!==document.body&&!insp.contains(a))inspOpener=a;
  }
  const body=document.getElementById('ivr-iBody');
  body.innerHTML=html;
  const rm=FIXED.includes(type)||type==='invalid'||type==='noinput'?'':`<button class="rm" onclick="DrawflowIVR.h.removeNode(${id})">Remove</button>`;
  document.getElementById('ivr-iFoot').innerHTML=
    `<button class="primary" onclick="DrawflowIVR.h.saveEdit()">Save</button><button onclick="DrawflowIVR.h.cancelEdit()">Cancel</button>`+
    `<span class="dirty" id="ivr-iDirty"></span><span style="flex:1"></span>${rm}`;
  document.getElementById('ivr-insp').classList.add('open');
  updateDirty();
  if(panelHook){
    try{panelCleanup=panelHook(body,{nodeId:String(id),nodeType:type,addAgents});}
    catch(e){console.error(e);}
  }
  mountRemotePickers(body);
  a11yFields(insp);
  if(inspFocusWel){
    inspFocusWel=false;
    let el=document.querySelector('#ivr-iBody [data-field="welText"], #ivr-iBody [data-field="welFile"]');
    if(el&&el.classList.contains('rpick-native'))el=el.nextElementSibling?.querySelector('.rpick-val')||el;
    if(el){el.focus();el.scrollIntoView({block:'nearest'});return;}
  }
  if(focusBySig(sig,insp))return;
  if(!wasOpen||!insp.contains(document.activeElement)){
    const first=[...body.querySelectorAll(FOCUSABLE)].find(el=>el.offsetParent!==null);
    (first||insp.querySelector('.x')).focus();
  }
}
onInit(()=>document.getElementById('ivr-insp').addEventListener('keydown',e=>{
  if(e.key!=='Escape'||e.defaultPrevented)return;
  e.preventDefault();requestClose();
}));

/* ---- remote pickers -------------------------------------------------------
   Same idea as a datasource-backed select: the add-on calls the API.
   A source is { URL, type, queryParam, success, error, paginated, search, dataMapping, delay }.
   Each request gets { query, pages, ids }. success(response, params) returns { results, more }.
   pages starts at 1. more:true makes the list load the next page on scroll. */
function sourceSpec(field){
  const ds=dataSources;if(!ds)return null;
  if(field==='agentId'&&ds.agents)return{sources:[{src:ds.agents,type:'agent'}]};
  if(field==='queueId'&&ds.queues)return{sources:[{src:ds.queues,type:'group'}]};
  if((field==='trunkId'||field==='hTrunkId')&&ds.trunks)return{sources:[{src:ds.trunks}]};
  if(/File$/.test(field)&&ds.audio)return{sources:[{src:ds.audio}]};
  if(field==='hSubId'){
    if(ds.subagents)return{sources:[{src:ds.subagents}]};
    const sources=[];
    if(ds.agents)sources.push({src:ds.agents,type:'agent'});
    if(ds.queues)sources.push({src:ds.queues,type:'group'});
    if(sources.length)return{sources};
  }
  return null;
}
function mapSourceItems(src,results,fallbackType){
  const m=src.dataMapping||{},idKey=m.value||'id',textKey=m.text||'name',typeKey=m.type||'type';
  return (results||[]).map(raw=>{
    const id=raw[idKey]!=null?raw[idKey]:raw.id;
    const name=raw[textKey]!=null?raw[textKey]:(raw.name!=null?raw.name:id);
    let type=raw[typeKey];
    if(type==='queue')type='group';
    if(type!=='agent'&&type!=='group')type=fallbackType||'';
    return{id:String(id),name:String(name),type};
  }).filter(x=>x.id);
}
function loadSource(src,params,signal){
  const done=data=>{
    let results,more;
    if(typeof src.success==='function'){const o=src.success(data,params)||{};results=o.results||[];more=!!o.more;}
    else if(Array.isArray(data)){results=data;more=false;}
    else{results=data.results||data.items||data.data||[];more=!!(data.more!=null?data.more:data.hasMore);}
    return{results,more};
  };
  const fail=err=>{if(typeof src.error==='function')try{src.error(err,params);}catch(e){console.error(e);}throw err;};
  if(typeof src.search==='function')return Promise.resolve(src.search(params)).then(done,fail);
  let url=typeof src.URL==='function'?src.URL(params):src.URL;
  if(!url)return Promise.resolve({results:[],more:false});
  const method=(src.type||'GET').toUpperCase();
  const qp=typeof src.queryParam==='function'?src.queryParam(params)||{}:(src.queryParam||{});
  const headers=Object.assign({Accept:'application/json'},src.headers||{});
  const req={method,headers,signal,credentials:src.credentials||'same-origin'};
  if(method==='GET'){
    const usp=new URLSearchParams();
    Object.entries(qp).forEach(([k,v])=>{if(v==null||v==='')return;usp.append(k,Array.isArray(v)?v.join(','):v);});
    const q=usp.toString();
    if(q)url+=(url.includes('?')?'&':'?')+q;
  }else{headers['Content-Type']='application/json';req.body=JSON.stringify(qp);}
  return fetch(url,req).then(res=>{if(!res.ok)throw new Error('Request failed ('+res.status+')');return res.json();}).then(done,fail);
}
function querySources(spec,params,signal){
  return Promise.all(spec.sources.map(s=>loadSource(s.src,params,signal).then(r=>({
    results:mapSourceItems(s.src,r.results,s.type),more:r.more
  })))).then(parts=>({
    results:parts.reduce((a,p)=>a.concat(p.results),[]),
    more:parts.some(p=>p.more)
  }));
}
function mountRemotePickers(body){
  if(!dataSources)return;
  const picks=[];
  body.querySelectorAll('select[data-field]').forEach(sel=>{
    const spec=sourceSpec(sel.dataset.field);if(!spec)return;
    sel.classList.add('rpick-native');
    const root=document.createElement('div');root.className='rpick';
    const btn=document.createElement('button');btn.type='button';btn.className='rpick-val';
    btn.setAttribute('aria-haspopup','dialog');btn.setAttribute('aria-expanded','false');
    const pop=document.createElement('div');pop.className='rpick-pop';pop.hidden=true;
    const input=document.createElement('input');input.className='rpick-q';input.placeholder='Search';input.setAttribute('aria-label','Search');
    const list=document.createElement('div');list.className='rpick-list';
    const msg=document.createElement('div');msg.className='rpick-msg';
    pop.append(input,list,msg);
    root.append(btn,pop);
    sel.insertAdjacentElement('afterend',root);
    const st={query:'',page:1,more:false,loading:false,items:[],abort:null,timer:null,open:false};
    const label=()=>{
      const id=sel.value;
      if(!id){btn.textContent=sel.options[0]?sel.options[0].textContent:'Select';btn.classList.add('is-empty');return;}
      btn.classList.remove('is-empty');
      const known=st.items.find(x=>x.id===id)||AGENTS.find(x=>x.id===id)||TRUNKS.find(x=>x.id===id)||AUDIO_LIB.find(x=>x.id===id);
      const opt=[...sel.options].find(o=>o.value===id);
      btn.textContent=known?known.name:(opt&&!opt.textContent.startsWith('Unknown')?opt.textContent:'Unknown ('+id+')');
    };
    const place=()=>{
      const r=btn.getBoundingClientRect();
      pop.style.left=r.left+'px';pop.style.width=r.width+'px';pop.style.bottom='auto';pop.style.top=(r.bottom+4)+'px';
    };
    const paint=()=>{
      const top=list.scrollTop;
      list.innerHTML=st.items.map(it=>`<button type="button" class="rpick-opt${it.id===sel.value?' on':''}" data-id="${escapeHtml(it.id)}">${escapeHtml(it.name)}</button>`).join('');
      list.scrollTop=top;
      msg.textContent=st.loading?'Loading…':(!st.items.length?'No results':'');
    };
    const choose=it=>{
      let opt=[...sel.options].find(o=>o.value===it.id);
      if(!opt){opt=document.createElement('option');opt.value=it.id;sel.appendChild(opt);}
      opt.textContent=it.name;
      sel.value=it.id;
      if(it.type)addAgents([it]);
      sel.dispatchEvent(new Event('change',{bubbles:true}));
      close();
    };
    const fetchPage=(reset)=>{
      if(st.abort)st.abort.abort();
      const page=reset?1:st.page+1;
      st.abort=new AbortController();
      st.loading=true;if(reset)st.items=[];paint();
      querySources(spec,{query:st.query,pages:page,ids:null},st.abort.signal).then(r=>{
        const seen=new Set(st.items.map(x=>x.id));
        r.results.forEach(it=>{if(!seen.has(it.id)){seen.add(it.id);st.items.push(it);}});
        st.page=page;st.more=r.more;st.loading=false;paint();label();
      }).catch(err=>{
        if(err.name==='AbortError')return;
        st.loading=false;st.more=false;msg.textContent='Could not load results';
      });
    };
    const open=()=>{
      picks.forEach(p=>p!==api&&p.close());
      st.open=true;pop.hidden=false;root.classList.add('open');btn.setAttribute('aria-expanded','true');place();input.value=st.query;input.focus();
      if(!st.items.length)fetchPage(true);
    };
    const close=()=>{st.open=false;pop.hidden=true;root.classList.remove('open');btn.setAttribute('aria-expanded','false');if(st.abort)st.abort.abort();};
    const api={close};
    btn.addEventListener('click',()=>st.open?close():open());
    input.addEventListener('input',()=>{
      st.query=input.value;clearTimeout(st.timer);
      st.timer=setTimeout(()=>fetchPage(true),spec.sources[0].src.delay||250);
    });
    input.addEventListener('keydown',e=>{if(e.key==='Escape'){e.stopPropagation();close();btn.focus();}});
    list.addEventListener('click',e=>{const b=e.target.closest('.rpick-opt');if(!b)return;choose(st.items.find(x=>x.id===b.dataset.id));});
    list.addEventListener('scroll',()=>{
      if(!st.more||st.loading)return;
      if(list.scrollTop+list.clientHeight>=list.scrollHeight-24)fetchPage(false);
    });
    picks.push(api);label();
  });
  if(!picks.length)return;
  const onDoc=e=>{if(!e.target.closest('.rpick'))picks.forEach(p=>p.close());};
  const reposition=()=>body.querySelectorAll('.rpick.open .rpick-val').forEach(btn=>btn.dispatchEvent(new Event('rpick-place')));
  body.querySelectorAll('.rpick').forEach(root=>{
    const btn=root.querySelector('.rpick-val');
    btn.addEventListener('rpick-place',()=>{
      const pop=root.querySelector('.rpick-pop'),r=btn.getBoundingClientRect();
      pop.style.left=r.left+'px';pop.style.width=r.width+'px';pop.style.top=(r.bottom+4)+'px';
    });
  });
  document.addEventListener('mousedown',onDoc,true);
  const scroller=body.closest('.ic2')||body;
  scroller.addEventListener('scroll',reposition);
  window.addEventListener('resize',reposition);
  pickCleanup=()=>{
    document.removeEventListener('mousedown',onDoc,true);
    scroller.removeEventListener('scroll',reposition);
    window.removeEventListener('resize',reposition);
    picks.forEach(p=>p.close());
  };
}

/* ---- draft: panel edits apply live, but Cancel puts them back ---------- */
// Field edits write straight to the store so the canvas previews as you type.
// A snapshot taken when the panel opens is what Cancel restores. Anything that
// changes the canvas itself (keys, actions, duplicate, reset) saves the draft.
let draft=null; // {id, base: JSON of the snapshot}
const clone=v=>JSON.parse(JSON.stringify(v));
function snapOf(id){
  const t=typeOf(id);
  if(t==='handler')return clone(handlerOfNode(id));
  if(t==='invalid'||t==='noinput')return clone(ivrCfg[store[id].ref]);
  if(t==='entry')return clone({wel:store[id].wel});
  const {handler,hnode,...rest}=store[id]; // edited in its own panel
  return clone(rest);
}
function applySnap(id,val){
  const t=typeOf(id);
  if(t==='handler'){
    const o=store[id].owner;
    if(o==='__ivr')ivrCfg.handler=val;else store[o].handler=val;
    renderHandlerNode(id);refreshAllRows();return;
  }
  if(t==='invalid'||t==='noinput'){
    ivrCfg[store[id].ref]=val;
    Object.keys(graph()).forEach(i=>{if(typeOf(i)==='invalid'||typeOf(i)==='noinput')renderCard(i);});
    return;
  }
  if(t==='entry'){
    store[id].wel=val.wel;
    renderCard(id);return;
  }
  Object.assign(store[id],val);
  const el=document.querySelector('#node-'+id+' .tt');
  if(el&&!FIXED.includes(t))el.textContent=store[id].name||META[t].title;
  a11yNode(id);
  if(t==='dtmf')renderRows(id);
  if(t==='message'||t==='voicemail'||t==='hangup'||HAS_WELCOME.includes(t))renderPrompt(id);
}
function beginEdit(id){
  if(typeOf(id)==='handler'){const h=handlerOfNode(id);if(!(h.name||'').trim())h.name=HANDLER_PREFILL_NAME;}
  draft={id:String(id),base:JSON.stringify(snapOf(id))};
}
function isDirty(){return !!draft&&!!graph()[draft.id]&&JSON.stringify(snapOf(draft.id))!==draft.base;}
function updateDirty(){const el=document.getElementById('ivr-iDirty');if(el)el.textContent=isDirty()?'Unsaved':'';}
function rebaseDraft(id){
  if(!draft||draft.id!==String(id))return;
  draft.base=JSON.stringify(snapOf(draft.id));updateDirty();
}
function discardDraft(){
  if(!draft){closeInsp();return;}
  const d=draft,dirty=isDirty();draft=null;
  if(dirty)applySnap(d.id,JSON.parse(d.base));
  closeInsp();
}
// True when it is safe to move on: nothing unsaved, or the user chose to discard.
function resolveDraft(){
  if(!draft)return true;
  if(isDirty()&&!confirm('Discard unsaved changes?'))return false;
  discardDraft();return true;
}
function requestClose(){if(draft)resolveDraft();else closeInsp();}
function cancelEdit(){discardDraft();}
function saveEdit(){
  if(!draft){closeInsp();return;}
  clearErrors();
  const err=validateNode(draft.id);
  if(err){if(reportError(err,'panel'))markFieldError(err);return;}
  draft=null;closeInsp();toast('Changes saved','ok');
}
onInit(()=>{
  document.getElementById('ivr-insp').addEventListener('input',updateDirty);
  document.getElementById('ivr-insp').addEventListener('change',updateDirty);
});

function setHelp(open){
  document.getElementById('ivr-helpPop').classList.toggle('open',open);
  cv.querySelector('.helpbtn').setAttribute('aria-expanded',String(open));
}
function toggleHelp(e){e.stopPropagation();setHelp(!document.getElementById('ivr-helpPop').classList.contains('open'));}
onInit(()=>document.addEventListener('click',e=>{
  const p=document.getElementById('ivr-helpPop');
  if(p.classList.contains('open')&&!e.target.closest('.helppop')&&!e.target.closest('.helpbtn'))setHelp(false);
}));
onInit(()=>document.addEventListener('keydown',e=>{
  if(e.key!=='Escape'||!document.getElementById('ivr-helpPop').classList.contains('open'))return;
  setHelp(false);cv.querySelector('.helpbtn').focus();
}));
function handlerInsp(hid){
  const own=store[hid].owner,h=handlerOfNode(hid),isIvr=own==='__ivr';
  const hint=isIvr?'answers an invalid key or no key. Forward To is not offered here.'
    :`used when "${escapeHtml(store[own]?.name||'the target')}" is busy or unavailable`;
  const html=handlerBlock(hid,h,{hideSubAgent:!isIvr&&typeOf(own)==='extension',hideForward:isIvr,
    setter:'setHN',msgSetter:'setHNMsg',hint});
  renderHandlerNode(hid); // handlerBlock may have re-filled an empty name
  return html;
}

// `arg` is the literal first argument handed to the setters — a node id for a
// menu action handler, or a quoted string for the IVR-level one.
function handlerBlock(arg,h,o){
  if(!(h.name||'').trim())h.name=HANDLER_PREFILL_NAME; // the dialog re-fills an empty name
  const opts=[['voicemail','Voicemail'],['subagent','Sub-agent'],['forward','Forward To'],['hangup','Hangup'],['siptrunk','Elastic SIP Trunk']]
    .filter(x=>!(x[0]==='subagent'&&o.hideSubAgent))
    .filter(x=>!(x[0]==='forward'&&o.hideForward));
  const S=o.setter,M=o.msgSetter;
  const gid='ivr-grp'+(++a11ySeq);
  let html=`<div class="grp" role="group" aria-labelledby="${gid}"><label class="glabel" id="${gid}">Call action handler <span class="note">${o.hint}</span></label>`;
  html+=`<input data-field="hName" aria-label="Handler name" placeholder="Handler name" maxlength="${MAX_NAME}" value="${escapeHtml(h.name)}" oninput="DrawflowIVR.h.${S}(${arg},'name',this.value)">`;
  html+=`<select aria-label="Handler action" onchange="DrawflowIVR.h.${S}(${arg},'action',this.value)">`+
    opts.map(x=>`<option value="${x[0]}" ${h.action===x[0]?'selected':''}>${x[1]}</option>`).join('')+`</select>`;
  if(h.action==='subagent'){
    html+=selHtml('hSubId',`${S}(${arg},'subId',this.value)`,AGENTS.map(a=>({id:a.id,name:a.name+(a.type==='group'?' (queue)':'')})),h.subId,'-- Select sub-agent --',false,'Sub-agent');
    html+=`<select aria-label="If the sub-agent does not answer" onchange="DrawflowIVR.h.${S}(${arg},'subFallback',this.value)">`+
      `<option value="voicemail" ${h.subFallback==='voicemail'?'selected':''}>Then voicemail</option>`+
      `<option value="hangup" ${h.subFallback==='hangup'?'selected':''}>Then hangup</option></select>`;
  }
  if(h.action==='forward')
    html+=`<input data-field="hFwd" aria-label="Forward to number" placeholder="+1 415 555 0100" value="${escapeHtml(h.fwd)}" oninput="DrawflowIVR.h.${S}(${arg},'fwd',this.value)">`;
  if(h.action==='siptrunk')
    html+=selHtml('hTrunkId',`${S}(${arg},'trunkId',this.value)`,TRUNKS,h.trunkId,'-- Select trunk --',false,'Elastic SIP Trunk');
  if(handlerNeedsMsg(h))
    html+=msgControl(M,arg,h.msg,'hMsg',handlerMsgLabel(h),'');
  html+=`</div>`;
  return html;
}
function handlerNeedsMsg(h){
  if(h.action==='voicemail'||h.action==='hangup')return true;
  if(h.action==='subagent')return h.subFallback!=='hangup';
  return false;
}
function handlerMsgLabel(h){
  if(h.action==='hangup')return 'Hangup message (optional)';
  if(h.action==='subagent')return 'Fallback voicemail greeting';
  return 'Voicemail greeting';
}

/* ---- inspector setters ------------------------------------------------- */
function closeInsp(){
  runPanelCleanup();
  const insp=document.getElementById('ivr-insp'),had=insp.contains(document.activeElement);
  insp.classList.remove('open');
  const node=curInspId!=null?document.getElementById('node-'+curInspId):null,back=inspOpener;
  curInspId=null;draft=null;inspOpener=null;
  if(had){
    const el=[node,back].find(x=>x&&x.isConnected&&x.offsetParent!==null);
    (el||cv).focus({preventScroll:true});
  }
}
function setName(id,val){store[id].name=val;const el=document.querySelector('#node-'+id+' .tt');if(el)el.textContent=val||META[typeOf(id)].title;a11yNode(id);}
function setField(id,field,val){store[id][field]=val;}
function setWel(id,field,val){
  const w=store[id].wel;w[field]=val;
  if(typeOf(id)==='entry')renderCard(id);
  if(typeOf(id)==='message'||HAS_WELCOME.includes(typeOf(id)))renderPrompt(id);
  if(field==='mode')openInsp(id);
}
function setNodeMsg(id,field,val){
  const m=store[id].msg;if(!m)return;
  m[field]=val;renderPrompt(id);
  if(field==='mode')openInsp(id);
}
function setFixMsg(id,field,val){
  ivrCfg[store[id].ref][field]=val;
  Object.keys(graph()).forEach(i=>{if(typeOf(i)==='invalid'||typeOf(i)==='noinput')renderCard(i);});
  if(field==='mode')openInsp(id);
}
function setHN(hid,field,val){
  const h=handlerOfNode(hid);
  h[field]=val;
  if(field==='subId')h.subType=agentType(val)||'';
  renderHandlerNode(hid);
  if(field==='name'&&store[hid].owner==='__ivr')refreshAllRows(); // every menu row names the fallback
  if(field==='action'||field==='subFallback')openInsp(hid);
}
function setHNMsg(hid,field,val){
  handlerOfNode(hid).msg[field]=val;
  if(field==='mode')openInsp(hid);
}
// Switching announcement mode clears names and audio on every key at this level.
function setMenuMode(id,mode){
  const s=store[id];if(s.menuMode===mode)return;
  const dirty=s.keyData.some(d=>d.name&&d.name.trim())||!!s.menuFile;
  if(dirty&&!confirm('Changing the announcement mode clears the name and audio on every key at this level. Continue?')){openInsp(id);return;}
  if(dirty){s.keyData.forEach(d=>{d.name='';});s.menuFile='';}
  s.menuMode=mode;renderRows(id);openInsp(id);
}
// The level audio file is shared by every key on the level.
function setMenuFile(id,val){
  const s=store[id];
  if(s.menuFile&&val&&val!==s.menuFile&&!confirm('This audio file is used by every key on this level. Replace it?')){openInsp(id);return;}
  s.menuFile=val;
}
function removeKeyFromInsp(id,idx){
  const t=targetOf(id,idx);
  if(t&&!confirm('Deleting this key also deletes the action and every menu under it. Continue?'))return;
  removeKey(id,idx);rebaseDraft(id);openInsp(id);
}
// One entry point for every delete: the Remove button, the kebab and the keyboard.
function removeNode(id){
  const t=typeOf(id);
  if(FIXED.includes(t)){toast('This node is always part of the IVR and can\u2019t be deleted.','err');return;}
  if(t==='invalid'||t==='noinput'){toast('Invalid and no selection stay attached to the menu.','err');return;}
  if(t==='handler'){resetHandler(id);return;}
  delNode(id);
}
function delNode(id){
  const kids=childrenOf(id).filter(c=>!['handler','invalid','noinput'].includes(typeOf(c)));
  if(kids.length&&!confirm('Deleting this node also deletes everything under it. Continue?'))return;
  const p=parentOf(id);
  deleteBranch(id); // closes the panel only if it was showing a deleted node
  if(p)renderRows(p);
}
// A handler is never removed outright; removing it restores the default.
function resetHandler(hid){
  if(!confirm('Remove this call action handler? It is replaced with the Default Action Handler.'))return;
  const own=store[hid].owner;
  if(own==='__ivr')ivrCfg.handler=newHandler();else store[own].handler=newHandler();
  renderHandlerNode(hid);refreshAllRows();
  rebaseDraft(hid);
  if(curInspId==hid)openInsp(hid);
  toast('Handler reset to Default Action Handler','ok');
}
function dupNode(id){
  const type=typeOf(id),s=store[id];
  if(FIXED.includes(type)||type==='handler'||type==='invalid'||type==='noinput')return;
  rebaseDraft(id); // the copy takes what is on screen, so that becomes saved
  const n=graph()[id];
  const nid=addNode(type,n.pos_x+30,n.pos_y+30);
  const inv=store[nid].invalidId,no=store[nid].noinputId;
  store[nid]=JSON.parse(JSON.stringify(s));
  if(inv)store[nid].invalidId=inv;if(no)store[nid].noinputId=no;
  store[nid].name=s.name+' (copy)';
  if(type==='dtmf'){
    // outputs are created by addKey, so rebuild them from the copied key list
    const keys=store[nid].keyData.slice();store[nid].keyData=[];
    stripFixPorts(nid);
    keys.forEach(k=>{store[nid].keyData.push(k);editor.addNodeOutput(nid);});
    addFixPorts(nid);renderRows(nid);
  }
  const el=document.querySelector('#node-'+nid+' .tt');if(el)el.textContent=store[nid].name;
  if(type==='message'||type==='voicemail'||type==='hangup'||HAS_WELCOME.includes(type))renderPrompt(nid);
  toast('Node duplicated','ok');
}

/* =========================================================================
   COLLAPSIBLE KEY BRANCHES
   A chevron on a wired key hides everything below it. Nodes slide into the
   key's port and fade; expanding reverses it. UI state only, not in the payload.
   ========================================================================= */
const collapsedKeys={}; // menuId -> {keyDigit:true}
function isCollapsed(menu,idx){const k=store[menu]?.keyData?.[idx]?.key;return !!(k&&collapsedKeys[menu]&&collapsedKeys[menu][k]);}
function setCollapsed(menu,idx,v){
  const k=store[menu]?.keyData?.[idx]?.key;if(!k)return;
  if(v){(collapsedKeys[menu]=collapsedKeys[menu]||{})[k]=true;}
  else if(collapsedKeys[menu]){delete collapsedKeys[menu][k];}
}
function subtreeIds(root){
  const out=[],seen=new Set();
  const walk=id=>{id=String(id);if(seen.has(id)||!graph()[id])return;seen.add(id);out.push(id);childrenOf(id).forEach(walk);};
  walk(root);return out;
}
function hiddenSet(){
  const h=new Set();
  Object.keys(graph()).forEach(id=>{
    if(typeOf(id)!=='dtmf')return;
    store[id].keyData.forEach((d,i)=>{
      if(!isCollapsed(id,i))return;
      const t=targetOf(id,i);if(t)subtreeIds(t).forEach(x=>h.add(x));
    });
  });
  return h;
}
// showAll=true reveals every node (used while the layout is computed).
function applyCollapse(showAll){
  const h=showAll?new Set():hiddenSet();
  Object.keys(graph()).forEach(id=>{
    const el=document.getElementById('node-'+id);if(el)el.classList.toggle('br-hide',h.has(String(id)));
  });
  cv.querySelectorAll('.connection').forEach(c=>{
    const a=[...c.classList].find(x=>x.startsWith('node_in_node-')),b=[...c.classList].find(x=>x.startsWith('node_out_node-'));
    const i=a?a.replace('node_in_node-',''):null,o=b?b.replace('node_out_node-',''):null;
    c.classList.toggle('br-hide',(i!==null&&h.has(i))||(o!==null&&h.has(o)));
  });
}
function branchAnchor(menu,idx){
  const el=document.getElementById('node-'+menu),row=el&&el.querySelectorAll('.rows .row')[idx],d=graph()[menu];
  if(!el||!row||!d)return[0,0];
  return[d.pos_x+el.offsetWidth,d.pos_y+yInNode(row,el)+row.offsetHeight/2];
}
function refreshWires(ids){ids.forEach(id=>editor.updateConnectionNodes('node-'+id));}
function wiresOf(id){return[...cv.querySelectorAll('.connection')].filter(c=>c.classList.contains('node_in_node-'+id)||c.classList.contains('node_out_node-'+id));}
function wiredKeys(menu){return store[menu].keyData.map((d,i)=>i).filter(i=>targetOf(menu,i));}
// Header toggle state: shown when the menu has wired keys; "on" when every one is collapsed.
function foldIcon(collapsed){
  return `<i class="ti ${collapsed?'ti-square-rounded-plus':'ti-square-rounded-minus'}" aria-hidden="true"></i>`;
}
function updateMenuToggle(menu){
  const el=document.getElementById('node-'+menu),b=el&&el.querySelector('.hd .mtg');if(!b)return;
  const w=wiredKeys(menu);
  b.classList.toggle('show',w.length>0);if(!w.length)return;
  const all=w.every(i=>isCollapsed(menu,i)),some=w.some(i=>isCollapsed(menu,i));
  const n=all?new Set(w.flatMap(i=>subtreeIds(targetOf(menu,i)))).size:0;
  b.classList.toggle('on',all);b.classList.toggle('part',some&&!all);
  b.setAttribute('aria-expanded',String(!all));
  b.setAttribute('aria-label',all?'Expand all branches':'Collapse all branches');
  b.title=all?'Show the '+n+' hidden node(s) under this menu':(some?'Hide the remaining branches':'Hide everything under this menu');
  b.innerHTML=foldIcon(all);
}
let branchBusy=false;
// Collapses (or expands) every branch hanging off one menu.
function toggleBranch(e,menuArg,keyIdx){
  if(e){e.stopPropagation();e.preventDefault();}
  if(branchBusy)return;
  let menu=menuArg;
  if(menu==null){const nd=e&&e.target.closest('.drawflow-node');menu=nd&&nd.id.replace('node-','');}
  if(menu==null||!store[menu])return;
  const keys=keyIdx!=null?[keyIdx].filter(i=>targetOf(menu,i)):wiredKeys(menu);if(!keys.length)return;
  const collapsing=!keys.every(i=>isCollapsed(menu,i));
  const before=hiddenSet();
  keys.forEach(i=>setCollapsed(menu,i,collapsing));
  const after=hiddenSet();
  const moving=collapsing?[...after].filter(x=>!before.has(x)):[...before].filter(x=>!after.has(x));
  if(curInspId!=null&&after.has(String(curInspId)))closeInsp();
  renderRows(menu);
  const data=graph(),info={};
  if(!collapsing)applyCollapse(); // reveal first, then slide out from the keys
  keys.forEach(i=>{
    const [ax,ay]=branchAnchor(menu,i);
    subtreeIds(targetOf(menu,i)).forEach(id=>{
      if(!moving.includes(id)||info[id])return;
      const el=document.getElementById('node-'+id),d=data[id];if(!el||!d)return;
      info[id]={el,ax,ay,ox:d.pos_x,oy:d.pos_y,w:el.offsetWidth,h:el.offsetHeight,wires:wiresOf(id)};
    });
  });
  const reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const dur=reduce||moving.length>80?0:320;
  const frame=raw=>{
    const ease=1-Math.pow(1-raw,3),p=collapsing?ease:1-ease;
    Object.keys(info).forEach(id=>{
      const n=info[id];
      n.el.style.left=(n.ox+(n.ax-n.w/2-n.ox)*p)+'px';
      n.el.style.top=(n.oy+(n.ay-n.h/2-n.oy)*p)+'px';
      n.el.style.transform='scale('+(1-0.6*p).toFixed(3)+')';
      n.el.style.opacity=(1-Math.pow(p,1.4)).toFixed(2);
      n.wires.forEach(w=>{w.style.opacity=(1-Math.pow(p,1.4)).toFixed(2);});
    });
    refreshWires(Object.keys(info).concat([String(menu)]));
  };
  const finish=()=>{
    Object.keys(info).forEach(id=>{
      const n=info[id];
      n.el.style.left=n.ox+'px';n.el.style.top=n.oy+'px';n.el.style.transform='';n.el.style.opacity='';
      n.wires.forEach(w=>{w.style.opacity='';});
    });
    applyCollapse();
    refreshWires(Object.keys(info).concat([String(menu)]));
    branchBusy=false;
  };
  branchBusy=true;
  frame(0);
  if(!dur){frame(1);finish();return;}
  let t0=null;
  const step=ts=>{
    if(t0===null)t0=ts;
    const raw=Math.min(1,(ts-t0)/dur);
    frame(raw);
    if(raw<1)requestAnimationFrame(step);else finish();
  };
  requestAnimationFrame(step);
}
// Open every collapsed branch that hides this node (no animation).
function revealNode(id){
  let guard=0;
  while(hiddenSet().has(String(id))&&guard++<20){
    let done=false;
    Object.keys(graph()).forEach(m=>{
      if(done||typeOf(m)!=='dtmf')return;
      store[m].keyData.forEach((d,i)=>{
        if(done||!isCollapsed(m,i))return;
        const t=targetOf(m,i);
        if(t&&subtreeIds(t).includes(String(id))){setCollapsed(m,i,false);renderRows(m);done=true;}
      });
    });
    if(!done)break;
  }
  applyCollapse();
  refreshWires(Object.keys(graph()));
}

/* =========================================================================
   AUTO-LAYOUT
   ========================================================================= */
function autoLayout(){
  const prev={x:editor.canvas_x,y:editor.canvas_y,z:editor.zoom};
  const data=graph();if(!Object.keys(data).length){toast('Nothing to layout','err');return;}
  const ids=Object.keys(data);
  applyCollapse(true); // lay everything out, then hide the collapsed branches again
  const g=new dagre.graphlib.Graph();g.setGraph({rankdir:'LR',nodesep:26,ranksep:80,marginx:40,marginy:40});g.setDefaultEdgeLabel(()=>({}));
  ids.forEach(id=>{const el=document.getElementById('node-'+id);g.setNode(id,{width:el.offsetWidth,height:el.offsetHeight});});
  ids.forEach(id=>{const outs=data[id].outputs;Object.keys(outs).forEach(oc=>outs[oc].connections.forEach(c=>g.setEdge(id,c.node)));});
  dagre.layout(g);
  g.nodes().forEach(id=>{const n=g.node(id);if(!n)return;setPos(id,n.x-n.width/2,n.y-n.height/2);});
  applyCollapse();
  showAfterLayout(prev);toast('Tidied layout','ok');
}
/* After a tidy: if the whole flow fits at a readable zoom, show all of it.
   Otherwise keep a readable zoom and pan to Incoming call so the flow can be
   followed from the start. The change of view is animated. */
const READABLE_ZOOM=0.65;
function setView(x,y,z){
  editor.canvas_x=x;editor.canvas_y=y;editor.zoom=z;editor.zoom_last_value=z;
  editor.precanvas.style.transform='translate('+x+'px, '+y+'px) scale('+z+')';
}
/* Mouse wheel zooms in and out around the pointer (pinch on a trackpad too). */
onInit(()=>{editor.zoom_min=0.1;editor.zoom_max=2;});
onInit(()=>cv.parentElement.addEventListener('wheel',e=>{
  if(!cv.contains(e.target)||e.target.closest('.helppop')||e.target.closest('.insp'))return;
  e.preventDefault();e.stopPropagation(); // replaces Drawflow's Ctrl+wheel handler
  const z0=editor.zoom;
  const z1=Math.min(editor.zoom_max,Math.max(editor.zoom_min,z0*Math.exp(-e.deltaY*(e.ctrlKey&&Math.abs(e.deltaY)<50?0.01:0.0015))));
  if(Math.abs(z1-z0)<1e-4)return;
  const c=cv.getBoundingClientRect(),cx=e.clientX-c.left,cy=e.clientY-c.top;
  const og=getComputedStyle(editor.precanvas).transformOrigin.split(' ').map(parseFloat),ox=og[0]||0,oy=og[1]||0;
  const wx=(cx-editor.canvas_x-ox)/z0+ox,wy=(cy-editor.canvas_y-oy)/z0+oy; // canvas point under the pointer
  setView(cx-ox-(wx-ox)*z1,cy-oy-(wy-oy)*z1,z1);
},{passive:false,capture:true}));
function showAfterLayout(prev){
  fitView();
  let to={x:0,y:0,z:editor.zoom};
  if(to.z<READABLE_ZOOM-1e-9&&FIX.entry!=null){
    const d=graph()[FIX.entry],el=document.getElementById('node-'+FIX.entry),z=Math.max(READABLE_ZOOM,editor.zoom_min);
    if(d&&el){
      const c=cv.getBoundingClientRect();
      // the canvas scales around its centre, so account for the transform origin
      const og=getComputedStyle(editor.precanvas).transformOrigin.split(' ').map(parseFloat),ox=og[0]||0,oy=og[1]||0;
      to={z,x:48-ox-(d.pos_x-ox)*z,y:c.height/2-oy-(d.pos_y+el.offsetHeight/2-oy)*z};
    }
  }
  const reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(reduce){setView(to.x,to.y,to.z);return;}
  setView(prev.x,prev.y,prev.z);
  const t0=performance.now(),dur=380;
  const step=now=>{
    const k=Math.min(1,(now-t0)/dur),e=1-Math.pow(1-k,3);
    setView(prev.x+(to.x-prev.x)*e,prev.y+(to.y-prev.y)*e,prev.z+(to.z-prev.z)*e);
    if(k<1)requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
// Back to no pan and 100%, then zoom out step by step until the whole flow
// is on screen (down to Drawflow's minimum zoom).
function fitView(){
  editor.canvas_x=0;editor.canvas_y=0;editor.zoom=1;editor.zoom_last_value=1;
  editor.precanvas.style.transform='translate(0px, 0px) scale(1)';
  const c=cv.getBoundingClientRect(),M=16;
  const fits=()=>[...cv.querySelectorAll('.drawflow-node:not(.br-hide)')]
    .every(el=>{const r=el.getBoundingClientRect();return r.left>=c.left+M&&r.top>=c.top+M&&r.right<=c.right-M&&r.bottom<=c.bottom-M;});
  let guard=0;
  while(!fits()&&editor.zoom>editor.zoom_min+1e-9&&guard++<10)editor.zoom_out();
}
function setPos(id,x,y){const d=graph()[id];if(!d)return;d.pos_x=x;d.pos_y=y;const el=document.getElementById('node-'+id);el.style.left=x+'px';el.style.top=y+'px';editor.updateConnectionNodes('node-'+id);}

/* =========================================================================
   CANVAS TOOLS AND MINIMAP
   ========================================================================= */
/* One zoom step is 10%, clamped to the editor's min and max (Drawflow's own
   zoom_out() can step one level past the minimum). */
function stepZoom(dir){
  const z=Math.min(editor.zoom_max,Math.max(editor.zoom_min,Math.round((editor.zoom+dir*0.1)*1000)/1000));
  if(Math.abs(z-editor.zoom)<1e-9)return;
  editor.zoom=z;editor.zoom_refresh();
}

/* Inline icons, so the toolbar does not depend on the Tabler font being loaded. */
const ICO_PLUS='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const ICO_MINUS='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>';
const ICO_MAP='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><path d="M9 3v15M15 6v15"/></svg>';

/* Zoom in, zoom percentage, zoom out and auto-layout, stacked on the left of the canvas. */
function attachTools(host){
  const bar=document.createElement('div');
  bar.className='ivr-tools';
  bar.innerHTML='<button type="button" data-a="in" title="Zoom in" aria-label="Zoom in">'+ICO_PLUS+'</button>'
    +'<div class="tl-pct" title="Zoom">100%</div>'
    +'<button type="button" data-a="out" title="Zoom out" aria-label="Zoom out">'+ICO_MINUS+'</button>'
    +'<button type="button" data-a="layout" title="Auto-layout" aria-label="Auto-layout"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="10" rx="2"/><rect x="14" y="3" width="7" height="6" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg></button>';
  host.appendChild(bar);
  Minimap.addLabel(bar.querySelector('.tl-pct'));
  ['mousedown','mouseup','dblclick','contextmenu','touchstart'].forEach(t=>bar.addEventListener(t,e=>e.stopPropagation()));
  bar.addEventListener('click',e=>{
    e.stopPropagation();
    const b=e.target.closest('button');if(!b)return;
    if(b.dataset.a==='layout')autoLayout();
    else stepZoom(b.dataset.a==='in'?1:-1);
  });
}

/* Overview of the whole flow with the visible area outlined. Click or drag on
   it to pan the canvas. The view maps to canvas coordinates the same way the
   wheel zoom does: local = (screen - canvas_x - origin) / zoom + origin. */
const Minimap=(function(){
  const W=190,H=124,PAD=10,LS='ivrMinimap';
  const labels=[];
  let ed,host,root,svg,nodesG,dim,vp,tg,zoomEl,raf=0,map=null,grab=null;

  function nodeRects(){
    return [...host.querySelectorAll('.drawflow-node')].filter(el=>el.offsetWidth>0).map(el=>({
      x:parseFloat(el.style.left)||0,y:parseFloat(el.style.top)||0,
      w:el.offsetWidth,h:el.offsetHeight,
      c:getComputedStyle(el).borderTopColor
    }));
  }
  function origin(){
    const og=getComputedStyle(ed.precanvas).transformOrigin.split(' ').map(parseFloat);
    return {x:og[0]||0,y:og[1]||0};
  }
  // visible area in canvas coordinates
  function viewport(){
    const z=ed.zoom||1,o=origin(),cw=host.clientWidth,ch=host.clientHeight;
    return {x:(-ed.canvas_x-o.x)/z+o.x,y:(-ed.canvas_y-o.y)/z+o.y,w:cw/z,h:ch/z};
  }
  function render(){
    raf=0;
    if(!ed)return;
    const pct=Math.round((ed.zoom||1)*100)+'%';
    zoomEl.textContent=pct;
    labels.forEach(l=>{l.textContent=pct;});
    if(root.classList.contains('min'))return;
    const rs=nodeRects();
    root.hidden=!rs.length;
    if(!rs.length){nodesG.innerHTML='';return;}
    const v=viewport();
    let x0=v.x,y0=v.y,x1=v.x+v.w,y1=v.y+v.h;
    rs.forEach(r=>{x0=Math.min(x0,r.x);y0=Math.min(y0,r.y);x1=Math.max(x1,r.x+r.w);y1=Math.max(y1,r.y+r.h);});
    const bw=Math.max(1,x1-x0),bh=Math.max(1,y1-y0);
    const s=Math.min((W-2*PAD)/bw,(H-2*PAD)/bh);
    const ox=(W-bw*s)/2,oy=(H-bh*s)/2;
    map={s,x0,y0,ox,oy};
    const X=x=>ox+(x-x0)*s,Y=y=>oy+(y-y0)*s;
    nodesG.innerHTML=rs.map(r=>'<rect x="'+X(r.x).toFixed(1)+'" y="'+Y(r.y).toFixed(1)+'" width="'+Math.max(2,r.w*s).toFixed(1)+'" height="'+Math.max(2,r.h*s).toFixed(1)+'" rx="1.5" fill="'+r.c+'" fill-opacity=".55" stroke="'+r.c+'" stroke-width=".8"/>').join('');
    const vx=X(v.x),vy=Y(v.y),vw=v.w*s,vh=v.h*s;
    vp.setAttribute('x',vx);vp.setAttribute('y',vy);vp.setAttribute('width',vw);vp.setAttribute('height',vh);
    dim.setAttribute('d','M0 0H'+W+'V'+H+'H0Z M'+vx+' '+vy+'h'+vw+'v'+vh+'h'+(-vw)+'Z');
  }
  function schedule(){if(!raf)raf=requestAnimationFrame(render);}

  // pan so that canvas point (lx, ly) sits at the centre of the visible area
  function centerOn(lx,ly){
    const z=ed.zoom||1,o=origin(),cw=host.clientWidth,ch=host.clientHeight;
    const x=cw/2-o.x-(lx-o.x)*z,y=ch/2-o.y-(ly-o.y)*z;
    ed.canvas_x=x;ed.canvas_y=y;
    ed.precanvas.style.transform='translate('+x+'px, '+y+'px) scale('+z+')';
  }
  function toCanvas(e){
    const r=svg.getBoundingClientRect();
    return {x:(e.clientX-r.left-map.ox)/map.s+map.x0,y:(e.clientY-r.top-map.oy)/map.s+map.y0};
  }
  function down(e){
    if(!map||e.button>0)return;
    e.preventDefault();e.stopPropagation();
    const p=toCanvas(e),v=viewport();
    // grabbing inside the outlined area keeps the grab point; elsewhere it jumps there
    grab=(p.x>=v.x&&p.x<=v.x+v.w&&p.y>=v.y&&p.y<=v.y+v.h)
      ?{x:p.x-(v.x+v.w/2),y:p.y-(v.y+v.h/2)}:{x:0,y:0};
    svg.setPointerCapture(e.pointerId);
    centerOn(p.x-grab.x,p.y-grab.y);
    schedule();
  }
  function move(e){
    if(!grab)return;
    const p=toCanvas(e);
    centerOn(p.x-grab.x,p.y-grab.y);
    schedule();
  }
  function up(e){grab=null;try{svg.releasePointerCapture(e.pointerId);}catch(_){}}

  function setMin(m){
    root.classList.toggle('min',m);
    tg.innerHTML=m?ICO_MAP:'&times;';
    tg.title=m?'Show minimap':'Hide minimap';
    tg.setAttribute('aria-label',tg.title);
    try{localStorage.setItem(LS,m?'0':'1');}catch(_){}
    schedule();
  }

  function attach(editorRef,hostEl){
    if(ed)return;
    ed=editorRef;host=hostEl;
    root=document.createElement('div');
    root.className='ivr-mm';
    root.innerHTML='<button type="button" class="mm-tg"></button>'
      +'<span class="mm-zoom" title="Zoom"></span>'
      +'<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Flow minimap"><g class="mm-nodes"></g><path class="mm-dim"></path><rect class="mm-vp"></rect></svg>';
    let maps=host.querySelector(':scope > .ivr-maps');
    if(!maps){maps=document.createElement('div');maps.className='ivr-maps';host.appendChild(maps);}
    maps.appendChild(root);
    tg=root.querySelector('.mm-tg');zoomEl=root.querySelector('.mm-zoom');svg=root.querySelector('svg');
    nodesG=root.querySelector('.mm-nodes');dim=root.querySelector('.mm-dim');vp=root.querySelector('.mm-vp');
    // keep the editor's own pan / select / zoom handlers away from the minimap
    ['mousedown','mouseup','click','dblclick','contextmenu','touchstart'].forEach(t=>root.addEventListener(t,e=>e.stopPropagation()));
    window.addEventListener('wheel',e=>{if(root.contains(e.target)){e.stopPropagation();e.preventDefault();}},{capture:true,passive:false});
    svg.addEventListener('pointerdown',down);
    svg.addEventListener('pointermove',move);
    svg.addEventListener('pointerup',up);
    svg.addEventListener('pointercancel',up);
    tg.addEventListener('click',()=>setMin(!root.classList.contains('min')));
    let hidden=false;
    try{hidden=localStorage.getItem(LS)==='0';}catch(_){}
    setMin(hidden);
    // redraw on pan / zoom (style on the canvas), node moves, add / remove, theme and size changes
    new MutationObserver(schedule).observe(ed.precanvas,{attributes:true,attributeFilter:['style','class'],childList:true,subtree:true});
    new MutationObserver(schedule).observe(document.body,{attributes:true,attributeFilter:['class']});
    if(window.ResizeObserver)new ResizeObserver(schedule).observe(host);
    window.addEventListener('resize',schedule);
    schedule();
  }
  return {attach,refresh:schedule,addLabel:el=>labels.push(el)};
})();

/* =========================================================================
   VALIDATION
   Runs in the spec's order: audio level, text key, root menu, profile name,
   empty branch. The POC-only structural checks (orphans, unwired keys) and
   the action-target checks run after those, since the spec performs them in
   the per-key dialog rather than on Save.
   ========================================================================= */
/* Every validation and wiring message, by code. init({messages}) replaces any
   of them with a string or a function(vars). {name}-style placeholders are
   filled from vars. */
const MESSAGES={
  // Save: whole flow
  menuRequired:'Please configure IVR menu.',
  audioFileMissing:'IVR audio mode selected. Please select audio file in "{name}".',
  rootMenuNoKey:'Please configure at least one key on the main menu.',
  ivrNameRequired:'Please enter IVR config name.',
  menuEmpty:'"{name}" IVR menu can\'t be empty. Please configure menu.',
  orphanNode:'"{name}" is not connected to the menu tree. Wire it to a key or delete it.',
  keyNoAction:'Key "{key}" has no action. Select an IVR action.',
  messageNotConnected:'Connect this message to the next action.',
  endNotConnected:'"{name}" is not connected. Wire it from a Not answered port.',
  // key announcements
  keyMessageRequired:'Please enter IVR menu message.',
  keyDigitMissing:'IVR menu key "{key}" is not present in your message. Please add it. ex:(Press {key} for Support)',
  keyMessageChars:'Invalid characters in menu message.',
  keyNameRequired:'Please enter menu name.',
  keyNameChars:'Invalid characters in menu name.',
  tooLong:'Value can\'t be more than {max} chars.',
  // node fields
  agentRequired:'Please select an agent in "{name}".',
  queueRequired:'Please select a queue in "{name}".',
  trunkRequired:'Please select an Elastic SIP Trunk in "{name}".',
  phoneDigits:'{label} requires digits.',
  phoneIndian:'{label} cannot be an Indian number on a {country} number.',
  phoneInvalid:'{label} is not a valid phone number.',
  audioRequired:'Please select an audio file for the {label}.',
  textRequired:'Please enter the {label}.',
  textChars:'Invalid characters in the {label}.',
  inNode:'{msg} (in "{name}")',
  inFallbackHandler:'{msg} (IVR fallback handler)',
  handlerNameRequired:'Please enter the call action handler name.',
  handlerSubRequired:'Please select a sub-agent or queue.',
  handlerTrunkRequired:'Please select an Elastic SIP Trunk for the handler.',
  // not-answered paths
  naAgentNeedsEnd:'Connect Not answered on "{name}" to Voicemail or Hangup.',
  naAgentOnlyEnd:'After a not-answered agent, "{name}" can only go to Voicemail or Hangup.',
  naAlreadyAction:'"{name}" is already the not-answered action. Do not wire another step.',
  naNotConnected:'Connect Not answered on "{name}" to a handler action.',
  naNoMore:'This node is already the not-answered action. Only Voicemail or Hangup can follow an agent.',
  naOnlyEnd:'After a not-answered action, only Voicemail or Hangup can be added.',
  naExtension:'An extension Not answered path can go to Voicemail, Hangup, Forward Number, or SIP Trunk.',
  naAllowed:'Connect Not answered to Voicemail, Hangup, Agent, Queue, Forward Number, or SIP Trunk.',
  // wiring and limits, shown while editing the canvas
  maxLevels:'You can\'t add more than {max} levels.',
  maxKeys:'You can\'t add new. All keys are assigned.',
  navOnRoot:'Go to previous and Go to main are not available on the main menu.',
  navOnce:'{label} is already used on this menu.',
  actionUnavailable:'This action is not available here.',
  wireHandler:'The call action handler is attached automatically.',
  wireLoop:'This would create a loop.',
  wireVoicemail:'Voicemail connects from a Not answered port.',
  wireHangup:'Hangup connects from a menu key, a message, or a Not answered port.',
  wireFixed:'Invalid and no selection are attached to the menu automatically.',
  wireMessage:'A message connects from a menu key.'
};
// Checks init({rules}) may switch off. The rest keep the saved ivrdata valid.
const OPTIONAL_RULES=['audioFileMissing','keyDigitMissing','keyMessageChars','keyNameChars','textChars',
  'ivrNameRequired','orphanNode','phoneIndian','phoneInvalid'];
let msgOverrides={},rulesOff={},validateHook=null,validateNodeHook=null,errorHook=null;
function t(code,vars){
  vars=vars||{};
  const o=msgOverrides[code];
  let s;
  if(typeof o==='function'){try{s=o(vars);}catch(e){console.error('DrawflowIVR message "'+code+'" failed:',e);}}
  else if(typeof o==='string')s=o;
  if(s==null)s=MESSAGES[code]!=null?MESSAGES[code]:code;
  return String(s).replace(/\{(\w+)\}/g,(m,k)=>vars[k]!=null?vars[k]:m);
}
function ruleOn(code){return !(OPTIONAL_RULES.includes(code)&&rulesOff[code]);}
function E(code,vars,extra){return Object.assign({code,msg:t(code,vars)},extra||{});}
function clearErrors(){
  document.querySelectorAll('.has-error').forEach(el=>el.classList.remove('has-error'));
  document.querySelectorAll('.field-err').forEach(el=>el.classList.remove('field-err'));
  document.querySelectorAll('.card-err').forEach(el=>el.classList.remove('card-err'));
  document.querySelectorAll('.errtip').forEach(el=>el.remove());
  document.querySelectorAll('.ivr-ui [aria-invalid="true"], [data-ivr-invalid]').forEach(el=>{
    el.removeAttribute('aria-invalid');el.removeAttribute('data-ivr-invalid');
    if(el.dataset.ivrDesc!=null){
      if(el.dataset.ivrDesc)el.setAttribute('aria-describedby',el.dataset.ivrDesc);else el.removeAttribute('aria-describedby');
      delete el.dataset.ivrDesc;
    }
  });
}
// Marks a control invalid and points its description at the error text.
function markInvalid(el,tipId){
  el.setAttribute('aria-invalid','true');el.setAttribute('data-ivr-invalid','');
  if(!tipId)return;
  if(el.dataset.ivrDesc==null)el.dataset.ivrDesc=el.getAttribute('aria-describedby')||'';
  el.setAttribute('aria-describedby',(el.dataset.ivrDesc+' '+tipId).trim());
}
function digitsOf(v){return(v||'').replace(/\D/g,'')}
function phoneError(v,label){
  const d=digitsOf(v);
  if(!d)return E('phoneDigits',{label});
  if(ruleOn('phoneIndian')&&NUMBER_COUNTRY!=='IN'&&d.startsWith('91')&&d.length>=12)
    return E('phoneIndian',{label,country:NUMBER_COUNTRY});
  if(ruleOn('phoneInvalid')&&(d.length<PHONE_MIN||d.length>PHONE_MAX))return E('phoneInvalid',{label,min:PHONE_MIN,max:PHONE_MAX});
  return null;
}
function msgError(m,label,required){
  const l=label.toLowerCase();
  if(m.mode==='audio')return m.file?null:E('audioRequired',{label:l});
  const txt=(m.text||'').trim();
  if(required&&!txt)return E('textRequired',{label:l});
  if((m.text||'').length>MAX_MSG)return E('tooLong',{max:MAX_MSG});
  if(ruleOn('textChars')&&txt&&RX_MULTILAN.test(m.text))return E('textChars',{label:l});
  return null;
}
// e from msgError / phoneError, with the node name added to the message
function inNode(e,name){return{...e,msg:t('inNode',{msg:e.msg,name})};}
function handlerError(h){
  if(!(h.name||'').trim())return E('handlerNameRequired',{},{field:'hName'});
  if(h.action==='subagent'&&!h.subId)return E('handlerSubRequired',{},{field:'hSubId'});
  if(h.action==='siptrunk'&&!h.trunkId)return E('handlerTrunkRequired',{},{field:'hTrunkId'});
  if(h.action==='forward'){
    const e=phoneError(h.fwd,'The handler forward number');
    if(e)return{...e,field:'hFwd'};
  }
  if(handlerNeedsMsg(h)){
    // hangup text may be empty; every other handler message is required
    const e=msgError(h.msg,handlerMsgLabel(h),h.action!=='hangup');
    if(e)return{...e,field:h.msg.mode==='audio'?'hMsgFile':'hMsgText'};
  }
  return null;
}

// Built-in checks first; the host's validate() runs only when they pass
// (a warning still lets it run, and its error wins over the warning).
function validateTree(){
  const e=builtInTreeError();
  if(e&&!e.warnOnly)return e;
  return runHook(validateHook,[hookCtx()])||e;
}
function builtInTreeError(){
  const data=graph();
  const ids=Object.keys(data);
  const menus=ids.filter(id=>typeOf(id)==='dtmf');
  if(!menus.length)return E('menuRequired',{},{nodeId:FIX.entry});

  // 1 — audio level: the product warns and still saves. Stop after the first
  // level so later menus are not also flagged.
  let audioWarn=null;
  if(ruleOn('audioFileMissing'))for(const id of menus){
    const s=store[id];
    if(s.menuMode==='audio'&&!s.menuFile){
      audioWarn=E('audioFileMissing',{name:s.name},{nodeId:id,field:'menuFile',warnOnly:true});
      break;
    }
  }
  // 2 — key announcement content
  for(const id of menus){
    for(let i=0;i<store[id].keyData.length;i++){
      const e=keyError(store[id],i);if(e)return{...e,nodeId:id};
    }
  }
  // 3 — root menu must carry a key when a menu exists
  const root=rootMenu();
  if(root&&!store[root].keyData.length)
    return E('rootMenuNoKey',{},{nodeId:root});
  // 4 — plan / licence checks belong here in the product; the POC has no licensing
  // 5 — profile name
  const name=getIvrName().trim();
  if(!name&&ruleOn('ivrNameRequired'))return E('ivrNameRequired',{},{field:'ivrName'});
  // 6 — every Play IVR node must have at least one key
  for(const id of menus){
    if(!store[id].keyData.length)
      return E('menuEmpty',{name:store[id].name},{nodeId:id});
  }
  // 7 — nothing may float free. Incoming call does not have to be the parent;
  // any parentless flow node is a valid start.
  if(ruleOn('orphanNode')){
    const seen=new Set();
    const walk=id=>{id=String(id);if(seen.has(id))return;seen.add(id);childrenOf(id).forEach(walk);};
    ids.forEach(id=>{if(!parentOf(id)&&typeOf(id)!=='handler')walk(id);});
    const orphan=ids.find(id=>!seen.has(id));
    if(orphan)return E('orphanNode',{name:store[orphan]?.name||'This node'},{nodeId:orphan});
  }
  // 8 — every key needs an action
  for(const id of menus){
    const s=store[id];
    for(let i=0;i<s.keyData.length;i++){
      if(!targetOf(id,i))
        return E('keyNoAction',{key:s.keyData[i].key},{nodeId:id,keyIdx:i,field:'action'});
    }
  }
  // 9 — the action nodes themselves
  for(const id of ids){
    const type=typeOf(id),s=store[id];if(!s)continue;
    const fe=fieldsError(id);if(fe)return{...fe,nodeId:id};
    if(type==='message'&&!targetOf(id,0))
      return E('messageNotConnected',{name:s.name},{nodeId:id});
    if(NA_ENDS.includes(type)&&!parentOf(id))
      return E('endNotConnected',{name:s.name},{nodeId:id});
    if(HAS_HANDLER.includes(type)){
      const e=naError(id);
      if(e)return e;
    }
  }
  // 10 — IVR-level: invalid key, no key, the handler answering both, greeting
  const inv=msgError(ivrCfg.invalid,'Invalid Selection message',true);
  if(inv)return{...inv,nodeId:store[root]?.invalidId,field:ivrCfg.invalid.mode==='audio'?'invalidFile':'invalidText'};
  const nos=msgError(ivrCfg.noinput,'No Selection message',true);
  if(nos)return{...nos,nodeId:store[root]?.noinputId,field:ivrCfg.noinput.mode==='audio'?'noinputFile':'noinputText'};
  const he=handlerError(ivrCfg.handler);
  if(he)return{code:he.code,msg:t('inFallbackHandler',{msg:he.msg})};
  const g=store[FIX.entry].wel,ge=msgError(g,'Greeting',false);
  if(ge)return{...ge,nodeId:FIX.entry,field:g.mode==='audio'?'welFile':'welText'};
  return audioWarn;
}
// One key's announcement, per the spec's menu dialog rules.
function keyError(s,i){
  const d=s.keyData[i],n=(d.name||'').trim();
  if(s.menuMode==='text'){
    if(!n)return E('keyMessageRequired',{key:d.key},{keyIdx:i});
    if(ruleOn('keyDigitMissing')&&!d.name.includes(d.key))return E('keyDigitMissing',{key:d.key},{keyIdx:i});
    if(d.name.length>MAX_MSG)return E('tooLong',{max:MAX_MSG},{keyIdx:i});
    if(ruleOn('keyMessageChars')&&RX_MULTILAN.test(d.name))return E('keyMessageChars',{key:d.key},{keyIdx:i});
  } else {
    if(!n)return E('keyNameRequired',{key:d.key},{keyIdx:i});
    if(ruleOn('keyNameChars')&&!RX_AUDIONAME.test(d.name))return E('keyNameChars',{key:d.key},{keyIdx:i});
  }
  return null;
}
// The fields an action node carries in its own panel.
function fieldsError(id){
  const ty=typeOf(id),s=store[id],name=s.name;
  if(ty==='agent'&&!s.agentId)return E('agentRequired',{name},{field:'agentId'});
  if(ty==='queue'&&!s.queueId)return E('queueRequired',{name},{field:'queueId'});
  if(ty==='siptrunk'&&!s.trunkId)return E('trunkRequired',{name},{field:'trunkId'});
  if(ty==='forward'){const e=phoneError(s.fwd,'Forward number');if(e)return{...inNode(e,name),field:'fwd'};}
  if(ty==='message'){
    const e=msgError(s.wel,'Message',true);
    if(e)return{...e,field:s.wel.mode==='audio'?'welFile':'welText'};
  }
  if(HAS_WELCOME.includes(ty)){
    const e=msgError(s.wel,'Welcome message',false);
    if(e)return{...inNode(e,name),field:s.wel.mode==='audio'?'welFile':'welText'};
  }
  if(ty==='voicemail'){
    const e=msgError(s.msg,'Voicemail greeting',true);
    if(e)return{...inNode(e,name),field:s.msg.mode==='audio'?'hMsgFile':'hMsgText'};
  }
  if(ty==='hangup'){
    const e=msgError(s.msg,'Hangup message',false);
    if(e)return{...inNode(e,name),field:s.msg.mode==='audio'?'hMsgFile':'hMsgText'};
  }
  return null;
}
function naError(id){
  const s=store[id],dest=targetOf(id,0),name=s.name,canvas={nodeId:id,canvasOnly:true};
  if(isHandlerTarget(id)){
    if(['agent','queue','siptrunk'].includes(typeOf(id))){
      if(!dest)return E('naAgentNeedsEnd',{name},canvas);
      if(!NA_NESTED.includes(typeOf(dest)))return E('naAgentOnlyEnd',{name},canvas);
    } else if(dest){
      return E('naAlreadyAction',{name},canvas);
    }
    return null;
  }
  if(!dest)return E('naNotConnected',{name},canvas);
  const reject=naReject(id,dest);
  if(reject)return{code:'naRejected',msg:reject,...canvas};
  return null;
}
// What the panel's Save checks: only what that panel can edit, then the host's validateNode().
function validateNode(id){
  return builtInNodeError(id)||runHook(validateNodeHook,[nodeView(id),hookCtx()]);
}
function builtInNodeError(id){
  const ty=typeOf(id),s=store[id];
  if(ty==='dtmf'){
    if(ruleOn('audioFileMissing')&&s.menuMode==='audio'&&!s.menuFile)return E('audioFileMissing',{name:s.name},{field:'menuFile'});
    for(let i=0;i<s.keyData.length;i++){const e=keyError(s,i);if(e)return e;}
    for(let i=0;i<s.keyData.length;i++)
      if(!targetOf(id,i))return E('keyNoAction',{key:s.keyData[i].key},{keyIdx:i,field:'action'});
    return null;
  }
  if(ty==='handler')return handlerError(handlerOfNode(id));
  if(ty==='invalid'||ty==='noinput'){
    const m=ivrCfg[s.ref],e=msgError(m,META[ty].title+' message',true);
    return e?{...e,field:s.ref+(m.mode==='audio'?'File':'Text')}:null;
  }
  if(ty==='entry'){
    const e=msgError(s.wel,'Greeting',false);
    if(e)return{...e,field:s.wel.mode==='audio'?'welFile':'welText'};
  }
  if(ty==='message'&&!targetOf(id,0))return E('messageNotConnected',{name:s.name});
  return fieldsError(id);
}

/* ---- host validation hooks ---------------------------------------------- */
// A copy of one node's data, so hooks can read but not change the flow.
function nodeView(id){
  id=String(id);if(!store[id])return null;
  return Object.assign(JSON.parse(JSON.stringify(store[id])),{id,type:typeOf(id)});
}
function hookCtx(){
  const nodes=Object.keys(graph()).map(nodeView).filter(Boolean);
  return{
    nodes,
    node:id=>nodeView(id),
    nodesOfType:type=>nodes.filter(n=>n.type===type),
    parentOf:id=>{const p=parentOf(id);return p!=null?String(p):null;},
    childrenOf:id=>childrenOf(id).map(String),
    ivrName:getIvrName(),
    limits:{maxKeys:MAX_KEYS,maxLevels:MAX_LEVELS,maxMessage:MAX_MSG,maxName:MAX_NAME,phoneMin:PHONE_MIN,phoneMax:PHONE_MAX},
    toIvrData:()=>toIvrData()
  };
}
// A hook returns null when fine, a message string, or {msg, nodeId?, field?, keyIdx?, warnOnly?}.
function runHook(fn,args){
  if(!fn)return null;
  let r;
  try{r=fn(...args);}catch(e){console.error('DrawflowIVR validation hook failed:',e);return null;}
  if(!r)return null;
  if(typeof r==='string')return{code:'custom',msg:r};
  if(typeof r==='object'&&r.msg)return{code:'custom',...r,nodeId:r.nodeId!=null?String(r.nodeId):undefined};
  return null;
}
// Shows a validation error. Returns false when the host's onValidationError
// asked to skip the built-in highlighting.
function reportError(err,source){
  if(!errorHook){toast(err.msg,'err');return true;}
  let r;
  try{r=errorHook(err,{source});}catch(e){console.error('DrawflowIVR onValidationError failed:',e);}
  return r!==false;
}

function markFieldError(err){
  setTimeout(()=>{
    let el=null,host=null;
    if(err.keyIdx!=null){
      host=document.querySelector(`#ivr-iBody .k[data-ki="${err.keyIdx}"]`);
      el=err.field?host?.querySelector(`[data-field="${err.field}"]`):null;
      el=el||host?.querySelector('textarea,input');
      if(host)host.classList.add('card-err');
    } else if(err.field){
      el=document.querySelector(`#ivr-iBody [data-field="${err.field}"]`);
      host=el?.closest('.fieldwrap')||el?.closest('.grp')||el?.parentElement;
    }
    if(el&&el.classList.contains('rpick-native'))el=el.nextElementSibling?.querySelector('.rpick-val')||el;
    let tip=null;
    if(host){
      tip=document.createElement('div');tip.className='errtip';tip.textContent=err.msg;tip.id='ivr-err'+(++a11ySeq);
      host.appendChild(tip);host.scrollIntoView({behavior:'smooth',block:'center'});
    }
    if(el){el.classList.add('field-err');markInvalid(el,tip&&tip.id);el.focus();}
  },80);
}

function saveIvr(){
  // What is on screen is what gets saved; the full check below covers every node.
  closeInsp();clearErrors();
  const err=validateTree();
  if(err&&!err.warnOnly){
    if(!reportError(err,'save'))return;
    if(err.field==='ivrName'){
      if(nameInput){nameInput.classList.add('has-error');markInvalid(nameInput);nameInput.focus();}
      return;
    }
    if(err.nodeId){
      revealNode(err.nodeId);
      const el=document.getElementById('node-'+err.nodeId);
      if(el)el.scrollIntoView({behavior:'smooth',block:'center'});
      if(err.canvasOnly){
        if(el){el.classList.add('has-error');markInvalid(el);el.focus();}
        return;
      }
      setTimeout(()=>{
        if(err.keyIdx!=null)inspKeyForce=err.keyIdx;
        // openInsp clears every highlight, so ring the node after it renders
        openInsp(err.nodeId);
        document.getElementById('node-'+err.nodeId)?.classList.add('has-error');
        markFieldError(err);
      },180);
    }
    return;
  }
  const data=toIvrData();
  if(saveHook)saveHook(data);
  else{
    document.getElementById('ivr-drawerTitle').textContent='ivrdata payload';
    document.getElementById('ivr-out').textContent=JSON.stringify(data,null,2);
    document.getElementById('ivr-drawer').classList.add('open');
  }
  if(err&&err.warnOnly){
    if(reportError(err,'save')&&err.nodeId)document.getElementById('node-'+err.nodeId)?.classList.add('has-error');
  } else {
    toast('Saved successfully','ok');
  }
  return data;
}

/* =========================================================================
   PAYLOAD
   ========================================================================= */
function msgOut(m){
  return m.mode==='audio'
    ? {mode:'audio',audioId:m.file||''}
    : {mode:'text',message:m.text||'',audioLanguage:m.lang,audioVoice:m.voice};
}
function handlerFrom(id){
  const dest=targetOf(id,0);if(!dest)return null;
  const dt=typeOf(dest),ds=store[dest];
  if(dt==='voicemail')return{name:ds.name||'Voicemail',action:'voicemail',msg:ds.msg||newMsg('')};
  if(dt==='hangup')return{name:ds.name||'Hangup',action:'hangup',msg:ds.msg||newMsg('')};
  if(dt==='forward')return{name:ds.name||'Forward',action:'forward',fwd:ds.fwd||'',msg:newMsg('')};
  if(dt==='siptrunk')return{name:ds.name||'SIP Trunk',action:'siptrunk',trunkId:ds.trunkId||'',msg:newMsg('')};
  if(dt==='agent'||dt==='queue'){
    const fb=targetOf(dest,0),ft=fb?typeOf(fb):'voicemail';
    return{
      name:ds.name||'Sub-agent',
      action:'subagent',
      subId:dt==='agent'?ds.agentId:ds.queueId,
      subType:dt==='agent'?'agent':'group',
      subFallback:ft==='hangup'?'hangup':'voicemail',
      msg:(fb&&store[fb]?.msg)||newMsg(''),
      fwd:'',trunkId:''
    };
  }
  return null;
}
function handlerOut(h){
  const o={name:h.name||'',actionType:h.action};
  if(h.action==='forward')o.forwardNumber=digitsOf(h.fwd);
  if(h.action==='siptrunk')o.sipTrunkId=h.trunkId||'';
  if(h.action==='subagent'){
    const t=h.subType||agentType(h.subId)||(h.subId?'agent':'');
    o.agentId=t==='agent'?h.subId:'';
    o.groupId=t==='group'?h.subId:'';
    o.fallbackActionType=h.subFallback;
  }
  if(handlerNeedsMsg(h))o.message=msgOut(h.msg);
  return o;
}
function toIvrData(){
  const levels={};
  function build(id,path){
    const s=store[id],menus=[];
    s.keyData.forEach((d,i)=>{
      const raw=targetOf(id,i);if(!raw)return; // validation guarantees a target
      const welcome=typeOf(raw)==='message'?raw:null;
      const t=welcome?targetOf(welcome,0):raw;
      if(!t)return;
      const tt=typeOf(t),ts=store[t];
      const entry={key:d.key,name:d.name||'',actionType:META[tt].action};
      if(s.menuMode==='text'){entry.audioLanguage=d.lang;entry.audioVoice=d.voice;}
      if(welcome)entry.welcomeMessage=msgOut(store[welcome].wel);
      else if(tt==='dtmf')entry.welcomeMessage=msgOut(newMsg(''));
      else       if(HAS_WELCOME.includes(tt))entry.welcomeMessage=msgOut(ts.wel);
      else if(tt==='hangup')entry.welcomeMessage=msgOut(ts.msg); // optional goodbye played before the call ends
      if(HAS_HANDLER.includes(tt)){
        const h=handlerFrom(t);
        if(h)entry.callActionHandler=handlerOut(h);
      }
      if(tt==='agent'){entry.agentId=ts.agentId||'';entry.groupId='';}
      if(tt==='queue'){entry.agentId='';entry.groupId=ts.queueId||'';}
      if(tt==='extension')entry.collectDigits=Number(ts.digits)||3;
      if(tt==='forward')entry.forwardNumber=digitsOf(ts.fwd);
      if(tt==='siptrunk')entry.sipTrunkId=ts.trunkId||'';
      menus.push(entry);
      if(tt==='dtmf')build(t,path+d.key);
    });
    levels[path]={menuType:s.menuMode,menuFile:s.menuFile||'',menus};
  }
  const root=rootMenu();
  if(root)build(root,'0');
  return {
    ivr:{
      name:getIvrName(),
      // The product reads this field on save but renders no input for it, so
      // the profile-level welcome is always empty. Number-page Welcome is separate.
      welcome:{mode:'text',message:''},
      invalidSelection:msgOut(ivrCfg.invalid),
      noSelection:msgOut(ivrCfg.noinput),
      callActionHandler:handlerOut(ivrCfg.handler),
      ...levels
    }
  };
}

/* =========================================================================
   HELPERS
   ========================================================================= */
let toastT;
function toast(msg,kind){
  const t=document.getElementById('ivr-toast');
  t.setAttribute('aria-live',kind==='err'?'assertive':'polite');
  // cleared first so a repeated message is announced again
  t.textContent='';setTimeout(()=>{t.textContent=msg;},50);
  t.className='toast show'+(kind?(' '+kind):'');
  clearTimeout(toastT);toastT=setTimeout(()=>t.className='toast',3200);
}
function escapeHtml(s){return String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}

/* =========================================================================
   FIXED NODES
   The page opens with Incoming call only. The first DTMF menu the user adds
   wires itself under that node.
   ========================================================================= */
function initFixed(){
  FIX.entry=addNode('entry',80,80);
}

/* =========================================================================
   SAMPLE IVR — a complete small-business flow that passes every check
   ========================================================================= */
function nameNode(id,name){store[id].name=name;const el=document.querySelector('#node-'+id+' .tt');if(el)el.textContent=name;}
function loadSample(){
  const userNodes=Object.keys(graph()).filter(id=>!FIXED.includes(typeOf(id)));
  const r=rootMenu();
  if((userNodes.length>1||(r&&store[r].keyData.length))&&!confirm('Replace the current flow with the sample IVR?'))return;
  closeInsp();
  Object.keys(collapsedKeys).forEach(k=>delete collapsedKeys[k]);
  userNodes.forEach(id=>{editor.removeNodeId('node-'+id);delete store[id];});

  setIvrName('Acme Corp Main Line');
  store[FIX.entry].wel=newMsg('Thank you for calling Acme Corp. Please listen to the following options.');
  ivrCfg.invalid=newMsg('Sorry, that is not a valid option.');
  ivrCfg.noinput=newMsg('Sorry, we did not receive your selection.');
  ivrCfg.handler=Object.assign(newHandler(),{name:'Front desk voicemail',
    msg:newMsg('Sorry, no one is available right now. Please leave a message after the tone.')});
  renderCard(FIX.entry);
  const audioMsg=file=>Object.assign(newMsg(''),{mode:'audio',file});

  const wireNa=(from,type,name,fields)=>{
    const dest=addNode(type,0,0);
    if(name)nameNode(dest,name);
    if(fields)Object.assign(store[dest],fields);
    if(store[dest].msg)renderPrompt(dest);
    editor.addConnection(from,dest,'output_1','input_1');
    return dest;
  };
  // a key that routes to an action node
  const act=(menu,key,text,type,name,fields,welcome)=>{
    addKey(menu,key,text);
    const n=addNode(type,0,0);nameNode(n,name);Object.assign(store[n],fields||{});
    if(welcome){store[n].wel=newMsg(welcome);renderPrompt(n);}
    if(type==='hangup')renderPrompt(n);
    editor.addConnection(menu,n,'output_'+store[menu].keyData.length,'input_1');
    return n;
  };
  // a key that plays a nested menu, wired straight to it
  const sub=(menu,key,text,welcome,name)=>{
    addKey(menu,key,text);
    const m=addNode('dtmf',0,0);nameNode(m,name);
    editor.addConnection(menu,m,'output_'+store[menu].keyData.length,'input_1');
    return m;
  };
  // a key that speaks a Message node before the nested menu
  const subMsg=(menu,key,text,spoken,name)=>{
    addKey(menu,key,text);
    const w=addNode('message',0,0);store[w].wel=newMsg(spoken);renderPrompt(w);
    const m=addNode('dtmf',0,0);nameNode(m,name);
    editor.addConnection(menu,w,'output_'+store[menu].keyData.length,'input_1');
    editor.addConnection(w,m,'output_1','input_1');
    return m;
  };

  const main=addNode('dtmf',0,0);nameNode(main,'Main menu');
  editor.addConnection(FIX.entry,main,'output_1','input_1');
  const sales=act(main,'1','Press 1 for Sales','queue','Sales',{queueId:'gr_01'},'Connecting you to our sales team.');
  wireNa(sales,'voicemail','Sales voicemail',{msg:newMsg('Our sales team is busy right now. Please leave a message and we will call you back.')});
  const support=sub(main,'2','Press 2 for Support','You have reached customer support.','Support menu');
  const ext=act(main,'3','Press 3 to dial an extension','extension','Staff extension',{digits:3},'Please enter the extension number now.');
  wireNa(ext,'voicemail','Extension voicemail',{msg:newMsg('That extension is not available. Please leave a message after the tone.')});
  const chicago=act(main,'4','Press 4 for our Chicago office','siptrunk','Chicago office',{trunkId:'tr_01'});
  store[chicago].wel=audioMsg('aud_002');renderPrompt(chicago);
  wireNa(chicago,'hangup','Chicago hangup',{msg:newMsg('Sorry, the Chicago office is closed.')});
  const account=subMsg(main,'5','Press 5 for account services','Welcome to account services.','Account menu');
  act(main,'8','Press 8 to end the call','hangup','End call',{msg:newMsg('Thank you for calling Acme Corp. Goodbye.')});
  act(main,'0','Press 0 for the after-hours emergency line','forward','Emergency line',{fwd:'+1 415 555 0199'});
  act(main,'9','Press 9 to hear these options again','repeat','Repeat menu');

  const billing=act(support,'1','Press 1 for billing questions','agent','Billing',{agentId:'ag_02'},'Transferring you to billing.');
  const backup=wireNa(billing,'agent','Billing backup',{agentId:'ag_03'});
  wireNa(backup,'voicemail','Billing voicemail',{msg:newMsg('Billing is busy right now. Please leave a message after the tone.')});
  const tech=act(support,'2','Press 2 for technical help','queue','Tech support',{queueId:'gr_02'},'Please hold for the next available technician.');
  wireNa(tech,'forward','Tech overflow line',{fwd:'+1 415 555 0123'});
  // Main (L1) -> Support (L2) -> Product help (L3) -> Hardware (L4) -> Warranty (L5, max depth)
  const product=subMsg(support,'3','Press 3 for product help','Let us find the right product team for you.','Product help menu');
  const hardware=sub(product,'1','Press 1 for hardware','','Hardware menu');
  const software=sub(product,'2','Press 2 for software','','Software menu');
  act(product,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(product,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(product,'9','Press 9 to hear these options again','repeat','Repeat menu');
  const router=act(hardware,'1','Press 1 for routers and modems','queue','Hardware support',{queueId:'gr_02'},'Connecting you to hardware support.');
  wireNa(router,'voicemail','Hardware voicemail',{msg:newMsg('Hardware support is busy. Please leave a message after the tone.')});
  const warranty=sub(hardware,'2','Press 2 for warranty and repairs','','Warranty menu');
  act(hardware,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(hardware,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(hardware,'9','Press 9 to hear these options again','repeat','Repeat menu');
  const wDesk=act(warranty,'1','Press 1 to check warranty status','extension','Warranty desk',{digits:4},'Please enter your four digit warranty desk extension.');
  wireNa(wDesk,'voicemail','Warranty voicemail',{msg:newMsg('The warranty desk is unavailable. Please leave a message.')});
  // Warranty is level 5 (the maximum), so its keys can only be actions
  const claimAgent=act(warranty,'2','Press 2 to file a claim','agent','Claims agent',{agentId:'ag_02'},'Transferring you to a claims agent.');
  wireNa(claimAgent,'hangup','Claims hangup',{msg:newMsg('Our claims team is unavailable. Please call back later.')});
  act(warranty,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(warranty,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(warranty,'9','Press 9 to hear these options again','repeat','Repeat menu');
  const swSupport=act(software,'1','Press 1 for app support','queue','Software support',{queueId:'gr_01'},'Connecting you to software support.');
  wireNa(swSupport,'forward','Software overflow',{fwd:'+1 415 555 0144'});
  act(software,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(software,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(software,'9','Press 9 to hear these options again','repeat','Repeat menu');
  act(support,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(support,'0','Press 0 to return to the main menu','gotomain','Back to main menu');
  act(support,'9','Press 9 to hear these options again','repeat','Repeat menu');

  // Account menu: audio prompt, a third level, an extension and a SIP trunk
  // Not answered path, plus voicemail with an audio greeting.
  store[account].menuMode='audio';
  store[account].menuFile='aud_003';
  const plans=sub(account,'1','Plans and pricing','','Plans menu');
  const acctAgent=act(account,'2','Account manager','agent','Account manager',{agentId:'ag_01'},'Connecting you to your account manager.');
  const overflow=wireNa(acctAgent,'siptrunk','Overflow trunk',{trunkId:'tr_02'});
  wireNa(overflow,'voicemail','Overflow voicemail',{msg:newMsg('Our account team is unavailable. Please leave a message.')});
  act(account,'8','Previous menu','gotoprev','Back to previous');
  act(account,'0','Main menu','gotomain','Back to main menu');
  act(account,'9','Repeat','repeat','Repeat menu');

  const planSales=act(plans,'1','Press 1 to talk to sales about plans','queue','Plans sales',{queueId:'gr_01'},'Connecting you to sales.');
  wireNa(planSales,'voicemail','Plans voicemail',{msg:audioMsg('aud_005')});
  // Plans -> Enterprise (L4) -> Contracts (L5)
  const enterprise=sub(plans,'2','Press 2 for enterprise plans','','Enterprise menu');
  const entSales=act(enterprise,'1','Press 1 for enterprise sales','agent','Enterprise sales',{agentId:'ag_01'},'Connecting you to enterprise sales.');
  wireNa(entSales,'voicemail','Enterprise voicemail',{msg:newMsg('Our enterprise team is unavailable. Please leave a message.')});
  const contracts=subMsg(enterprise,'2','Press 2 for contracts','Contracts and renewals.','Contracts menu');
  act(enterprise,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(enterprise,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(enterprise,'9','Press 9 to hear these options again','repeat','Repeat menu');
  const renewals=act(contracts,'1','Press 1 for renewals','siptrunk','Renewals trunk',{trunkId:'tr_01'},'Connecting you to renewals.');
  wireNa(renewals,'voicemail','Renewals voicemail',{msg:newMsg('Renewals is closed. Please leave a message.')});
  act(contracts,'2','Press 2 to speak to legal','forward','Legal line',{fwd:'+1 415 555 0166'});
  act(contracts,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(contracts,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(contracts,'9','Press 9 to hear these options again','repeat','Repeat menu');
  act(plans,'8','Press 8 for the previous menu','gotoprev','Back to previous');
  act(plans,'0','Press 0 for the main menu','gotomain','Back to main menu');
  act(plans,'9','Press 9 to hear these options again','repeat','Repeat menu');

  refreshAllRows();
  renderCard(FIX.entry);
  autoLayout();markFallbackWires();
  toast('Sample IVR loaded','ok');
}

/* =========================================================================
   IMPORT — rebuild the canvas from an ivrdata payload (the reverse of toIvrData)
   ========================================================================= */
let impOpener=null;
function openImport(){
  const a=document.activeElement;impOpener=a&&a!==document.body?a:null;
  document.getElementById('ivr-impErr').textContent='';document.getElementById('ivr-impBack').classList.add('open');
  document.getElementById('ivr-impText').focus();
}
function closeImport(){
  document.getElementById('ivr-impBack').classList.remove('open');
  const b=impOpener;impOpener=null;
  if(b&&b.isConnected)b.focus();
}
// The import dialog is modal: Tab stays inside it and Escape closes it.
onInit(()=>document.getElementById('ivr-impBack').addEventListener('keydown',e=>{
  if(e.key==='Escape'){e.preventDefault();closeImport();return;}
  if(e.key!=='Tab')return;
  const els=[...e.currentTarget.querySelectorAll(FOCUSABLE)].filter(el=>el.offsetParent!==null);
  if(!els.length)return;
  const first=els[0],last=els[els.length-1];
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
}));
function importFile(inp){
  const f=inp.files&&inp.files[0];if(!f)return;
  const r=new FileReader();
  r.onload=()=>{document.getElementById('ivr-impText').value=r.result;};
  r.readAsText(f);
}
function runImport(){
  const errEl=document.getElementById('ivr-impErr');
  let data;
  try{data=JSON.parse(document.getElementById('ivr-impText').value);}
  catch(e){errEl.textContent='Not valid JSON: '+e.message;return;}
  try{
    const msg=importIvr(data);
    if(msg===false)return; // user declined the replace prompt
    closeImport();
    toast('Imported. Press Save to validate.','ok');
  }catch(e){errEl.textContent=e.message;}
}
const ACTION_TO_TYPE={ivr:'dtmf',agent:'agent',extension:'extension',forwardnumber:'forward',elasticsiptrunk:'siptrunk',
  repeatcurrentmenu:'repeat',gotoprev:'gotoprev',gotomain:'gotomain',hangup:'hangup'};
function msgIn(o){
  if(!o)return newMsg('');
  return{mode:o.mode==='audio'?'audio':'text',text:o.message||'',file:o.audioId||'',
    lang:o.audioLanguage||'en-US',voice:o.audioVoice||'2'};
}
const msgHasContent=m=>!!m&&(m.mode==='audio'?!!m.file:!!(m.text||'').trim());
function handlerIn(o){
  const h=newHandler();if(!o)return h;
  h.name=o.name||h.name;h.action=o.actionType||'voicemail';
  h.fwd=o.forwardNumber||'';h.trunkId=o.sipTrunkId||'';
  h.subId=String(o.agentId||o.groupId||'');h.subType=o.groupId?'group':(o.agentId?'agent':'');h.subFallback=o.fallbackActionType||'voicemail';
  h.msg=o.message?msgIn(o.message):newMsg('');
  return h;
}
function importIvr(data){
  const ivr=data&&data.ivr?data.ivr:data;
  if(!ivr||typeof ivr!=='object'||!ivr['0']||!Array.isArray(ivr['0'].menus))
    throw new Error('Expected an ivrdata payload with a main menu under the "0" key.');

  const userNodes=Object.keys(graph()).filter(id=>!FIXED.includes(typeOf(id)));
  const r=rootMenu();
  if((userNodes.length>1||(r&&store[r].keyData.length))&&!confirm('Replace the current flow with the imported IVR?'))return false;
  closeInsp();
  Object.keys(collapsedKeys).forEach(k=>delete collapsedKeys[k]);
  userNodes.forEach(id=>{editor.removeNodeId('node-'+id);delete store[id];});

  setIvrName(ivr.name||'');
  if(ivr.invalidSelection)ivrCfg.invalid=msgIn(ivr.invalidSelection);
  if(ivr.noSelection)ivrCfg.noinput=msgIn(ivr.noSelection);
  ivrCfg.handler=handlerIn(ivr.callActionHandler);
  renderCard(FIX.entry);

  const link=(from,to,port)=>editor.addConnection(from,to,port||'output_1','input_1');
  const mk=(type,name,fields)=>{
    const n=addNode(type,0,0);
    if(name)nameNode(n,name);
    Object.assign(store[n],fields||{});
    if(type==='voicemail'||type==='hangup'||type==='message'||HAS_WELCOME.includes(type))renderPrompt(n);
    return n;
  };
  // The Not answered chain hanging off a routing node.
  const buildNa=(src,h)=>{
    if(!h)return;
    const a=h.actionType;
    if(a==='voicemail'||a==='hangup'){
      link(src,mk(a,h.name,{msg:msgIn(h.message)}));
    }else if(a==='forward'){
      link(src,mk('forward',h.name,{fwd:h.forwardNumber||''}));
    }else if(a==='siptrunk'){
      const t=mk('siptrunk',h.name,{trunkId:h.sipTrunkId||''});
      link(src,t);
      // The payload has no step after a fallback trunk; the builder asks for one.
      link(t,mk('voicemail','Voicemail',{}));
    }else if(a==='subagent'){
      const isGroup=!!h.groupId;
      const sub=mk(isGroup?'queue':'agent',h.name,isGroup?{queueId:String(h.groupId)}:{agentId:String(h.agentId||'')});
      link(src,sub);
      const fb=h.fallbackActionType==='hangup'?'hangup':'voicemail';
      link(sub,mk(fb,null,{msg:msgIn(h.message)}));
    }
  };
  const build=(path,menuId)=>{
    const lvl=ivr[path];if(!lvl)return;
    store[menuId].menuMode=lvl.menuType==='audio'?'audio':'text';
    store[menuId].menuFile=lvl.menuFile||'';
    (lvl.menus||[]).forEach(m=>{
      if(!addKey(menuId,String(m.key),m.name||''))return;
      const kd=store[menuId].keyData,d=kd[kd.length-1];
      if(m.audioLanguage)d.lang=m.audioLanguage;
      if(m.audioVoice)d.voice=m.audioVoice;
      const port='output_'+kd.length;
      let type=ACTION_TO_TYPE[m.actionType];
      if(!type)throw new Error(`Unknown actionType "${m.actionType}" on key ${m.key} (menu ${path}).`);
      if(type==='agent'&&m.groupId)type='queue';
      const wm=m.welcomeMessage?msgIn(m.welcomeMessage):null;
      if(type==='dtmf'){
        const sub=addNode('dtmf',0,0);removeKey(sub,0);
        if(msgHasContent(wm)){
          const w=mk('message',null,{wel:wm});
          link(menuId,w,port);link(w,sub);
        }else link(menuId,sub,port);
        build(path+m.key,sub);
        return;
      }
      const fields={};
      if(type==='agent')fields.agentId=String(m.agentId||'');
      if(type==='queue')fields.queueId=String(m.groupId||'');
      if(type==='extension')fields.digits=Number(m.collectDigits)||3;
      if(type==='forward')fields.fwd=m.forwardNumber||'';
      if(type==='siptrunk')fields.trunkId=m.sipTrunkId||'';
      if(HAS_WELCOME.includes(type)&&wm)fields.wel=wm;
      if(type==='hangup'&&wm)fields.msg=wm;
      const n=mk(type,null,fields);
      if(HAS_WELCOME.includes(type))renderPrompt(n);
      link(menuId,n,port);
      if(HAS_HANDLER.includes(type))buildNa(n,m.callActionHandler);
    });
  };
  const main=addNode('dtmf',0,0);removeKey(main,0);
  link(FIX.entry,main);
  build('0',main);

  refreshAllRows();renderCard(FIX.entry);autoLayout();markFallbackWires();
  resolveAgentNames();
}

/* =========================================================================
   MOUNT — the panels the editor needs, and the public API
   ========================================================================= */
function getIvrName(){return nameInput?nameInput.value:ivrNameVal;}
function setIvrName(v){ivrNameVal=v||'';if(nameInput){nameInput.value=ivrNameVal;nameInput.classList.remove('has-error');}}

/* Palette groups: [{section, color?, items:[{type, label?, color?, icon?, title?, nodeTitle?, hidden?, disabled?}]}].
   type must be a META key; label and color default to the META title and color.
   disabled is true or a reason string, shown as the tooltip and in the toast on click. */
const DEFAULT_PALETTE=[
  {section:'IVR Flow',items:[{type:'dtmf'}]},
  {section:'Message',items:[{type:'message'}]},
  {section:'Call Routing',items:[{type:'agent'},{type:'queue'},{type:'extension'},{type:'forward'},{type:'siptrunk'}]},
  {section:'If not answered',items:[{type:'voicemail'},{type:'hangup'}]},
  {section:'Menu Navigation',items:[{type:'gotoprev'},{type:'gotomain'},{type:'repeat'}]}
];
// fixed and internal nodes are created by the add-on, never from the palette
const NOT_IN_PALETTE=['entry','invalid','noinput','handler'];
let paletteEl=null;
function paletteHtml(groups){
  let first=true;
  const body=(groups||[]).map(g=>{
    const items=(g&&g.items||[]).filter(it=>{
      if(!it||it.hidden)return false;
      if(!META[it.type]||NOT_IN_PALETTE.includes(it.type)){console.warn('DrawflowIVR palette: unknown node type "'+(it&&it.type)+'" skipped.');return false;}
      return true;
    });
    if(!items.length)return '';
    const head=g.section?`<p class="pt${first?'':' sec'}">${escapeHtml(g.section)}</p>`:'';
    first=false;
    return head+items.map(it=>{
      const m=META[it.type],color=escapeHtml(it.color||g.color||m.color);
      const off=!!it.disabled,reason=typeof it.disabled==='string'?it.disabled:'Not available.';
      const tip=off?reason:(it.title||'');
      const mark=it.icon
        ?`<i class="pic ${escapeHtml(it.icon)}" style="color:${color}" aria-hidden="true"></i>`
        :`<span class="dot" style="background:${color}" aria-hidden="true"></span>`;
      const attrs=(it.title?` data-tip="${escapeHtml(it.title)}"`:'')
        +(it.nodeTitle?` data-node-title="${escapeHtml(String(it.nodeTitle).slice(0,MAX_NAME))}"`:'')
        +(off?' data-locked="1"':'')
        +(tip?` title="${escapeHtml(tip)}"`:'');
      return `<div class="drag${off?' off':''}" role="button" tabindex="0" aria-disabled="${off}" draggable="true" data-node="${it.type}"${attrs}>${mark} ${escapeHtml(it.label||m.title)}</div>`;
    }).join('');
  }).join('');
  return `<div class="palette" role="region" aria-label="Nodes. Press Enter on an item to add it to the canvas.">${body}</div>`;
}
function setLimits(l){
  if(!l)return;
  const int=(v,lo,hi,def)=>{const n=parseInt(v,10);return Number.isFinite(n)?Math.min(hi,Math.max(lo,n)):def;};
  MAX_KEYS=int(l.maxKeys,1,POOL.length,MAX_KEYS);
  MAX_LEVELS=int(l.maxLevels,1,50,MAX_LEVELS);
  MAX_MSG=int(l.maxMessage,1,100000,MAX_MSG);
  MAX_NAME=int(l.maxName,1,1000,MAX_NAME);
  PHONE_MIN=int(l.phoneMin,1,30,PHONE_MIN);
  PHONE_MAX=int(l.phoneMax,PHONE_MIN,30,Math.max(PHONE_MAX,PHONE_MIN));
}
function setPalette(groups){
  if(!paletteEl)return;
  paletteEl.innerHTML=paletteHtml(Array.isArray(groups)?groups:DEFAULT_PALETTE);
  if(editor&&editor.precanvas)refreshPalette();
}

const KEYS_HELP='Keyboard: Tab moves through the nodes. Enter opens a node\u2019s settings, Shift+F10 its menu, and Delete removes it. With the canvas focused, the arrow keys pan and + and - zoom.';
const HELP_HTML=`<button type="button" class="helpbtn" title="Tips" aria-label="Tips" aria-expanded="false" aria-controls="ivr-helpPop" onclick="DrawflowIVR.h.toggleHelp(event)">?</button>
<div class="helppop" id="ivr-helpPop">Wire Not answered to Voicemail, Hangup, or another Agent, or pick it under When not answered in the node\u2019s settings. After a not-answered agent, only Voicemail or Hangup can follow. Right-click a wire to remove it.<br><br>${KEYS_HELP}</div>
<p class="ivr-sr" id="ivr-cvHelp">${KEYS_HELP}</p>`;

const INSP_HTML=`<aside class="insp" id="ivr-insp" role="dialog" aria-modal="false" aria-labelledby="ivr-iTitle">
  <div class="ih"><span id="ivr-iBadge" aria-hidden="true" style="width:24px;height:24px;border-radius:6px;background:var(--zv-blue-lighter);color:var(--ivr-accent-ink);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600">#</span><b id="ivr-iTitle">Edit</b><button type="button" class="x" aria-label="Close panel" onclick="DrawflowIVR.h.requestClose()">&times;</button></div>
  <div class="ic2" id="ivr-iBody"></div>
  <div class="ift" id="ivr-iFoot"></div>
</aside>`;

const BODY_HTML=`<div class="drawer" id="ivr-drawer"><div class="dh"><span id="ivr-drawerTitle">ivrdata</span><span style="flex:1"></span><button onclick="document.getElementById('ivr-drawer').classList.remove('open')">close</button></div><pre id="ivr-out"></pre></div>
<div class="impback" id="ivr-impBack"><div class="impbox" role="dialog" aria-modal="true" aria-labelledby="ivr-impTitle">
  <div class="mhdr"><h3 id="ivr-impTitle">Import ivrdata JSON</h3><button type="button" class="mx" onclick="DrawflowIVR.h.closeImport()" aria-label="Close">&times;</button></div>
  <div class="mbody">
    <p>Paste the payload that Save produces (with or without the outer <code>ivr</code> key), or choose a .json file. The canvas is rebuilt from it.</p>
    <textarea id="ivr-impText" aria-label="ivrdata JSON" spellcheck="false" placeholder='{"ivr":{"name":"My IVR","0":{"menuType":"text","menus":[...]}}}'></textarea>
    <div class="imperr" id="ivr-impErr" role="alert"></div>
    <input type="file" id="ivr-impFile" aria-label="Choose a JSON file" accept=".json,application/json" onchange="DrawflowIVR.h.importFile(this)">
  </div>
  <div class="mfoot">
    <button onclick="document.getElementById('ivr-impText').value=JSON.stringify(DrawflowIVR.h.toIvrData(),null,2)">Fill from current canvas</button>
    <span style="flex:1"></span>
    <button onclick="DrawflowIVR.h.closeImport()">Cancel</button>
    <button class="primary" onclick="DrawflowIVR.h.runImport()">Import</button>
  </div>
</div></div>
<div class="toast" id="ivr-toast" role="status" aria-live="polite" aria-atomic="true"></div>`;

// Back to a blank IVR: only Incoming call, default messages, no name. No prompt.
function resetIvr(){
  closeInsp();clearErrors();
  Object.keys(collapsedKeys).forEach(k=>delete collapsedKeys[k]);
  Object.keys(graph()).filter(id=>!FIXED.includes(typeOf(id))).forEach(id=>{editor.removeNodeId('node-'+id);delete store[id];});
  setIvrName('');
  ivrCfg.invalid=newMsg('Sorry, that is not a valid option.');
  ivrCfg.noinput=newMsg('Sorry, I did not get your selection.');
  ivrCfg.handler=newHandler();
  store[FIX.entry].wel=newMsg(DEFAULT_GREETING);renderCard(FIX.entry);
  setPos(FIX.entry,80,80);setView(0,0,1);
  refreshAllRows();
}

function replaceList(list,items){if(Array.isArray(items)){list.length=0;list.push(...items.map(x=>({...x,id:String(x.id)})));}}

/* ---- agents and queues --------------------------------------------------
   AGENTS is a cache: entries with type 'agent' fill the agent pickers and
   type 'group' the queue pickers. With paged data it only needs the entries
   loaded so far; ids are kept on the nodes whether or not they are cached. */
function agentType(id){const a=id&&AGENTS.find(x=>x.id===String(id));return a?a.type:'';}
function normAgents(items,type){
  const kind=t=>t==='group'||t==='queue'?'group':'agent';
  return (items||[]).map(a=>({id:String(a.id),name:a.name!=null?String(a.name):String(a.id),type:kind(a.type||type)}));
}
function refreshOpenPanel(){if(curInspId!=null&&graph()[curInspId])openInsp(curInspId);}
function addAgents(items,type){
  normAgents(items,type||'agent').forEach(a=>{
    const i=AGENTS.findIndex(x=>x.id===a.id);
    if(i>=0)AGENTS[i]=a;else AGENTS.push(a);
  });
}
// agents: a combined list (queues marked type 'group') replaces everything;
// otherwise agents and queues each replace only their own kind.
function setLookups(o,keepPanel){
  o=o||{};
  if(Array.isArray(o.agents)||Array.isArray(o.queues)){
    const combined=Array.isArray(o.agents)&&o.agents.some(a=>a.type==='group'||a.type==='queue');
    let next=AGENTS.slice();
    if(Array.isArray(o.agents))next=combined?normAgents(o.agents,'agent'):next.filter(a=>a.type!=='agent').concat(normAgents(o.agents,'agent'));
    if(Array.isArray(o.queues))next=next.filter(a=>a.type!=='group').concat(normAgents(o.queues,'group'));
    replaceList(AGENTS,next);
  }
  replaceList(TRUNKS,o.trunks);
  replaceList(AUDIO_LIB,o.audioLibrary);
  if(o.numberCountry)NUMBER_COUNTRY=o.numberCountry;
  if(!keepPanel)refreshOpenPanel();
}
// After an import, ask the host for the names of agent and queue ids that are not cached yet.
function missingAgentIds(){
  const agentIds=new Set(),queueIds=new Set();
  const addH=h=>{if(h&&h.action==='subagent'&&h.subId)(h.subType==='group'?queueIds:agentIds).add(String(h.subId));};
  Object.keys(store).forEach(id=>{
    const s=store[id];
    if(s.agentId)agentIds.add(String(s.agentId));
    if(s.queueId)queueIds.add(String(s.queueId));
    addH(s.handler);
  });
  addH(ivrCfg.handler);
  return{agentIds:[...agentIds].filter(id=>!agentType(id)),queueIds:[...queueIds].filter(id=>!agentType(id))};
}
function resolveAgentNames(){
  const want=missingAgentIds();
  if(!want.agentIds.length&&!want.queueIds.length)return;
  const apply=items=>{
    if(!Array.isArray(items)||!items.length)return;
    addAgents(items.map(a=>({...a,type:a.type||(want.queueIds.includes(String(a.id))?'group':'agent')})));
    refreshOpenPanel();
  };
  if(getAgentsHook){
    Promise.resolve(getAgentsHook(want)).then(apply).catch(e=>console.error('DrawflowIVR getAgents failed:',e));
    return;
  }
  if(!dataSources)return;
  const jobs=[];
  if(want.agentIds.length&&dataSources.agents)
    jobs.push(loadSource(dataSources.agents,{query:'',pages:1,ids:want.agentIds}).then(r=>mapSourceItems(dataSources.agents,r.results,'agent')));
  if(want.queueIds.length&&dataSources.queues)
    jobs.push(loadSource(dataSources.queues,{query:'',pages:1,ids:want.queueIds}).then(r=>mapSourceItems(dataSources.queues,r.results,'group')));
  if(!jobs.length)return;
  Promise.all(jobs).then(parts=>apply(parts.reduce((a,p)=>a.concat(p),[]))).catch(e=>console.error('DrawflowIVR dataSource lookup failed:',e));
}

/* opts:
     palette      element to fill with the draggable node list (optional)
     paletteItems what the palette lists, grouped into sections (optional):
                    [{ section:'Call Routing', color?, items:[{ type:'agent', label?, color?,
                       icon?, title?, nodeTitle?, hidden?, disabled? }] }]
                  type is a node type (dtmf, message, agent, queue, extension, forward,
                  siptrunk, voicemail, hangup, gotoprev, gotomain, repeat). label and
                  color default to the node's own; unknown types are skipped.
                    icon       icon class shown instead of the dot, e.g. 'ti ti-headset'
                    title      hover tooltip
                    nodeTitle  starting name of the node when it is added (still editable)
                    disabled   true or a reason string: greyed out, the reason is the
                               tooltip and the message on click
                  Change it later with setPalette(items)
     panelHost    element the edit panel overlays; defaults to the canvas parent
     nameInput    <input> holding the IVR name (optional; otherwise kept internally)
     onSave(data) called with the ivrdata payload when saveIvr() passes validation;
                  without it the payload is shown in a drawer
     agents, queues, trunks, audioLibrary, numberCountry
                  replace the sample lookup data; items are {id, name}. agents may
                  also be one combined list with queues marked type:'group'
     dataSource    the add-on calls these APIs itself (search, paging, name lookup).
                  Keys: agents, queues, subagents, trunks, audio. Each value:
                    URL        string or function(params) -> url
                    type       'GET' (default) or 'POST'
                    queryParam(params) -> object sent as the query string or body.
                               params is { query, pages, ids }. pages starts at 1.
                               ids is set only when resolving names already saved
                               in an IVR; otherwise it is null
                    success(response, params) -> { results:[{id,name,type?}], more }
                               more:true makes the list request the next page
                    search(params) -> Promise  instead of URL, when the app
                               already has its own request
                    dataMapping  { value:'id', text:'name' } when results use
                               other field names
                    delay      search debounce in ms (default 250)
                    error(err, params)
     getAgents({agentIds, queueIds})
                  returns (or resolves to) [{id, name, type?}] for ids in an
                  imported IVR that are not loaded yet. Used when dataSource
                  is not set
     onPanelRender(panelEl, {nodeId, nodeType, addAgents})
                  called each time the edit panel is drawn; enhance its selects
                  (select[data-field="agentId" | "queueId" | "hSubId" | "trunkId" | "hTrunkId"])
                  with any library. The selects must still fire "change". Return a
                  function to clean up; it runs before the next draw and on close.
     limits       { maxKeys (1-12), maxLevels, maxMessage, maxName, phoneMin, phoneMax }
                  defaults 12, 5, 1000, 100, 7, 15
     messages     { code: 'text' | function(vars) } replaces built-in messages.
                  {placeholders} are filled from vars, e.g. { tooLong: 'Max {max} characters.' }.
                  DrawflowIVR.getMessages() lists every code and default text
     rules        { code: false } switches off an optional check: audioFileMissing,
                  keyDigitMissing, keyMessageChars, keyNameChars, textChars,
                  ivrNameRequired, orphanNode, phoneIndian, phoneInvalid
     validate(ctx)            extra checks on Save IVR, run after the built-in ones pass
     validateNode(node, ctx)  extra checks when an edit panel is saved
                  node is a copy of the node's data plus {id, type}. ctx has nodes,
                  node(id), nodesOfType(type), parentOf(id), childrenOf(id), ivrName,
                  limits, toIvrData(). Return null, a message, or
                  {msg, nodeId?, field?, keyIdx?, warnOnly?}; field is the panel input's
                  data-field (e.g. 'name', 'agentId', 'fwd', 'welText')
     onValidationError(err, {source})
                  shows errors instead of the built-in red message. source is 'save' or
                  'panel'; err has code and msg. Return false to also skip the
                  built-in node and field highlighting
     data         ivrdata payload to load right away */
function init(ed,opts){
  if(editor)throw new Error('DrawflowIVR is already attached to an editor.');
  if(!ed||!ed.container)throw new Error('DrawflowIVR.init expects a Drawflow editor.');
  opts=opts||{};
  editor=ed;cv=ed.container;
  if(!editor.precanvas)editor.start();
  editor.reroute=false;

  setLookups(opts,true);
  saveHook=typeof opts.onSave==='function'?opts.onSave:null;
  panelHook=typeof opts.onPanelRender==='function'?opts.onPanelRender:null;
  getAgentsHook=typeof opts.getAgents==='function'?opts.getAgents:null;
  dataSources=opts.dataSource||null;
  setLimits(opts.limits);
  msgOverrides=opts.messages&&typeof opts.messages==='object'?opts.messages:{};
  rulesOff={};
  Object.entries(opts.rules||{}).forEach(([k,v])=>{
    if(!OPTIONAL_RULES.includes(k))console.warn('DrawflowIVR rules: "'+k+'" can\'t be switched off.');
    else if(v===false)rulesOff[k]=true;
  });
  validateHook=typeof opts.validate==='function'?opts.validate:null;
  validateNodeHook=typeof opts.validateNode==='function'?opts.validateNode:null;
  errorHook=typeof opts.onValidationError==='function'?opts.onValidationError:null;
  nameInput=opts.nameInput||null;
  if(nameInput)nameInput.addEventListener('input',()=>{nameInput.classList.remove('has-error');nameInput.removeAttribute('aria-invalid');});

  cv.classList.add('ivr-ui','drawflow-ivr');
  cv.insertAdjacentHTML('beforeend',HELP_HTML);
  cv.setAttribute('role','region');cv.setAttribute('aria-label','IVR flow canvas');cv.setAttribute('aria-describedby','ivr-cvHelp');
  cv.addEventListener('drop',drop);
  cv.addEventListener('dragover',allowDrop);

  const host=opts.panelHost||cv.parentElement;
  if(getComputedStyle(host).position==='static')host.style.position='relative';
  const inspWrap=document.createElement('div');
  inspWrap.className='ivr-ui';inspWrap.style.display='contents';inspWrap.innerHTML=INSP_HTML;
  host.appendChild(inspWrap);

  uiRoot=document.createElement('div');
  uiRoot.className='ivr-ui';uiRoot.innerHTML=BODY_HTML;
  document.body.appendChild(uiRoot);

  if(opts.palette){
    opts.palette.classList.add('ivr-ui');
    paletteEl=opts.palette;
    setPalette(opts.paletteItems);
    opts.palette.addEventListener('click',paletteClick);
    opts.palette.addEventListener('dragstart',drag);
  }

  binds.forEach(fn=>fn());
  initFixed();
  refreshPalette();
  attachTools(cv);
  Minimap.attach(editor,cv);
  if(opts.data)importIvr(opts.data);
  return api;
}

const api={
  init,
  importIvr,
  reset:resetIvr,
  toIvrData,
  saveIvr,
  validate:validateTree,
  loadSample,
  autoLayout,
  fitView,
  // redraw the minimap and zoom labels, e.g. after the canvas was hidden
  refreshMinimap:()=>Minimap.refresh(),
  openImport,
  closeInspector:closeInsp,
  getName:getIvrName,
  setName:setIvrName,
  setLookups,
  addAgents,
  setPalette,
  getMessages:()=>({...MESSAGES}),
  get editor(){return editor;},
  // targets of the inline handlers in the generated node and panel HTML
  h:{addKeyFromInsp,cancelEdit,closeImport,closeKebab,dupNode,ftAddKey,importFile,kebabAct,openFixFromMenu,openInsp,setNext,
    removeKeyFromInsp,removeNode,requestClose,runImport,saveEdit,setField,setKeyAction,setKeyDigit,setKeyField,
    setMenuMode,setMenuFile,setName,showKebab,toggleBranch,toggleHelp,toggleKey,setWel,setNodeMsg,setFixMsg,
    setHN,setHNMsg,toIvrData}
};
global.DrawflowIVR=api;
})(typeof window!=='undefined'?window:this);
