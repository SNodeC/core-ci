// Desktop workspace. All operational facts are read from client.db and client.m.
let picked=0,cursorItem=0,highlight='',collapsed=new Set(),lastActive=null;

const stableTag=t=>typeof t==='string'&&/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(t);
const rel=(d,i)=>get(d,'releases',i.release_id),pkg=(d,r)=>get(d,'packages',r.package_id),repo=(d,r)=>get(d,'repositories',pkg(d,r).repository_id),targ=(d,i)=>get(d,'targets',i.target_id),itemOf=(d,a)=>get(d,'items',get(d,'requests',a?.document_id)?.item_id),doc=(d,a)=>get(d,'documents',a?.document_id),outItem=(d,o)=>itemOf(d,{document_id:o.request_id}),latest=(d,i)=>last(filter(d,'item_state_changes','item_id',i.id).sort(by('id'))),busy=a=>!!a&&['claimed','dispatched'].includes(a.run_state),working=i=>['enrolled','processing','built'].includes(i.state)&&!['blocked','unsupported','publication failed'].includes(i.disposition),problem=i=>i.state==='failed'||['blocked','unsupported','publication failed'].includes(i.disposition),gate=d=>last(rows(d,'dispatch_changes').sort(by('id')))?.paused||false;
const itemKey=(d,i)=>{let r=rel(d,i);return [pkg(d,r).name,r.version+(r.check_number?'+check.'+r.check_number:''),targ(d,i).name].join('/')};
const cmp=new Intl.Collator('en',{numeric:true}).compare;

function latestRel(d,rid,check=false){return rows(d,'releases').filter(r=>repo(d,r).id===rid&&!!r.check_number===check).sort((a,b)=>check?(b.admitted_at-a.admitted_at||by('id',-1)(a,b)):cmp(b.version,a.version))[0]}
const enabled=(d,c,p)=>!get(d,'repositories',p).propagation_paused&&!get(d,'disabled_rebuilds',c,p);
const parentIds=(d,t,k,id)=>filter(d,t,k,id).map(h=>h.parent_attempt_id);

function available(d,o){
 return !!o?.effective&&!get(d,'retention_marks',o.id)
}
const dict=a=>Object.fromEntries(a.map(h=>[h.id,h]));

function rotationOwner(d,id){return rows(d,'publications').find(p=>p.rotate_point===id&&['active','retry'].includes(p.status))}
const reasons={
 invalid_input:'Invalid request. Check the target and parameter types.',not_found:'The selected identity does not exist.',
 not_retryable:'Retry requires a failed build with reusable inputs and no pending command.',
 not_rebuildable:'A supported published build or a proven terminal entry rejection is required.',
 not_actionable:'This problem no longer requires attention.',writer_busy:'Another writer owns the feed.',
 not_failed:'Only a failed publication with its original failed writer can be retried.',
 restore_pending:'A restore already owns the dispatch gate.',stale_attempt:'The selected operation or attempt has changed.',
 state_changed:'The selected state record has changed.',stale_sequence:'Wave sequence changed. Review the current policy.',
 wave_closed:'This wave is closed.',rotation_in_progress:'A publication reserves this point for rotation.',
 ineligible_rollback_point:'This point is no longer retained.',
 canceled_intent_changed:'The canceled intent changed. Review the current target before submitting again.'
};
const refusal=c=>reasons[c]||c||'No decision is available for this selection.';

function publicationIndex(){
 return M.publication_ids.map(id=>H('publications',id)||{id}).sort(by('id',-1))
}

function publicationFacts(p){
 const entries=planRows(D.publication_items,p.id).toSorted(by('position'));
 const retirements=planRows(D.publication_retirements,p.id);
 const size=entries.length;
 const complete=!!p.status&&entries.every((e,n)=>same(e.position,n));
 const undecided=entries.find(e=>e.result===undefined)||entries.find(e=>e.result===null);
 const rejected=complete&&!undecided?entries.filter(e=>e.result==='rejected').length:null;
 const label=!complete?'Plan not loaded':size?size+(size===1?' entry':' entries'):retirements.length?'Retirement only':'Empty plan';
 const summary=!complete?label:undecided?resultLabel(undecided):rejected+' rejected';
 return {entries,retirements,size,label,complete,rejected,summary}
}

const resultLabel=(e,status=H('publications',e.publication_id)?.status)=>e.result!==null?e.result??'Not loaded':
 ({published:'Not recorded',active:'Pending',retry:'Pending',failed:'Writer failed · No entry decision',ineligible:'Writer ineligible · No entry decision'})[status]??'Not loaded';
const pointSource=p=>{
 const t=H('publications',p.publication_id)?.settled_at;
 return p.publication_id?'Source '+plink(p.publication_id)+(t!=null?' · settled '+tm(t):''):''
};

function restoreIndex(){
 const list=dict(R('restores'));
 for(const w of Ws){if(w.restore_id&&!list[w.restore_id]){
  const pt=R('rollback_points').find(p=>p.name===w.restored_to_point);
  if(pt){list[w.restore_id]={id:w.restore_id,status:w.restore_status,point_id:pt.id}}
 }}
 return Object.values(list).sort(by('id',-1))
}

function completePoint(p,ids){
 return client.completeMembership&&M.retained_points.includes(p.id)&&
 ids.every(n=>!!H('outputs',n))&&R('outputs').every(o=>typeof o.effective==='boolean')
}

const $=s=>document.querySelector(s),esc=s=>String(s??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x])),title=s=>s?s[0].toUpperCase()+s.slice(1):'Unknown';
const ic=(name,size=17)=>'<svg width="'+size+'" height="'+size+'" class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
const zone=Intl.DateTimeFormat().resolvedOptions().timeZone,timeFmt=new Intl.DateTimeFormat('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}),dateFmt=new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',year:'numeric'});
const tm=(t,full=true)=>t==null?'Unknown':(full?dateFmt.format(t*1000)+' · ':'')+timeFmt.format(t*1000);
function durationText(n){
 const units=[[86400,'d'],[3600,'h'],[60,'min'],[1,'s']],parts=[];
 for(const [scale,name] of units){
  const count=scale===1?Math.round(n*10)/10:Math.floor(n/scale);
  if(count){parts.push(count+' '+name)}
  n%=scale
 }
 return parts.join(' ')||'0 s'
}
const dur=n=>n==null||isNaN(n)?'Unknown':'<span '+hint(n+' seconds')+'>'+durationText(n)+'</span>';
const diff=(a,b)=>a==null||b==null?'Unknown':dur(b-a);
let issues={},D,M,H,Fx,R,Ats,Ws,id,sub,page,check=false,problemMode='open',selected=new Map(),mode={},modal=null,playback=null,activeMenu='',pendingView=false;

function bind(){D=client.db;M=client.m;H=(t,...k)=>get(D,t,...k);Fx=(t,k,v)=>filter(D,t,k,v);R=t=>rows(D,t);Ats=R('attempts');Ws=Object.values(M.waves);
 restoreLookup=Map.groupBy(Ws.filter(w=>w.kind==='restore'&&w.restore_id!=null),w=>String(w.restore_id));
 const keysByName=new Map(R('items').map(i=>[itemKey(D,i),i.id])),latestRow={};for(const h of R('item_state_changes')){if(!latestRow[h.item_id]||latestRow[h.item_id].id<h.id){latestRow[h.item_id]=h;}}
 issues={};for(let [n,f] of Object.entries(M.failures)){
  if(f.stage||!H('items',n)){continue;}let h=latestRow[n];issues[n]={...f,state_change:h?.id,acknowledged:!!H('state_acknowledgements',h?.id),superseded_by:keysByName.get(f.superseded_by),blocker:h?.blocker_id,subject:h?.blocking_subject}
 }
 for(const [key,pair] of selected){
  if(!issues[key]?.attention||!same(issues[key].state_change,pair.state_change)){selected.delete(key)}
 }
}
const route=(path,body,cls='',tip='')=>'<a class="'+cls+'" href="#'+path+'" '+hint(tip)+'>'+body+'</a>';
const hint=tip=>tip?'data-tip="'+esc(tip)+'" aria-label="'+esc(tip)+'"':'';

function btn(body,act,cls='btn',tip='',disabled=''){return '<button type="button" class="'+cls+'" data-act="'+act+'" '+hint(disabled||tip)+' '+(disabled?'aria-disabled="true"':'')+'>'+body+'</button>'}
const action=(body,act,cls='btn',disabled='')=>btn(body,act,cls,'',commandBlock()||disabled);
const tag=(s,cls='neutral',ico='')=>'<span class="tag '+cls+'">'+(ico?ic(ico,14):'')+s+'</span>',num=s=>'<span class="number">'+s+'</span>',code=s=>'<code>'+esc(s)+'</code>',small=s=>s?'<small>'+s+'</small>':'',strong=s=>'<strong>'+s+'</strong>',subline=(a,b)=>'<div class="stack">'+a+small(b)+'</div>',tools=(...a)=>'<div class="tools">'+a.join('')+'</div>',gap=(text,path='gaps')=>route(path,ic('circle-help',15)+text,'gap');
const row=(k,...c)=>'<div class="row" data-key="'+k+'">'+c.filter(Boolean).map(s=>'<div>'+s+'</div>').join('')+'</div>';
const notice=(text,type='',icon='info')=>'<div class="notice '+type+'">'+ic(icon,17)+'<div>'+text+'</div></div>';
const section=(key,s,content,options='',cls='',path='')=>!content?'':'<section class="panel '+cls+'" data-key="'+key+'">'+(s?'<div class="panelhead"><h2>'+(path?route(path,s,'cardHeading'):s)+'</h2>'+options+'</div>':'')+content+'</section>';
const def=(pairs)=>'<dl>'+pairs.filter(([k,v])=>v!==undefined&&v!==''&&v!==null).map(([k,v])=>'<div><dt>'+k+'</dt><dd>'+v+'</dd></div>').join('')+'</dl>';
const fold=(k,name,body,open=false)=>body?'<details data-key="'+k+'" '+(open?'open':'')+'><summary>'+name+ic('chevron-down',16)+'</summary>'+body+'</details>':'';
const raw=(v,name='Relational evidence',k='evidence')=>fold(k,name,'<pre>'+esc(json(v,null,2))+'</pre>');
const crumbs=(...ls)=>'<div class="crumb" data-zone="'+esc(zone)+'">'+ls.filter(Boolean).join(ic('chevron-right',14))+'</div>';
const head=(name,desc='',opts='',bc='')=>bc+'<div class="pagehead"><div><h1>'+name+'</h1>'+(desc?'<div class="desc">'+desc+'</div>':'')+'</div>'+opts+'</div>';
const logo="<svg class=\"logo\" viewBox=\"0 0 64 64\" width=\"26\" height=\"26\" aria-hidden=\"true\"><path d=\"M14 14L37.28 27.1M14 32H36M14 50L37.28 36.9\" stroke=\"currentColor\" stroke-width=\"4\" stroke-linecap=\"round\" fill=\"none\"/><circle cx=\"14\" cy=\"14\" r=\"7\" fill=\"currentColor\"/><circle cx=\"14\" cy=\"32\" r=\"7\" fill=\"currentColor\"/><circle cx=\"14\" cy=\"50\" r=\"7\" fill=\"currentColor\"/><path d=\"M56.93 18.98A17 17 0 1 0 56.93 45.02\" stroke=\"#257de0\" stroke-width=\"7\" stroke-linecap=\"round\" fill=\"none\"/><circle cx=\"46\" cy=\"32\" r=\"10\" fill=\"#2f8f5b\"/></svg>";

function brand(r,size=19){return '<span class="brand b'+r.id+'">'+ic(['','network','shield-check','sparkles','radio-tower','square-terminal','box'][r.id]||'box',size)+'</span>'}
const distro={
 debian:'<path d="M16 22C6 20 1 8 9 3 15-1 24 6 19 13 16 17 10 14 12 10" stroke="#cb1551" fill="none" stroke-width="2.4" stroke-linecap="round"/><path d="M11 7q-4 5 1 8t9-1q-5 8-11 2T11 7" fill="#cb1551"/>',
 ubuntu:'<circle cx="12" cy="12" r="11.5" fill="#ef5d22"/><circle cx="12" cy="12" r="6" fill="none" stroke="white" stroke-width="2.3" stroke-dasharray="10 2.56"/>'+[0,120,240].map(a=>'<circle transform="rotate('+a+' 12 12)" cx="5" cy="12" r="2.55" stroke="#ef5d22" fill="white"/>').join(''),
 fedora:'<path fill="#3268a2" d="M1 22V12a11 11 0 1 1 11 11H2z"/><path d="M18 7c-1-3-6-2-6 2v7a3.3 3.3 0 1 1-3-3.5h7" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round"/>',
 raspberrypios:'<path d="M12 8Q3 7 3 1q7-1 9 4 2-5 9-4-1 6-9 7" fill="#50912b" stroke="#234122"/>'+[[8,10],[16,10],[12,19],[7,15],[17,15],[12,13]].map(([x,y])=>'<ellipse cx="'+x+'" cy="'+y+'" rx="3.5" ry="3.7" fill="#d32155" stroke="#58142a" stroke-width="1"/>').join(''),
 rocky:'<path fill-rule="evenodd" clip-rule="evenodd" d="m219 160c3.46-9.91 5.34-20.6 5.34-31.7 0-53-43-96-96-96-53 0-96 43-96 96 0 26.2 10.5 50 27.6 67.3l97.4-97.4 61.7 61.7zm-17.5 30.5-44.2-44.2-69.2 69.2c12.2 5.65 25.8 8.8 40.2 8.8 29.3 0 55.5-13.1 73.1-33.8z" fill="#10B981"/>',
 openwrt:'<path d="M6.442 8.063c-.58 0-1.051.472-1.051 1.05 0 .58.471 1.051 1.05 1.051a1.051 1.051 0 000-2.1M0 2.672l1.092 1.092a7.546 7.546 0 015.35-2.22c2.086 0 3.979.85 5.35 2.22l1.091-1.092A9.086 9.086 0 006.442 0 9.086 9.086 0 000 2.672 M1.965 4.637L3.057 5.73a4.773 4.773 0 013.385-1.404c1.32 0 2.517.537 3.384 1.404l1.092-1.092A6.313 6.313 0 006.442 2.78c-1.747 0-3.33.71-4.477 1.857 M3.93 6.603l1.092 1.092a2.001 2.001 0 012.838 0l1.093-1.092A3.541 3.541 0 006.442 5.56c-.98 0-1.868.398-2.511 1.042" fill="#00B5E2"/>'+
  '<path d="M10.31 6.296a4.76 4.76 0 01.92 2.818 4.794 4.794 0 01-4.788 4.788 4.794 4.794 0 01-4.79-4.788c0-1.053.343-2.027.921-2.818L1.472 5.194a6.301 6.301 0 00-1.364 3.92 6.34 6.34 0 006.334 6.333 6.34 6.34 0 006.333-6.333c0-1.48-.511-2.84-1.364-3.92z" fill="#002B49"/>'
};
const short=r=>r.name.split('/').pop(),vName=r=>'v'+r.version+(r.check_number?' · Check '+r.check_number:''),lName=r=>short(repo(D,r))+' '+vName(r),rlink=(r,body)=>route('release/'+r.id,body||lName(r),'textlink'),ilink=(i,body)=>route('build/'+i.id,body||short(repo(D,rel(D,i)))+' · '+targetLabel(targ(D,i)),'textlink'),wlink=w=>route('wave/'+w,'Wave #'+w,'textlink'),plink=p=>route('publication/'+p,'Publication #'+p,'textlink'),tryLink=a=>route('try/'+a,'Try #'+a,'textlink');
const alink=id=>tryLink(id)+runLink(H('attempts',id),true);
const rlist=r=>planRows(D.items,r.id,'release_id'),brief=t=>t?.environment?esc((t.environment.distribution_label||t.environment.distribution||'Unknown')+' '+(t.environment.release??'Unknown')+' '+(t.environment.arch||t.name)):'Target unavailable';
const itemWaves=(i,parents=planRows(D.item_pending_parents,i.id,'item_id'))=>i.pending_event_id||parents.length?uniq([...arr(i.pending_event_id),...parents.flatMap(p=>byTry[p.parent_attempt_id]?.waves||[])]):byTry[i.attempt_id]?.waves||[];
const wctrl=w=>M.waves[w]?.dispatch??'active';
const ongoing=()=>Ws.filter(w=>w.running),capacityNow=()=>Ats.filter(busy),writerNow=()=>Ats.find(a=>!a.settled&&doc(D,a).kind!=='build');
const schemes={
 'Passed':['green','check','Verified without publication','#39ad88'], 'Archived':['gray','archive','Legacy work closed','#17263a'],
 'Published':['green','check','Published to the feed','#39ad88'],
 'Building':['blue','loader-circle','Executing','#3379df'],
 'External queue':['blue','clock-3','Reserved · awaiting external claim','#659bea'],
 'Queued':['softblue','list','Ready · waiting for dispatch capacity','#9cbbf2'],
 'Waiting':['gray','ellipsis','Waiting for prerequisite selection','#bcc8d8'],
 'Built':['violet','package','Artifact ready · awaiting a publication batch','#bba6ed'],
 'Publishing':['violet','upload','Publication underway · waiting for accepted results','#8960d7'],
 'Failed':['red','x','Build or publication writer failed','#e15469'], 'Blocked':['amber','ban','Blocked by a prerequisite','#eda740'],
 'Rejected':['red','x','An accepted publication rejected this artifact','#a62c48'], 'Unsupported':['amber','minus','Unsupported target','#a45600'],
 'Held':['amber','pause','Pending work held · continue dispatch to proceed','#ffcd74'],
 'Withdrawn':['gray','minus','Dispatch authority withdrawn','#596b81'], 'Unknown':['gray','circle-help','No recorded state','#53667b']
};

function stage(i){
 if(i?.state==='failed'&&i.attempt_id&&planRows(D.publication_items,i.attempt_id,'attempt_id').some(e=>e.result==='rejected'&&H('publications',e.publication_id)?.status==='published')){return 'Rejected';}
 if(!i||!working(i)||i.state==='processing'){return recordedStage(i,i&&H('attempts',i.attempt_id),Infinity);}
 let wr=writerNow();if(i.state==='built'&&wr&&byTry[wr.id].publishes.includes(i.attempt_id)){return 'Publishing';}
 if(M.failures[i.id]?.stage){return M.failures[i.id].stage==='paused'?'Held':'Withdrawn';}
 let own=itemWaves(i);if(own.length&&own.every(w=>wctrl(w)==='canceled')){return 'Withdrawn';}
 if(gate(D)||own.length&&own.every(w=>wctrl(w)!=='active')){return 'Held';}
 if(i.state==='built'){return 'Built';}
 return i.disposition==='queued'?'Queued':'Waiting'
}

function next(i,label=stage(i)){
 const a=H('attempts',i.attempt_id);
 if(i.disposition==='publication failed'){return 'Publication writer failed. Check the batch for retry eligibility.';}
 if(label==='Rejected'){return 'Artifact rejected · '+(i.reason||'See publication entry')+(M.actions[i.id]?.includes('rebuild')?' · Rebuild available':'');}
 if(label==='External queue'&&a?.uncertain){return 'Delivery uncertain · observing this attempt';}
 if(label==='External queue'&&a?.dispatch_state==='pending'){return 'Reserved · awaiting committed send';}
 if(label==='Held'){return gate(D)?'Global dispatch paused':'Owning wave paused';}
 if(label==='Built'){const t=evaluationTime(i);return i.reason||(t==null?'Batch evaluation time unknown':t>now?'Earliest batch evaluation '+tm(t,false):'Awaiting an eligible writer and capacity')}
 if(label==='Publishing'&&writerNow()?.completed_at){return writerWait(writerNow());}
 return ['Blocked','Waiting','Failed','Unsupported'].includes(label)&&i.reason?i.reason:schemes[label][2]
}

function status(s){let [col,ico,help]=schemes[s]||schemes.Unknown;return '<span data-tip="'+esc(help)+'">'+tag(s,col,ico)+'</span>'}

function roots(){
 let groups=new Map();
 for(let [iid,f] of Object.entries(issues)){
  let i=H('items',iid),root=i,seen=new Set();
  while(issues[root.id]?.blocker&&!seen.has(root.id)){seen.add(root.id);let par=H('items',issues[root.id].blocker);if(!par){break;}root=par}
  if(seen.has(root.id)){
    const loop=[...seen].slice([...seen].indexOf(root.id));root=loop.map(k=>H('items',k)).sort(by('id'))[0]
  }
  const source=H('item_state_changes',issues[root.id]?.state_change);
  if(source?.reason_code==='dependency_cycle'&&Array.isArray(source.blocking_subject)){
   root=source.blocking_subject.map(k=>H('items',k)).filter(Boolean).sort(by('id'))[0]||root
  }
  if(!groups.has(root.id)){groups.set(root.id,{root,children:[],all:[]});}
  let g=groups.get(root.id);if(root!==i){g.children.push(i);}g.all.push(i)
 }
 return [...groups.values()].map(g=>({...g,open:g.all.some(i=>issues[i.id].attention)})).sort((a,b)=>b.open-a.open||by('id')(a.root,b.root))
}

function ackLabel(i){
 let f=issues[i.id];if(!f){return '';}
 return f.attention?tag('Open','red'):f.acknowledged?tag('Acknowledged','neutral','check-check'):f.superseded_by?route('build/'+f.superseded_by,tag('Superseded','neutral','replace')):tag('Attention cleared')
}
const groupName=i=>lName(rel(D,i));

function issueRow(g,full=false){
 let i=g.root,r=rel(D,i),children=g.children,info=issues[i.id]||{},check=i=>full&&issues[i.id]?.attention&&issues[i.id]?.state_change!=null?'<input type="checkbox" aria-label="Select '+esc(itemKey(D,i))+'" data-select="'+i.id+'" data-state="'+issues[i.id].state_change+'" '+(selected.has(i.id)?'checked':'')+'>':'';
 let line='<div class="issue" data-key="issue-'+i.id+'">'+check(i)+'<span class="alertmark">'+(problem(i)?ic('circle-x',20):ic('git-branch',19))+'</span><div class="stack grow">'+ilink(i,strong(groupName(i))+' <span class="muted sep">/</span> '+targetLabel(targ(D,i)))+small(problem(i)?esc(next(i)):'Recorded prerequisite · now '+stage(i).toLowerCase())+'</div>'+(!full&&children.length?route('attention/'+i.id,tag(children.length+' blocked','amber','git-branch')):'')+(full?(problem(i)?ackLabel(i):status(stage(i))):'')+route('build/'+i.id,ic('chevron-right',17),'drill','Inspect '+itemKey(D,i))+'</div>';
 if(full){
  line+=children.map(c=>'<div class="issue child" data-key="child-'+c.id+'">'+check(c)+ic('corner-down-right',16)+subline(ilink(c,groupName(c)),esc(c.reason))+ackLabel(c)+'</div>').join('');
  const h=H('state_acknowledgements',info.state_change),attempt=H('attempts',i.attempt_id);
  const related=R('items').filter(j=>issues[j.id]?.attention&&j.target_id===i.target_id).length;
  line+=tools(related>1?small(related+' open records on this target'):'',attempt?alink(attempt.id)+small(esc(attempt.conclusion)):'',h?small(esc(h.acknowledged_by)+' · '+tm(h.acknowledged_at)):'',itemButtons(i));
 }
 return '<div class="issuegroup" data-key="group-'+i.id+'">'+line+'</div>'
}

function slots(summary=true){
 let a=capacityNow(),wr=writerNow(),vals=a.map(x=>doc(D,x).kind!=='build'?'Writer':x.claimed_at?'Running':'External queue');
 while(vals.length<M.capacity){vals.push('Free');}
 let bar=vals.map((s,n)=>{let cl={'Running':'run','Writer':'write','External queue':'wait','Free':'free'}[s];return a[n]?route('try/'+a[n].id,'','slot '+cl,s+' · '+tryName(a[n])):'<span class="slot free" data-tip="Free capacity"></span>'}).join('');
 return section('capacity',ic('cpu',19)+'Execution slots','<div class="slotbox"><div class="slots">'+bar+'</div><div class="slotkeys">'+['Running','External queue','Writer','Free'].map((s,j)=>'<span><i class="dot d'+j+'"></i>'+vals.filter(x=>x===s).length+' '+s.toLowerCase()+'</span>').join('')+'</div></div><div class="writer">'+ic('database',16)+'Feed writer '+(wr?route('try/'+wr.id,wr.completed_at?writerWait(wr):tryName(wr),'textlink')+runLink(wr,true):'Idle')+'</div>',tools('<span class="fraction"><b>'+a.length+'</b> / '+M.capacity+'</span>',summary?route('slots',ic('chevron-right'),'drill','View execution slots'):''),'slotscard'+(summary?'':' fixedSlots'))
}
const tryName=a=>{let t=byTry[a.id];return t.item_id?groupName(H('items',t.item_id))+' · '+brief(targ(D,H('items',t.item_id))):t.publication_id?'Publication #'+t.publication_id:'Restore · Try #'+t.id};

function waveTitle(w){return w.kind==='admission'&&w.release_id?lName(H('releases',w.release_id)):w.kind==='retry'&&w.repeated_attempt_id?((w.requested_action??H('wave_events',w.id)?.requested_action)?title(w.requested_action??H('wave_events',w.id).requested_action):'Retry / rebuild')+' · Try #'+w.repeated_attempt_id:title(w.kind)}

function waveBadge(w){
 const c=wctrl(w.id);
 return !w.running?tag('Settled','neutral','circle-stop'):c==='active'?tag('Live','blue','activity'):tag(title(c)+' · '+(w.attempts.some(id=>!H('attempts',id)?.settled)?'draining':'pending'),'amber',c==='paused'?'pause':'ban')
}

function waveProgressMarkup(w,link=true){
 const p=waveProgress(w);if(!p.states.length){return '';}
 const content=mixStates(p.states,p.description),tip=p.label+' · '+countStages(p.states)+' · '+p.description,
  marker=!w.running?' data-settled-wave="'+w.id+'"':'';
 return '<div class="waveProgressLine"'+marker+'>'+(link?route('wave/'+w.id+(w.running?'':'/play'),content,'waveProgress',tip):content)+'<small>'+p.label+'</small></div>'
}

function waveRow(w){
 const live=w.attempts.filter(a=>busy(H('attempts',a))),shared=w.attempts.filter(a=>byTry[a]?.waves.length>1);
 const progress=waveProgressMarkup(w);

 const line=row('w'+w.id,subline(route('wave/'+w.id,'#'+w.id+' · '+waveTitle(w),'textlink'),title(w.kind)+' · '+tm(w.at)),waveBadge(w),subline(w.items.length+(w.items.length===1?' item · ':' items · ')+w.attempts.length+(w.attempts.length===1?' try':' tries'),shared.length?shared.length+(shared.length===1?' shared try':' shared tries'):''),w.running?live.length+' in slots':w.settled_at!=null?subline('Settled',tm(w.settled_at)):subline('Last activity',tm(w.last)),route('wave/'+w.id+'/play',ic('history',15)+'Playback','btn compact'));
 return progress?line.replace('class="row"','class="row waveProgressRow"').slice(0,-6)+progress+'</div>':line
}

function seg(pairs,value){return '<div class="seg">'+pairs.map(([s,k])=>btn(s,k,k===value?'chosen':'')).join('')+'</div>'}


const homeLink=()=>route('home','Overview'),controlsLink=()=>route('controls','Controls'),pubLink=()=>route('publications','Publications'),repoLink=r=>route('repo/'+r.id,short(r));
const publishedNote=items=>items.some(i=>i&&rel(D,i)?.check_number===0)?' Published counts current builds. Earlier revisions can still be available.':'';
const countState=is=>countStages(is.map(stage));
const pad=s=>s?'<div class="pad">'+s+'</div>':'',flow=s=>s?'<div class="flow">'+s+'</div>':'';
const list=(ls,fn)=>ls.map(fn).join('');
const jump=(path,name)=>route(path,name+ic('chevron-right',14),'more');

function itemButtons(i){
 const d=client.details.get(page==='try'?'tries/'+id:'builds/'+i.id),p=issues[i.id],can=x=>M.actions[i.id]?.includes(x);
 const why=x=>can(x)?'':refusal(d?.refusals?.[x]?.code);
 const a=H('attempts',i.attempt_id),target={item:itemKey(D,i),request:doc(D,a)?.operation,attempt:a?.number};
 const token=':'+i.id+':'+(i.attempt_id??0)+':'+encodeURIComponent(json({...target,guard:d?d.expected_canceled_event_id??0:null}));
 const exact=i.attempt_id?'':'Attempt unavailable.';
 if(page==='try'){return action(ic('rotate-ccw',14)+'Retry','retry'+token,'btn compact',why('retry')||exact);}
 return tools(p?action('Acknowledge','ack:'+i.id+':'+p.state_change+':'+encodeURIComponent(target.item),'btn compact',!p.state_change?'The current state identity is missing.':can('acknowledge')?'':p.acknowledged?'Already acknowledged for this exact state.':why('acknowledge')):'',
 i.state==='failed'||can('retry')?action(ic('rotate-ccw',14)+'Retry','retry'+token,'btn compact',why('retry')||exact):'',
 !rel(D,i).check_number&&(!p||can('rebuild'))?action('Rebuild','rebuild'+token,'btn compact',why('rebuild')||exact):'',
 i.disposition==='publication failed'?planRows(D.publication_items,i.attempt_id,'attempt_id').slice(-1).map(e=>route('publication/'+e.publication_id,'Batch #'+e.publication_id,'btn compact')).join(''):'')
}

function attention(){
 let gs=roots(),open=gs.filter(g=>g.open),all=gs.flatMap(g=>g.all),other=all.filter(i=>issues[i.id].acknowledged),sup=all.filter(i=>issues[i.id].superseded_by);
 let view=id?gs.filter(g=>g.root.id===id):problemMode==='open'?open:problemMode==='all'?gs:gs.filter(g=>g.all.some(i=>(problemMode==='acked'?other:sup).includes(i)));
 let available=view.flatMap(g=>g.all.filter(i=>issues[i.id].attention));
 let opts=available.length||selected.size?tools(available.length?btn('Select all open','selectall','btn compact'):'',selected.size?btn('Clear','clear','btn compact'):'',action('Acknowledge selected ('+selected.size+')','bulk:'+encodeURIComponent(json([...selected.values()])),'btn primary',selected.size?'':'Select one or more open records first.')):'';
 return head(id?'Root cause':'Attention',open.length+' open causes · '+all.filter(i=>issues[i.id].attention).length+' open records',opts,crumbs(homeLink(),id?route('attention','Attention'):''))+
 (id?'':flow(seg([['Open '+open.length+' groups','open'],['Acknowledged '+other.length+' records','acked'],['Superseded '+sup.length+' records','sup'],['All '+gs.length+' groups','all']],problemMode)))+
 section('groups','Root causes and impact',list(view,g=>issueRow(g,true))||notice('No matching causes.','ok','circle-check'),'','attention')+
 notice('Acknowledgement applies to the selected state records only. Failures stay visible and blocked builds still require their prerequisites.')
}
const releaseMeta=r=>'Release #'+r.id+' · '+code(r.source_commit.slice(0,9));

function gridSwitch(r,open){
 const action=(open?'Collapse':'Expand')+' target matrix for '+vName(r);
 return '<button type="button" class="drill gridSwitch" data-act="grid:'+r.id+'" aria-expanded="'+open+'" aria-controls="matrix-'+r.id+'" '+hint(action)+'>'+ic(open?'chevron-down':'chevron-right',17)+'</button>'
}

function stableProgress(r){
 const items=rlist(r),done=items.filter(i=>['passed','published'].includes(i.state)).length;
 return items.length?route('release/'+r.id,mix(items)+'<span><b>'+done+'</b> / '+items.length+(r.verification_only?' passed':' published')+'</span>','stableProgress','Open release '+lName(r)+' · '+countState(items)+publishedNote(items)):'<span class="muted">No builds</span>'
}

function repository(){
 let rep=H('repositories',id),ls=R('releases').filter(l=>repo(D,l)===rep).sort(by('admitted_at',-1)),current=latestRel(D,id),is=ls.flatMap(rlist),g=roots().filter(g=>g.open&&g.all.some(i=>is.includes(i)));
 const stable=ls.filter(r=>!r.check_number);
 return head(brand(rep,21)+short(rep),esc(rep.name)+' · '+esc(rep.branch),tools(route('rebuilds/'+id,'Rebuild settings','btn')),crumbs(homeLink(),route('repositories','Repositories')))+
 (current?section('stable',route('release/'+current.id,'<span class="textlink">'+vName(current)+'</span> · Current stable release','cardHeading'),matrix([current]),small(releaseMeta(current)),'matrix stableRelease'):'')+
 section('attention','Needs attention',list(g,a=>issueRow(a)),jump('attention','Review all'),'','attention')+
 section('stable-list','Stable releases',list(stable,r=>row('release'+r.id,subline(rlink(r,vName(r)),releaseMeta(r)),stableProgress(r),subline('Admitted',tm(r.admitted_at)))),'','stableList')+
 section('checks','Check runs',list(ls.filter(r=>r.check_number),r=>row('release'+r.id,subline(rlink(r,vName(r)),releaseMeta(r)),stableProgress(r),subline('Admitted',tm(r.admitted_at)),route('release/'+r.id,ic('chevron-right'),'drill','Open '+lName(r)))),'','checkList')+
 section('declaration','Repository declaration',def([['Repository ID',rep.id],['Package',rep.declaration?.package||'Unknown'],['Supported versions',esc(rep.declaration?.releases)],['New downstream triggers',rep.propagation_paused?'Off':'On']])+raw(rep.declaration,'Current declaration · future admissions only'))+
 section('waves','Waves',list(Ws.filter(w=>w.repositories.includes(id)),waveRow),'','','waves')
}

let dependencyView;
function dependencies(){
 const inputs=[!playback&&!reasonOffline(),M.dependencies,M.waves,M.failures,M.tries,D.packages,D.edges,D.releases,D.items,D.outputs,D.requests,
  D.frozen_bindings,D.prerequisite_selections,D.retention_marks,D.repositories,D.disabled_rebuilds,D.item_pending_parents];
 if(!inputs.every((v,k)=>dependencyView?.inputs[k]===v)){
  const queue=[],pairs=new Set(M.dependencies.map(([c,p])=>c+'/'+p));
  const nodes=new Map(),outputs=new Map(R('outputs').map(o=>[o.request_id,o])),winners=new Map();
  for(const i of R('items')){
   const r=rel(D,i),a=H('attempts',i.attempt_id),q=H('requests',a?.document_id),o=outputs.get(q?.document_id);
   const key=r.package_id+'/'+i.target_id,prior=winners.get(key);
   const node={i,r,q,o,key,repository:pkg(D,r).repository_id,uses:new Map(),users:new Map(),requirements:new Map(),causes:new Map(),affected:[]};
   nodes.set(i.id,node);
   if(r.check_number===0&&i.state==='published'&&(o?.effective==null||available(D,o))&&(!prior||cmp(r.version,prior.r.version)>0)){winners.set(key,node)}
   if(inputs[0]&&r.check_number===0&&working(i)&&q?.item_id===i.id&&q.revision>0&&!a.cancel_requested&&!M.failures[i.id]?.stage&&
      (i.state==='processing'&&busy(a)||i.state==='built'&&a.run_state==='completed'&&a.outcome==='built')&&
      itemWaves(i).some(w=>M.waves[w]?.running&&wctrl(w)!=='canceled')){
    queue.push({source:node,via:node,depth:0})
   }
  }
  function link(c,p,kind,value){
   if(c&&p&&c.i.target_id===p.i.target_id){
    const current=c.requirements.get(p.key)||{};
    if(kind==='bound'){current.bound=value}
    if(!p.r.check_number&&(kind!=='candidate'||available(D,p.o))&&(!current.version||cmp(p.r.version,current.version)>0)){current.version=p.r.version}
    c.requirements.set(p.key,current);
    const relation=c.uses.get(p)||{c,p,known:!!D.disabled_rebuilds&&H('repositories',p.repository)?.propagation_paused!=null&&pairs.has(c.repository+'/'+p.repository)};
    relation[kind]=value;
    c.uses.set(p,relation);
    p.users.set(c,relation)
   }
  }
  for(const e of R('edges')){link(nodes.get(e.consumer_id),nodes.get(e.producer_id),'candidate',true)}
  const picks=new Map(R('prerequisite_selections').sort(by('id')).map(s=>[s.item_id+'/'+s.prerequisite,s]));
  for(const s of picks.values()){
   if(s.output_id!=null){link(nodes.get(s.item_id),nodes.get(s.producer_id),'selected',s.output_id)}
  }
  for(const b of R('frozen_bindings')){
   const c=nodes.get(H('requests',b.request_id)?.item_id),q=H('requests',H('outputs',b.output_id)?.request_id);
   if(c?.q?.document_id===b.request_id&&q){link(c,nodes.get(q.item_id),'bound',{document_id:q.document_id,item_id:q.item_id,revision:q.revision,output_id:b.output_id})}
  }
  for(const {source,via,depth} of queue){
   for(const [c,e] of via.users){
    if(e.candidate){
     const {bound,version}=c.requirements.get(via.key);
     const reason=c.r.check_number?'Initial Check only':
      !enabled(D,c.repository,via.repository)?'Propagation disabled':c.i.state!=='published'?title(c.i.state):
      !e.known?'Permission unknown':
      !bound?.revision||c.q?.item_id!==c.i.id||c.o?.effective==null?'Unknown input or output':
      !available(D,c.o)?'Unavailable':winners.get(c.key)!==c?'Outside current recipient':
      ['apk','ipk'].includes(via.q.family)&&!via.q.registered?'Registration unavailable':
      version&&cmp(version,via.r.version)>0||!depth&&bound.item_id===via.i.id&&bound.revision>=via.q.revision?'No newer binding':'';
     e.reason=reason;
     if(!reason&&!c.causes.has(source)){
      const step={source,via,depth:depth+1,parents:new Set()};
      c.causes.set(source,step);
      source.affected.push(c);
      queue.push({...step,via:c})
     }
     if(!reason&&c.causes.get(source).depth===depth+1){c.causes.get(source).parents.add(via)}
    }
   }
  }
  dependencyView={inputs,nodes}
 }
 return dependencyView.nodes
}

function forecast(i,origins){
 const node=dependencies().get(i.id),causes=node?.causes;
 const paths=causes?[...causes.values()].filter(s=>!origins||origins.has(s.source.i.id)):[];
 const uncertain=paths.length&&[...node.uses].some(([p,e])=>e.candidate&&e.bound&&p!==paths[0].via&&p.i.state!=='published');
 return paths.length?'Potential rebuild if '+paths.slice(0,3).map(({source,via,depth})=>
  lName(source.r)+' publishes for '+brief(targ(D,i))+(depth===1?' (direct)':' via '+lName(via.r)+' ('+depth+' steps)')).join(' or ')+(paths.length>3?' or '+(paths.length-3)+' more':'')+(uncertain?' · Other inputs unresolved':''):''
}

const declaration=(c,p)=>c.declaration?.depends_on?.find(d=>d.package===pkg(D,p).name);
function relationship({c,p,bound,selected,candidate,reason,known},focus){
 const direct=declaration(c.r,p.r),indirect=bound&&!direct&&!candidate&&c.r.declaration?.depends_on;
 const via=indirect&&[...c.uses].find(([n,e])=>e.bound&&declaration(c.r,n.r)&&H('frozen_bindings',e.bound.document_id,bound.output_id));
 const direction=!focus?'':c===focus?'Input → #'+c.i.id:'#'+p.i.id+' → Consumer';
 const policy=p.r.check_number?'Check excluded as provider':!candidate?p.o?.effective===false?'Historical input':'Compatibility unknown':
  !enabled(D,c.repository,p.repository)?'Propagation disabled':reason||(!known?'Permission unknown':'Compatible · Propagation enabled');
 const binding=bound?'Bound r'+bound.revision:'';
 return indirect?(focus===p?'Indirect consumer · ':'Indirect input · ')+binding+(via?' via '+lName(via[0].r):' · intermediate unknown'):
  [direction,direct?'Declared':'',selected?'Selected output #'+selected:'',binding,policy].filter(Boolean).join(' · ')
}

function neighborhood(i,compact=false){
 const n=dependencies().get(i.id),links=Map.groupBy([...n.uses,...n.users],([other])=>other),limit=compact?4:12;
 const missing=n.r.declaration?.depends_on?.filter(d=>![...n.uses].some(([p,e])=>e.candidate&&pkg(D,p.r).name===d.package))||[];
 const priority=p=>Math.max(...links.get(p).map(([,e])=>e.bound||e.selected?2:e.reason!=null?1:0));
 const shown=[...links.keys()].sort((a,b)=>priority(b)-priority(a)).slice(0,limit);
 const body=list(shown,other=>{
  const directions=list(links.get(other),([,e])=>small(esc(relationship(e,n))));
  return '<div class="'+(priority(other)===2?'recorded':'')+'">'+rlink(other.r)+' '+ilink(other.i,'#'+other.i.id)+directions+'</div>'
 });
 return '<div class="chain" data-key="chain-'+i.id+'">'+strong('Build #'+i.id+' · '+stage(i))+' · '+targetLabel(targ(D,i))+small(esc(forecast(i)))+body+
  (links.size>limit?small((links.size-limit)+' more neighbours'):'')+small(missing.length?missing.length+' inputs unknown':'')+downstream(n.affected,[i],new Set(shown))+'</div>'
}

function downstream(items,sources,shown=new Set()){
 const origins=new Set(sources.map(i=>i.id));
 const paths=list(items.slice(0,6),n=>{
  const parents=uniq([...n.causes.values()].filter(s=>origins.has(s.source.i.id)).flatMap(s=>[...s.parents]));
  const from=list(parents.slice(0,4),p=>'#'+p.i.id+' ')+(parents.length>4?'… ':'');
  return subline(from+'→ '+(shown.has(n)?'#'+n.i.id:ilink(n.i,lName(n.r)+' · '+targetLabel(targ(D,n.i)))),esc(forecast(n.i,origins)))
 });
 return '<div class="prospects">'+fold('prospects','Potential rebuilds · '+items.length,paths+(items.length>6?small('Showing six examples'):''))+'</div>'
}

function releaseRelations(r){
 const scope=rlist(r).map(i=>dependencies().get(i.id));
 const recorded=side=>Map.groupBy(scope.flatMap(n=>[...n[side]]).filter(([n,e])=>n.r!==r&&(e.selected||e.bound)),([n])=>n.r.id);
 return {depending:recorded('uses'),dependent:recorded('users'),affected:uniq(scope.flatMap(n=>n.affected))}
}

function impact(r,down,relations=releaseRelations(r)){
 const groups=down?relations.dependent:relations.depending;
 const entries=[...groups.keys()].map(k=>H('releases',k)).sort((a,b)=>lName(a).localeCompare(lName(b)));
 let body=list(entries,o=>{
  const links=groups.get(o.id),count=kind=>links.filter(([,e])=>e[kind]).length;
  const [c,p]=down?[o,r]:[r,o],range=declaration(c,p)?.version;
  const evidence=uniq(links.map(([,e])=>relationship(e,down&&!range?e.p:null)));
  return row('rel-'+o.id,subline(rlink(o),esc(range)),stableProgress(o),subline(count('selected')+' selected · '+count('bound')+' bound',esc(evidence.slice(0,3).join(' / ')+(evidence.length>3?' …':''))))
 });
 if(!down){for(const dep of r.declaration?.depends_on||[]){
  if(entries.some(e=>pkg(D,e).name===dep.package)){continue;}
  body+=notice(esc(dep.package+' '+dep.version)+' · No selection or binding recorded','warn');
 }}
 return section(down?'dependent':'depending',down?'Dependent releases':'Depending releases',body+(down&&(body||relations.affected.length)?downstream(relations.affected,rlist(r)):''),'','relationList')
}

function releasePage(){
 const open=mode['release:'+id]??true;
 let r=H('releases',id),p=repo(D,r),is=rlist(r),ws=Ws.filter(w=>w.release_id===id||is.some(i=>w.items.includes(i.id)));
 let groups=roots().filter(g=>g.open&&g.all.some(i=>is.includes(i))),relations=releaseRelations(r);
 const links=impact(r,true,relations)+impact(r,false,relations);
 const admission=section('admission','Admission',def([['Package',pkg(D,r).name],['Version',r.version],['Check',r.check_number||'Stable'],['Admitted',tm(r.admitted_at)],['Admitted by',esc(r.admitted_by)],['Pinned source',code(r.source_commit)],['Pinned CI commit',r.declaration?.ci_commit?code(r.declaration.ci_commit):'Unknown'],['Pinned CI tree',r.declaration?.tree?code(r.declaration.tree):'Unknown'],['CI branch',esc(r.declaration?.branch)||'Unknown']])+raw(r.declaration,'Pinned declaration and build hooks'));
 const waves=section('causal','Causal waves',list(ws,waveRow),'','','waves');
 const column=body=>'<div class="releaseCardColumn">'+body+'</div>';
 return head(lName(r),countState(is),tools(action('Reconcile','reconcile','btn')),crumbs(homeLink(),route('repositories','Repositories'),repoLink(p),esc(vName(r))))+
 (r.check_number?notice(r.verification_only?'Independent verification uses Stable inputs. A passed Check never publishes.':'Legacy Check history is preserved. Its outputs are excluded from new dependencies.'):'')+
 (is.length?section('matrix','Target matrix','<div id="matrix-'+id+'"'+(open?'':' hidden')+'>'+(open?matrix([r]):'')+'</div>',gridSwitch(r,open),'matrix targetPanel'):'')+section('attention','Needs attention',list(groups,g=>issueRow(g)),jump('attention','Review causes'),'','attention')+
 '<div class="releaseCardPair" data-key="version-context">'+column(links||admission)+column(links?admission+waves:waves)+'</div>'
}
const outputLink=(id,alias)=>route('output/'+id,alias||'Output #'+id,'textlink');

function outRow(o){
 let req=H('requests',o.request_id),i=H('items',req.item_id);return row('out'+o.id,subline(outputLink(o.id,groupName(i)+' · r'+req.revision),targetLabel(targ(D,i))),membership(o),alink(o.artifact_attempt_id),tm(o.published_at))
}
const membership=o=>H('retention_marks',o.id)?tag('Pending retirement','amber'):available(D,o)?tag('Available','green','check'):o.effective===false?tag('Outside feed'):tag('Unknown');

const writerWait=a=>a.outcome?'Writer backoff':'Awaiting report';
const observedOutcome=a=>a.outcome?title(a.outcome):a.run_state==='superseded'?'Withdrawn':
 a.conclusion==='failure'&&a.report_digest===null?'GitHub failed · no accepted report':a.report_digest===null?'No accepted report':'Outcome unavailable';

function attemptStage(a){
 if(a.settled){return tag(observedOutcome(a),a.outcome==='failed'||!a.outcome&&a.conclusion==='failure'?'red':a.outcome?'green':'neutral');}
 if(a.uncertain){return tag('Delivery uncertain','amber','clock-3');}
 if(a.dispatch_state==='pending'){return tag('Reserved','blue','clock-3');}
 if(a.completed_at){return tag(writerWait(a),'amber','clock-3');}
 return tag(a.claimed_at?'Executing':'External queue','blue',a.claimed_at?'activity':'clock-3')
}

function tryRow(a){
 const t=byTry[a.id],req=H('requests',a.document_id),start=a.claimed_at??a.dispatched_at;
 return row('try'+a.id,subline(route('try/'+a.id,tryName(a),'textlink'),'Try #'+a.id+(req?' · build try '+t.number:'')+' · operation attempt '+a.number),
  subline(attemptStage(a),esc(a.reason)),subline(a.completed_at?(a.claimed_at?'Claim to completion':'Reservation to completion'):a.claimed_at?'Since claim':'Since reservation',diff(start,a.completed_at??(a.settled?null:displayTime()))),
  subline(a.run_id?'Run '+runLink(a):'Run ID unavailable','Reserved '+tm(a.dispatched_at)))
}

function slotsPage(){
 const is=R('items'),wr=writerNow(),pending=is.filter(i=>working(i)&&i.state!=='processing'&&!['Publishing','Withdrawn'].includes(stage(i))).sort(by('enrolled_at'));
 return head('Executions',capacityNow().length+' of '+M.capacity+' occupied · '+pending.length+' other items in progress',route('dispatch','Dispatch history','btn'),crumbs(homeLink()))+slots(false)+
 section('occupied','Occupied slots',list(capacityNow(),tryRow),gap('Runner identity unavailable'))+
 section('unsettled','Unsettled feed writer',wr&&!busy(wr)?tryRow(wr):'')+
 section('outstanding','Outstanding work',list(pending,i=>row('pending'+i.id,subline(ilink(i),vName(rel(D,i))),status(stage(i)),esc(next(i)),tm(i.enrolled_at))),small('Enrollment order · writer gets priority'))+
 notice('Slot blocks represent occupied capacity. '+gap('Runner names, live build steps and completion forecasts are unavailable.'))
}

function subjectEvidence(h){
 const v=h.blocking_subject;
 if(v==null){return '';}
 if(Array.isArray(v)&&h.reason_code==='dependency_cycle'){return 'Cycle · '+v.map(n=>H('items',n)?ilink(H('items',n),'Item #'+n):code(n)).join(' · ');}
 if(Array.isArray(v)&&h.reason_code==='closure_conflict'){return 'Closure conflict · '+v.map(n=>H('outputs',n)?outputLink(n)+(outItem(D,H('outputs',n))?' · '+ilink(outItem(D,H('outputs',n))):' · Producer unknown'):code(n)).join(' · ');}
 return code(json(v))
}

function buildPage(){
 let i=H('items',id),r=rel(D,i),p=repo(D,r),a=H('attempts',i.attempt_id),t=targ(D,i),h=latest(D,i)||{},ack=H('state_acknowledgements',h.id),g=roots().find(g=>g.all.includes(i)),tries=M.tries.filter(t=>t.item_id===id).map(t=>H('attempts',t.id)||{id:t.id,unloaded:true}),outs=R('outputs').filter(o=>outItem(D,o)===i),pubs=tries.flatMap(t=>planRows(D.publication_items,t.id,'attempt_id')).sort(by('publication_id')),reqs=Fx('requests','item_id',id);
 return head(targetLabel(t),lName(r)+' · Build #'+id,itemButtons(i),crumbs(homeLink(),route('repositories','Repositories'),repoLink(p),rlink(r,vName(r)),'Build'))+
 section('current','Current state',def([['State',status(stage(i))],['Recorded state',title(i.state)+(i.disposition?' · '+i.disposition:'')],['Revision',i.selected_revision||'Unallocated'],['Next revision',i.next_revision],['Latest try',i.attempt_id?alink(i.attempt_id):'None'],['Completion observed',a?.completed_at!=null?tm(a.completed_at)+' '+zone:''],['State record',h.id?'#'+h.id:'Unknown'],['Reason code',h.reason_code&&code(h.reason_code)],['Attention',ackLabel(i)],['Blocking producer',h.blocker_id&&H('items',h.blocker_id)?ilink(H('items',h.blocker_id)):null],['Blocking evidence',subjectEvidence(h)],['Acknowledged',ack&&tm(ack.acknowledged_at)+' · '+esc(ack.acknowledged_by)],['Provenance',itemWaves(i).map(wlink).join(' · ')]] )+notice(esc(next(i)),problem(i)?'warn':''))+
 section('dependencies','Build dependencies',neighborhood(i))+
 (g?section('impact',g.root===i?'Impact':'Root cause',issueRow(g),jump('attention/'+g.root.id,'Review group'),'','attention/'+g.root.id):'')+
 section('tries','Build tries',list(tries,a=>a.unloaded?row('try'+a.id,alink(a.id),'Outcome unknown'):tryRow(a)))+
 section('revisions','Published revisions',list(outs,outRow))+
 section('entries','Publication entries',list(pubs,e=>row('pub'+e.publication_id,plink(e.publication_id),alink(e.attempt_id),title(resultLabel(e)),esc(e.reason))))+
 section('requests','Immutable requests',list(reqs,q=>fold('req'+q.document_id,'Revision '+q.revision+' · '+doc(D,q).operation,def([['Document ID',q.document_id],['Build identity',code(q.identity)],['Path prefix',code(q.path_prefix)],['Family',q.family],['Registered',q.registered?'Yes':'No']])+bindingEvidence(q))))+
 section('states','State history',list(Fx('item_state_changes','item_id',i.id).sort(by('at')),s=>{
 let z=H('state_acknowledgements',s.id);return row('s'+s.id,subline('#'+s.id+' · '+title(s.state),esc(recordedCause(s)||s.disposition||s.reason)),subline(esc(s.reason)||'State recorded',z?'Acknowledged '+tm(z.acknowledged_at)+' by '+esc(z.acknowledged_by):''),s.attempt_id?alink(s.attempt_id):s.event_id?wlink(s.event_id):'',tm(s.at))
 }))+section('identity','Target & identity',def([['Item key',code(itemKey(D,i))],['Environment',code(t.name)],['Target ID',t.id],['Enrolled',tm(i.enrolled_at)],['Eligible',i.eligible?'Pass #'+i.eligible+' · '+title(i.disposition||i.state):'No pass recorded'],['Queue order',stage(i)==='Queued'?code('['+i.release_id+', '+i.id+']')+' '+gap('Rank unavailable'):''],['Last successful build',dur(M.last_build_seconds[pkg(D,r).name+'/'+t.name])]])+raw(t.environment,'Catalog environment')+pad(tools(rlink(r,'View release dependencies and dependents'),route('reads/'+i.id,'Public history and badge','btn compact'))))
}

function bindingEvidence(q){
 let b=planRows(D.frozen_bindings,q.document_id,'request_id').toSorted(by('position'));
 return b.length?fold('frozen'+q.document_id,'Frozen input evidence · '+b.length+' outputs',list(b,x=>{let o=H('outputs',x.output_id);return row('bind'+x.output_id,outputLink(x.output_id),o?code(H('requests',o.request_id)?.identity):'Output details not loaded',planRows(D.inventory,x.output_id,'output_id').map(v=>code(v.path)+'<br>'+code(v.served_sha256)).join('<br>'))})):''}

function tryPage(){
 let a=H('attempts',id),tr=byTry[id],req=H('requests',a.document_id),i=itemOf(D,a),r=i&&rel(D,i),p=tr.publication_id,restore=Fx('restores','document_id',a.document_id)[0],acts=Fx('attempt_actions','attempt_id',id);
 let child=Fx('attempt_parents','parent_attempt_id',id).map(x=>x.attempt_id),timings=Fx('attempt_timings','attempt_id',id);
 const successor=M.tries.find(t=>t.document_id===a.document_id&&t.id>a.id);
 const threshold=attemptDeadline(a,tr.kind),end=a.completed_at??(a.settled?null:displayTime());
 return head('Try #'+id+' '+attemptStage(a),tryName(a),i&&i.attempt_id===id?itemButtons(i):'',crumbs(homeLink(),route('slots','Executions'),i?ilink(i,lName(r)):p?plink(p):restore?route('restore/'+restore.id,'Restore #'+restore.id):''))+
 section('execution','Execution',def([['Kind',title(tr.kind)],['Document ID',a.document_id],['Operation',code(doc(D,a).operation)],['Operation attempt',a.number],['Build try',req&&tr.number],['Next attempt',successor&&alink(successor.id)],['Revision',req?.revision],['Dispatch',title(a.dispatch_state)],['External run',runLink(a)],['Delivery',a.uncertain?'Uncertain · observe the existing attempt':a.dispatch_state==='pending'?'Awaiting send decision':'Sent'],['Core-ci run state',title(a.run_state)],['GitHub conclusion',Object.hasOwn(a,'conclusion')?esc(a.conclusion)||'not observed':'not loaded'],['Accepted outcome',a.outcome||(!a.settled?'Pending':'No accepted report')],['Artifact',a.artifact_id?code(a.artifact_id)+' '+gap('Retrievability unknown'):''],['Settled',a.settled?'Yes':'No']])+
 (a.reason?notice(esc(a.reason),'warn'):''))+
 section('timing','Timing',def([['Reserved',tm(a.dispatched_at)],['Claimed',tm(a.claimed_at)],['Completion observed',tm(a.completed_at)],
  ['Reservation to claim',diff(a.dispatched_at,a.claimed_at)],[a.completed_at?'Claim to completion':'Since claim',diff(a.claimed_at,end)],[a.completed_at?'Reservation to completion':'Since reservation',diff(a.dispatched_at,end)],
  ['Execution threshold',dur(M.timing_seconds?.execution)],[a.completed_at?'Report grace ends':a.claimed_at?'Execution threshold at':'Claim threshold at',threshold!=null?tm(threshold):null],
  ['Remaining',threshold!=null?dur(Math.max(0,threshold-displayTime())):null],...timings.map(t=>['Reported '+esc(t.name),dur(t.seconds)])]),
  small('core-ci observations · thresholds do not prove a GitHub timeout'))+
 section('ownership','Causal ownership',def([['Waves',tr.waves.map(wlink).join(' · ')||'Unattributed'],['Parent attempts',tr.parents.map(alink).join(' · ')],['Triggered tries',child.map(alink).join(' · ')],['Publishing',tr.publishes.map(alink).join(' · ')],['Event',a.event_id&&wlink(a.event_id)]]))+
 (req?section('frozen','Frozen request',def([['Build identity',code(req.identity)],['Source commit',code(r.source_commit)],['Pinned CI commit',r.declaration?.ci_commit?code(r.declaration.ci_commit):'Unknown'],['Pinned CI tree',r.declaration?.tree?code(r.declaration.tree):'Unknown']])+bindingEvidence(req)+pad(gap('Exact workflow bytes are excluded from row transport.'))):'')+
 section('splits','Artifact splits',list(Fx('artifact_splits','attempt_id',id),s=>fold('split'+s.id,esc(s.file),def([['Name',esc(s.name)],['Native version',esc(s.version)],['Architecture',esc(s.arch)],['Original SHA-256',code(s.sha256)],['Runtime dependencies',esc(s.runtime_dependencies.join(', '))],['Provides',esc(s.provides.join(', '))]]) )),a.artifact_id?code(a.artifact_id):'')+
 section('actions','Operator actions',list(acts,x=>row(x.action,title(x.action),esc(x.acted_by),tm(x.acted_at))))+
 section('publications','Publication history',list(planRows(D.publication_items,id,'attempt_id'),e=>row('p'+e.publication_id,plink(e.publication_id),resultLabel(e),esc(e.reason)||'')))
}

const pointLink=p=>p?route('point/'+p.id,p.name,'textlink'):'Point unknown',resLink=r=>route('restore/'+r.id,'Restore #'+r.id,'textlink');
const writerBadge=s=>tag(s==='canceled'?'Canceled':title(s),s==='canceled'?'neutral':['published','restored'].includes(s)?'green':['ineligible','failed','rejected'].includes(s)?'red':['waiting','retry'].includes(s)?'amber':'blue');

function writerInfo(p){
 const a=p.status==='active'&&last(Fx('attempts','document_id',p.document_id));
 return p.status==='active'?a?.completed_at?writerWait(a):a?.claimed_at?'Writer executing':'Awaiting writer claim':p.status==='waiting'?'Waiting for existing builds and writer to settle':p.status==='retry'?'Awaiting writer dispatch':esc(p.reason)
}

function publications(){
 const ps=publicationIndex(),rs=restoreIndex(),outs=R('outputs'),cur=writerNow();
 const times=R('items').filter(i=>stage(i)==='Built').map(evaluationTime);
 const earliest=!times.length?'No waiting batch':times.includes(null)?'Unknown':tm(Math.min(...times));
 let n=outs.filter(o=>o.effective).length,can=outs.filter(o=>available(D,o)).length;
 return head('Publications','Feed membership and recovery',tools(route('points',ic('history')+'Rollback points','btn'),route('outputs','Browse outputs','btn primary')),crumbs(homeLink()))+
 section('feed','Feed state',def([['Writer',cur?alink(cur.id):'Idle'],['Effective outputs',n],['Available',can],['Reserved for retirement',R('retention_marks').length],['Awaiting publication',times.length],['Retained points',M.retained_points.length],['Earliest batch evaluation',earliest]])+(cur?tryRow(cur):''))+
 section('restores','Restores',list(rs,r=>row('restore'+r.id,subline(resLink(r),doc(D,r)?.operation||'Operation unknown'),writerBadge(r.status),pointLink(H('rollback_points',r.point_id)),writerInfo(r))))+
 section('batches','Publication batches '+num(ps.length),collection(ps,p=>{
  const stat=publicationFacts(p);
  return row('pub'+p.id,subline(plink(p.id),writerInfo(p)),writerBadge(p.status||'not loaded'),
   subline(stat.label,stat.summary),
   subline(p.resulting_commit?code(p.resulting_commit.slice(0,10)):'',p.settled_at?tm(p.settled_at):''),route('publication/'+p.id,ic('chevron-right'),'drill','Open publication '+p.id))
 }))
}

function writerLog(p){
 return section('writers','Writer tries',list(Fx('attempts','document_id',p.document_id),tryRow))+section('transitions','Writer history',list(Fx('writer_state_changes','document_id',p.document_id),x=>row('writer'+x.id,writerBadge(x.state),x.attempt_id?alink(x.attempt_id):x.event_id?wlink(x.event_id):'',esc(x.reason),tm(x.at))))
}

function publication(){
 let p=H('publications',id),facts=publicationFacts(p),ls=facts.entries,points=Fx('rollback_points','publication_id',id);
 const decision=hydrate('publications',id),retry=decision?.actions?.includes('retry'),guard=decision?.expected_canceled_event_id;
 return head('Publication #'+p.id+' '+writerBadge(p.status||'not loaded'),doc(D,p)?.operation,action('Retry publication','pubretry:'+id+':'+writerAttempt(id)+':'+encodeURIComponent(json({publication:doc(D,p)?.operation,guard:guard??0})),'btn',retry?'':refusal(decision?.refusals?.retry?.code)),crumbs(homeLink(),pubLink()))+
 (writerInfo(p)?notice(writerInfo(p)):'')+
 section('commit','Feed commit',def([['Predecessor',p.predecessor?code(p.predecessor):'Unknown'],['Resulting commit',p.resulting_commit?code(p.resulting_commit):'Unresolved'],['Settled',p.settled_at?tm(p.settled_at):['active','retry'].includes(p.status)?'Pending':'Unknown'],['Rotation point',p.rotate_point],['Rollback point',points.map(pointLink).join(' · ')],['Plan',facts.label],['Rejected entries',facts.rejected??'Unknown']]))+
 writerLog(p)+
 section('artifacts','Artifact results '+num(ls.length),list(ls,e=>{
  const t=byTry[e.attempt_id],i=H('items',t?.item_id),q=H('requests',t?.document_id),o=Fx('outputs','artifact_attempt_id',e.attempt_id)[0];
  return row('entry'+e.position,i?subline(ilink(i,groupName(i)+(q?' · r'+q.revision:'')),targetLabel(targ(D,i))):'Build not loaded',
   alink(e.attempt_id),subline(writerBadge(resultLabel(e)),e.failure?code(e.failure)+' '+esc(e.reason):esc(e.reason)||(e.first_publication?'First publication':'')),
   o&&e.result==='published'?outputLink(o.id):i?ilink(i,'Inspect build'):'')
 }))+
 section('retirements','Retirements',list(facts.retirements,x=>H('outputs',x.output_id)?outRow(H('outputs',x.output_id)):outputLink(x.output_id)))+
 section('operation','Operation evidence',(decision?raw({actions:decision.actions,refusals:decision.refusals,restore:decision.restore,expected_canceled_event_id:guard},'Publication decisions'):'')+pad('Retry uses the publication operation ID. The server rechecks the predecessor, rotation and retirement protections.'))
}

function output(){
 let o=H('outputs',id),q=H('requests',o.request_id),i=H('items',q.item_id),entries=Fx('inventory','output_id',id);
 return head('Output #'+id+' '+membership(o),groupName(i)+' · '+targetLabel(targ(D,i))+' · r'+q.revision,ilink(i,'Open build'),crumbs(homeLink(),pubLink(),route('outputs','Outputs')))+
 section('provenance','Provenance',def([['Artifact try',alink(o.artifact_attempt_id)],['Request',code(doc(D,q).operation)],['Build identity',code(q.identity)],['Published',tm(o.published_at)],['Origin waves',(M.output_waves[id]||[]).map(wlink).join(' · ')],['Effective',o.effective?'Yes':'No'],['Retirement',H('retention_marks',id)?plink(H('retention_marks',id).publication_id):'None']]))+
 section('inventory','Published inventory',list(entries,e=>{let s=H('artifact_splits',e.split_id);if(!s){return row('inv'+e.id,code(e.path),'Split details unknown',code(e.served_sha256));}return fold('inv'+e.id,esc(e.path),def([['Split #'+s.id,esc(s.file)],['Native package',esc(s.name)],['Native version',esc(s.version)],['Architecture',esc(s.arch)],['Original SHA-256',code(s.sha256)],['Served SHA-256',code(e.served_sha256)],['Runtime dependencies',esc(s.runtime_dependencies.join(', '))],['Provides',esc(s.provides.join(', '))]]),true)}))+
 section('availability','Availability history',list(Fx('availability_changes','output_id',id),e=>row('av'+e.id,e.available?'Added to feed':'Removed from feed',e.publication_id?plink(e.publication_id):route('restore/'+e.restore_id,'Restore #'+e.restore_id,'textlink'),e.attempt_id?alink(e.attempt_id):'',tm(e.at))))+
 section('retained','Retained membership',list(Fx('rollback_members','output_id',id).filter(x=>M.retained_points.includes(x.point_id)),m=>row('member'+m.point_id,pointLink(H('rollback_points',m.point_id)))) )
}

function collection(items,display){
 const batches=page==='publications',size=batches?25:50,base=batches?'publications/':'outputs/'+id+'/';
 const anchor=batches?id:idValue(sub),start=anchor?items.findIndex(i=>i.id<=anchor):0;
 const link=(n,name)=>items[n]?route(base+items[n].id,name,'btn compact'):'';
 const at=start<0?items.length:start;
 return tools(at?link(Math.max(0,at-size),'Newer'):'',link(at+size,'Older'),
  '<input id="jumpId" inputmode="numeric" aria-label="First ID" size="8" placeholder="ID">'+btn('Go','jump:'+base,'btn compact'))+
  list(items.slice(at,at+size),display)
}

const outputList=()=>R('outputs').filter(o=>!id||repo(D,rel(D,outItem(D,o))).id===id).sort(by('id',-1));

function outputs(){
 const ls=outputList();
 return head('Output inventory '+num(ls.length),'Membership is independent of the current build state.','',crumbs(homeLink(),pubLink()))+flow(tools(route('outputs','All','btn compact '+(!id?'primary':'')),...R('repositories').map(r=>route('outputs/'+r.id,short(r),'btn compact '+(id===r.id?'primary':'')))))+section('revisions','Revision history',collection(ls,outRow))
}

function points(){
 return head('Rollback points','Restore a retained feed membership by name.','',crumbs(homeLink(),pubLink()))+section('points','Retained points',list([...M.retained_points].reverse(),n=>{let p=H('rollback_points',n);return row('point'+n,subline(pointLink(p),code(p.target_commit.slice(0,12))),pointSource(p),Fx('rollback_members','point_id',n).length+' outputs',route('point/'+n,'Inspect changes','btn compact'))}))
}

function comparison(p){
 const ids=Fx('rollback_members','point_id',p.id).map(x=>x.output_id),members=new Set(ids);
 const add=ids.filter(x=>H('outputs',x)?.effective===false),remove=R('outputs').filter(o=>o.effective&&!members.has(o.id));
 const restore=p.publication_id?hydrate('publications',p.publication_id)?.restore:null;
 const complete=completePoint(p,ids),why=!M.retained_points.includes(p.id)?refusal('ineligible_rollback_point'):
  R('restores').some(x=>['active','waiting'].includes(x.status))?refusal('restore_pending'):rotationOwner(D,p.id)?refusal('rotation_in_progress'):
  p.publication_id&&(!restore||!same(restore.point_id,p.id))?'Point decision unavailable.':restore&&!restore.allowed?refusal(restore.code):'';
 return {ids,add,remove,complete,why}
}

function pointPage(){
 const p=H('rollback_points',id),{ids,add,remove,complete,why}=comparison(p);
 return head(p.name,'Rollback point #'+id,action(ic('rotate-ccw',16)+'Restore feed','restore:'+id+':'+encodeURIComponent(p.name),'btn danger',why||(!complete?'Membership incomplete':'')),crumbs(homeLink(),pubLink(),route('points','Rollback points')))+
 section('comparison','Membership comparison',def([['Target commit',code(p.target_commit)],['Source',pointSource(p)],['Reserved by',rotationOwner(D,id)?plink(rotationOwner(D,id).id):null],['Target outputs',complete?ids.length:'Unknown'],['To reinstate',complete?add.length:'Unknown'],['To remove',complete?remove.length:'Unknown']]))+
 notice('Restore pauses dispatch, waits for current work and applies the reported membership atomically. Resume dispatch manually afterward.','warn')+
 (!complete?notice('Incomplete membership evidence. The difference is unknown.'):section('reinstate','Reinstate',list(add,n=>outRow(H('outputs',n))))+section('remove','Remove from effective feed',list(remove,outRow))+
 pad(small('Membership preview · eligibility is rechecked on submission.'))+section('membership','Target membership',fold('members','Inspect all '+ids.length+' recorded outputs',list(ids,n=>outRow(H('outputs',n))))))
}

function restorePage(){
 let r=H('restores',id),p=H('rollback_points',r.point_id),w=Ws.find(x=>x.restore_id===id);
 return head('Restore #'+id+' '+writerBadge(r.status),doc(D,r).operation,route('dispatch','Dispatch controls','btn'),crumbs(homeLink(),pubLink()))+
 section('target','Restore target',def([['Point',pointLink(p)],['Pinned commit',code(p.target_commit)],['Target outputs',M.retained_points.includes(p.id)&&client.completeMembership?Fx('rollback_members','point_id',p.id).length:'Unknown'],['Origin',w&&wlink(w.id)]]))+
 notice(writerInfo(r)||'Restore settled.')+writerLog(r)+
 section('applied','Applied membership changes',list(Fx('availability_changes','restore_id',id),x=>row('restored'+x.id,outputLink(x.output_id),x.available?'Reinstated':'Removed',tm(x.at))))
}

function settings(){
 let cur=last(R('dispatch_changes').sort(by('id'))),ds=page==='dispatch';
 let body=head(ds?'Global dispatch':'Controls',ds?'Global scheduling gate and change history':'Scheduling, discovery and connection',ds?'':action(ic('refresh-cw',15)+'Reconcile','reconcile','btn primary'),crumbs(homeLink(),ds?controlsLink():''))+
 section('dispatch','Dispatch history',def([['Changed',cur?tm(cur.changed_at):'No transition'],['Changed by',initiatingActor(cur)],['In slots',capacityNow().length+' / '+M.capacity],['Queued locally',R('items').filter(i=>stage(i)==='Queued').length],['Built',R('items').filter(i=>i.state==='built'&&!problem(i)).length]]),ds?'':jump('dispatch','Change history'),'',ds?'':'dispatch');
 if(ds){return body+notice('The gate holds new builds and publications. Work already handed off, writer settlement and an admitted restore continue.')+section('history','Pause and resume history',list(R('dispatch_changes').sort(by('id',-1)),x=>row('dc'+x.id,tag(x.paused?'Paused':'Open',x.paused?'amber':'green'),initiatingActor(x),x.restore_id?route('restore/'+x.restore_id,'Restore #'+x.restore_id,'textlink'):'',tm(x.changed_at))))+section('passes','Scheduling passes',list(R('passes').slice(-12),x=>row('pass'+x.id,'Pass #'+x.id,x.scanned?'Scanned':'Open · awaiting scan',Fx('pass_events','pass_id',x.id).map(e=>wlink(e.event_id)).join(' · '),tm(x.opened_at))));}
 return body+section('operations','Operations',[
 ['rebuilds','git-fork','Automatic rebuilds','Provider settings and consumer overrides'],
 ['attention','circle-alert','Attention','Open, acknowledged and superseded problems'],
 ['slots','cpu','Executions','Running work, external queues and feed writer'],
 ['reads','file-text','Read API','Status, repository projection, item history and SVG badges'],
 ['points','history','Rollback points','Compare memberships and request a restore'],
 ['connection','activity','Connection','Stream, authority, event age and wire data'],
 ['gaps','circle-help','Contract gaps','Available evidence and remaining limits']
 ].map(([p,ico,s,desc])=>route(p,ic(ico,19)+subline(strong(s),desc)+ic('chevron-right',17),'setting')).join(''))+
 section('daemon','Daemon',def([['Version',M.daemon_version],['Started',tm(M.daemon_started_at)],['Discovery',esc(discoveryLabel())],['Operator',esc(M.email)],['Workflow repository',esc(M.workflow_repository)],['Local time zone',zone],...Object.entries(M.timing_seconds||{}).map(([k,v])=>[title(k.replaceAll('_',' ')),dur(v)])]))+
 section('results','Command results',list(commands,(c,j)=>fold('cmd'+j,c.name+' · '+tm(c.at),'<pre>'+esc(json(c,null,2))+'</pre>')))
}

function rebuilds(){
 let ps=R('repositories'),pairs=M.dependencies;if(id){ps=ps.filter(p=>p.id===id);pairs=pairs.filter(([c,p])=>c===id||p===id)}
 function toggle(on,act,label){return action(ic(on?'toggle-right':'toggle-left',23)+(on?'Enabled':'Disabled'),act+':'+!on,'btn compact '+(on?'on':'off'))}
 return head('Automatic rebuilds'+(id?' · '+short(H('repositories',id)):''),'Both permissions must be enabled for an automatic trigger.',id?route('rebuilds','All providers','btn'):'',crumbs(homeLink(),controlsLink()))+
 notice('Inhibition changes future triggers only. Re-enabling checks compatible inputs once per target.')+
 section('providers','By provider',list(ps,p=>row('provider'+p.id,route('repo/'+p.id,brand(p)+strong(short(p)),'rname'),pairs.filter(([c,pr])=>pr===p.id&&enabled(D,c,pr)).length+' of '+pairs.filter(([c,pr])=>pr===p.id).length+' direct consumers enabled',toggle(!p.propagation_paused,'provider:'+p.id))))+
 section('pairs','Consumer and provider pairs',list(pairs,([c,p])=>{
 let prov=H('repositories',p),cons=H('repositories',c),isOn=!H('disabled_rebuilds',c,p);
 return row('pair'+c+'-'+p,subline(repoLink(cons),'Consumer'),subline(repoLink(prov),'Provider'),enabled(D,c,p)?tag('Effective','green','check'):tag(prov.propagation_paused?'Provider off':'Pair off','amber'),toggle(isOn,'pair:'+c+':'+p))
 }))+
 section('settings','Setting history',list(R('rebuild_setting_changes').filter(x=>!id||x.provider_id===id||x.consumer_id===id).sort(by('id',-1)),x=>row('setting'+x.id,subline(repoLink(H('repositories',x.provider_id)),x.consumer_id?'Consumer · '+repoLink(H('repositories',x.consumer_id)):'All consumers'),tag(x.enabled?'Enabled':'Disabled',x.enabled?'green':'neutral'),subline(esc(x.changed_by),tm(x.changed_at)),x.event_id?wlink(x.event_id):'')))
}

function workloadProgress(ids){
 const states=ids.map(i=>stage(H('items',i)));
 return '<div class="workloadProgress" data-key="workload-progress"><div class="spread"><b>Build progress</b><span>'+states.filter(s=>s==='Published').length+' / '+ids.length+' published · '+states.filter(s=>s==='Passed').length+' passed</span></div>'+mixStates(states,'Distinct live-wave items'+publishedNote(ids.map(i=>H('items',i))))+small(countStages(states))+'</div>'
}

function wavesPage(){
 let live=ongoing(),ls=Ws.filter(w=>!w.running),items=uniq(live.flatMap(x=>x.items)),tries=uniq(live.flatMap(x=>x.attempts));
 return head('Waves','Shared items and tries count once across live waves.',btn(ic('search',16)+'Find a wave','findwaves','btn'),crumbs(homeLink()))+
 section('workload','Live workload',def([['Open histories',live.length],['Distinct items',items.length],['Distinct tries',tries.length],['Shared tries',tries.filter(i=>byTry[i].waves.length>1).length],['Occupied slots',tries.filter(i=>busy(H('attempts',i))).length]])+(items.length?workloadProgress(items):''))+
 section('running','Live '+num(live.length),list(live,waveRow),'','waveRows')+
 section('past','Settled '+num(ls.length),list(ls.sort(by('id',-1)),waveRow),small('Times shown where recorded'),'waveRows')
}

function waveAuthority(w){
 let c=wctrl(w.id),why=!w.running?'The wave has settled.':c==='canceled'?'Canceled authority cannot be restored.':'';
 return section('authority','Dispatch authority '+tag('Sequence '+(w.sequence??0),'violet'),pad('<div class="spread">'+subline(strong(title(c)+(w.held?' · '+w.held+' held':'')),c==='canceled'?'Only handed-off or independently authorized work can finish.':c==='paused'?'Sole-owned future work is held. Shared work may continue.':'Eligible work can proceed when all other gates allow it.')+tools(action(ic('pause',14)+'Pause','wave:paused:'+(w.sequence??0)+':'+w.id,'btn compact',why||(c==='paused'?'This wave is already paused.':'')),action(ic('play',14)+'Continue','wave:active:'+(w.sequence??0)+':'+w.id,'btn compact',why||(c==='active'?'The wave is already active.':'')),action('Cancel','wave:canceled:'+(w.sequence??0)+':'+w.id,'btn compact danger',why))+'</div>')+list(client.controls.filter(x=>x.event_id===w.id),x=>row('ctrl'+x.sequence,'#'+x.sequence,title(x.dispatch),esc(x.changed_by),tm(x.changed_at)))+(w.dispatch?raw({keys:{wave_changes:M.keys.wave_changes},rows:{wave_changes:client.controls.filter(x=>x.event_id===w.id).map(({event_id,sequence,...cols})=>[[event_id,sequence],cols])},waves:{[w.id]:w}},'Evidence · wave_changes','wave-changes'):''),'')
}

function wavePage(){
 let w=M.waves[id],evt=H('wave_events',id),ls=w.attempts.map(a=>H('attempts',a)).filter(Boolean),shared=ls.filter(a=>byTry[a.id].waves.length>1),items=w.items.map(i=>H('items',i)),passes=Fx('pass_events','event_id',id).map(e=>H('passes',e.pass_id)).filter(x=>!x.scanned);
 if(playback){return playbackPage();}
 let problems=roots().filter(g=>g.all.some(i=>items.includes(i))),ongoing=ls.filter(a=>!a.settled),pars=R('item_pending_parents').filter(p=>w.attempts.includes(p.parent_attempt_id));
 const waiting=items.filter(i=>['Blocked','Waiting'].includes(stage(i))),first=waiting[0],change=first&&latest(D,first);
 const cause=H('items',change?.blocker_id);
 const reason=first?ilink(first,targetLabel(targ(D,first)))+' · '+esc(next(first))+(cause?' · '+ilink(cause,stage(cause)+' build #'+cause.id):change?subjectEvidence(change):''):'';
 let why=ongoing.length?ongoing.length+(ongoing.length===1?' handed-off try awaiting settlement':' handed-off tries awaiting settlement'):passes.length?'Awaiting a committed scheduling pass':wctrl(id)==='paused'?'Dispatch authority paused':first?countState(waiting)+' · '+reason:countState(items)||'No recorded pending cause';
 return head('Wave #'+id+' '+waveBadge(w),waveTitle(w),tools(route('wave/'+id+'/play',ic('history')+'Playback','btn primary')),crumbs(homeLink(),route('waves','Waves')))+
 section('scope','Causal scope',def([['Started',tm(w.at)],['Last activity',tm(w.last)],['Settled',!w.running?tm(w.settled_at):null],['Requested action',(w.requested_action??evt?.requested_action)&&title(w.requested_action??evt.requested_action)],['Origin',title(w.kind)],['Admission',w.kind==='admission'&&w.release_id?esc('Admission via '+(H('releases',w.release_id)?.admitted_by||'unrecorded source')):null],['Started by',esc(w.started_by)],['Distinct items',items.length],['Tries',ls.length+' · '+shared.length+' shared'],['Repeated attempt',w.repeated_attempt_id&&alink(w.repeated_attempt_id)],['Release',w.release_id&&rlink(H('releases',w.release_id))],['Publication',w.publication_id&&plink(w.publication_id)],['Restore target',w.restored_to_point&&esc(w.restored_to_point)],['Catalog commit',w.catalog_commit&&code(w.catalog_commit)],['Changed targets',Fx('wave_event_targets','event_id',id).map(x=>H('targets',x.target_id).name).join(', ')],['Registrations',Fx('wave_event_registrations','event_id',id).map(x=>repoLink(H('repositories',x.repository_id))+(x.registered?' registered':' removed')).join(', ')]])+(w.items.length?'<div class="workloadProgress">'+waveProgressMarkup(w)+'</div>':'')+(w.running?notice(why):notice('History settled. Open playback for the recorded outcomes. Current item state can reflect later waves.'))) +
 waveAuthority(w)+section('inflight','In flight',list(ongoing,tryRow))+section('pending','Pending causes',list(pars,x=>row('par'+x.item_id+'-'+x.parent_attempt_id,ilink(H('items',x.item_id)),alink(x.parent_attempt_id))))+
 section('problems','Current problems',list(problems,g=>issueRow(g)),jump('attention','Review all'),'','attention')+
 section('items','Items now',list(uniq(items.map(i=>i.release_id)),lid=>{let r=H('releases',lid),subset=items.filter(i=>i.release_id===lid);
 return fold('wave-rel'+lid,lName(r)+small(countState(subset)),list(subset,i=>row('wi'+i.id,ilink(i,targetLabel(targ(D,i))),status(stage(i)),esc(next(i)),issues[i.id]?.blocker?ilink(H('items',issues[i.id].blocker),'Blocker #'+issues[i.id].blocker):i.attempt_id?alink(i.attempt_id):''))) }))+
 section('shared','Shared work',list(shared,a=>row('shared'+a.id,alink(a.id),byTry[a.id].waves.map(wlink).join(' · '),attemptStage(a))))+
 section('causal','Causal tries',list(ls,a=>fold('wat'+a.id,'Try #'+a.id+' · '+tryName(a)+small(byTry[a.id].parents.length?'Parents '+byTry[a.id].parents.map(n=>'#'+n).join(', '):byTry[a.id].waves.map(n=>'Wave #'+n).join(' · ')||'No recorded wave'),tryRow(a)+pad(byTry[a.id].parents.map(alink).join(' · ')))))+
 raw(evt,'Wave evidence')
}

// Read-only projection. History and live rows never share object references.
function connection(){
 let stale=now-lastEvent;
 return head('Connection','Authenticated stream · '+zone,tools(btn('Sign in','login'),btn('Reconnect','resume','btn'),btn('Fresh snapshot','fresh','btn primary')),crumbs(homeLink(),controlsLink()))+
 section('wire-health','Stream health',def([['Transport',tag(title(transport),transport==='live'?'green':'amber')],['Authoritative state',transport!=='live'?'Unverified · cached view':M.discovery_ready?'Available':'Recovering'],['Last state event',dur(stale)+' ago'],['Event time',tm(lastEvent)],['Stream error',esc(streamError)],['Stream position',code(M.run+':'+M.version)],['Discovery',esc(discoveryLabel())]]))+

 section('wire','Wire inspector',raw(M.keys,'Primary keys','pks')+
 pad('<select id="table" aria-label="View rows">'+list(Object.keys(M.keys),t=>'<option>'+esc(t)+'</option>')+'</select>'+btn('View rows','rows'))+
 (lastPatch&&transport==='live'?fold('patch','Latest received patch','<pre>'+esc(lastPatch)+'</pre>') :''))+
 section('reads','History reads',list(apiReads,(x,j)=>row('read'+j,code('GET '+x.path),x.status+' · '+esc(x.policy))))
}
let sidebarPinned=true;
try{sidebarPinned=localStorage.getItem('core-ci-sidebar')!=='collapsed'}catch{}
const sidebarFits=()=>typeof matchMedia==='undefined'||matchMedia('(min-width:1280px)').matches;
const sidebarExpanded=()=>sidebarPinned&&sidebarFits();

function setSidebarPinned(pinned){
 sidebarPinned=pinned;
 try{localStorage.setItem('core-ci-sidebar',pinned?'expanded':'collapsed')}catch{}
 activeMenu='';$('#popup').innerHTML='';
 document.body.classList.toggle('sidebarPinned',sidebarPinned);
 render(false,true);
 (pinned?$('.navToggle'):$('.navExpand')||$('.navToggle'))?.focus({preventScroll:true})
}

function navPanel(){
 const navs=[['home','layout-grid','Overview'],['repositories','git-branch','Repositories'],['distributions','server','Distributions'],['waves','layers','Waves'],['slots','cpu','Executions'],['publications','package','Publications'],['attention','circle-alert','Attention'],['controls','sliders-horizontal','Controls']];
 const cur=['repositories','repo','release','build'].includes(page)?'repositories':['distributions','distribution'].includes(page)?'distributions':['wave','waves'].includes(page)?'waves':['publications','publication','restore','point','points','output','outputs'].includes(page)?'publications':['controls','rebuilds','dispatch','connection','reads','gaps'].includes(page)?'controls':['slots','attention'].includes(page)?page:page==='try'?'slots':'home';
 const open=roots().filter(g=>g.open).length;
 return list(navs,([p,i,n])=>'<a href="#'+p+'" class="'+(cur===p?'active':'')+'"'+(cur===p?' aria-current="location"':'')+'>'+ic(i,17)+'<span>'+n+'</span>'+(p==='waves'?'<b class="navnum">'+ongoing().length+'</b>':p==='attention'?'<b class="navnum'+(open?' hot':'')+'">'+open+'</b>':'')+'</a>')
}

const stages=['Published','Passed','Failed','Rejected','Blocked','Held','Unsupported','Withdrawn','Archived','Unknown','Publishing','Built','Building','External queue','Queued','Waiting'];
const progressStages=stages.slice(2,10).concat(stages.slice(0,2),stages.slice(10));

function progressLegend(){
 const release=page==='release'?H('releases',id):page==='build'?rel(D,H('items',id)||{}):null;
 const wave=page==='wave'&&M.waves[id];
 const releases=release?[release]:wave?uniq(wave.items.map(k=>H('items',k)?.release_id)).map(k=>H('releases',k)).filter(Boolean):
  page==='repo'?R('releases').filter(r=>repo(D,r)?.id===id):page==='repositories'?R('releases').filter(r=>!!r.check_number===check):R('releases');
 const writer=releases.some(r=>!r.verification_only),verify=releases.some(r=>r.verification_only);
 const applicable=progressStages.slice(8).concat(progressStages.slice(0,8).reverse()).filter(s=>s==='Passed'?verify:s==='Archived'?releases.some(r=>r.check_number&&!r.verification_only):
  writer||!['Published','Publishing','Built','Rejected'].includes(s));
 return '<section class="navLegend" data-key="progress-legend" aria-label="Progress bar color legend"><h2>Build progress</h2>'+list(applicable,s=>'<div class="navLegendItem"><i style="background:'+schemes[s][3]+'" aria-hidden="true"></i><span>'+s+'</span></div>')+'</section>'
}

function navToggle(){
 const pinned=sidebarExpanded(),open=pinned||activeMenu==='menu',label=pinned?'Collapse navigation':activeMenu==='menu'?'Close navigation menu':'Open navigation menu';
 return '<button type="button" class="navToggle iconbtn'+(pinned?' pinned':'')+'" data-key="nav-toggle" data-act="'+(pinned?'collapse-sidebar':'menu')+'" aria-controls="primaryNavigation" aria-expanded="'+open+'" aria-label="'+label+'" title="'+label+'">'+ic(pinned?'panel-right-close':'menu',20)+'</button>'
}

function updateNavigation(){
 const nav=$('#primaryNavigation');
 nav.classList.toggle('open',activeMenu==='menu'&&!sidebarExpanded());
 const trigger=$('.navToggle');if(trigger){trigger.setAttribute('aria-expanded',String(sidebarExpanded()||activeMenu==='menu'));if(!sidebarExpanded()){const label=activeMenu==='menu'?'Close navigation menu':'Open navigation menu';trigger.setAttribute('aria-label',label);trigger.title=label}}
}
const deskView=()=>typeof matchMedia==='undefined'||matchMedia('(min-width:1100px)').matches;
const peekView=()=>typeof matchMedia==='undefined'||matchMedia('(min-width:1780px)').matches;
const emphasis=(s,c)=>'<span class="'+c+'">'+s+'</span>',thin=(s)=>emphasis(s,'muted');
const heading=(icon,label,extra='',opts='',path='')=>'<div class="hd"><h2>'+(path?route(path,ic(icon,17)+label,'cardHeading'):ic(icon,17)+label)+extra+'</h2>'+opts+'</div>';
const infoLine=(label,value)=>value!==undefined&&value!==''?'<div class="infoLine"><span>'+label+'</span><div>'+value+'</div></div>':'';
const previewLink=(i,s)=>btn(s,'inspect:'+i.id,'plainlink','Inspect '+itemKey(D,i));

function shell(){
 const brand=route('home',logo+'core-ci','word'),toggle=navToggle(),pinned=sidebarExpanded();
 const expand=!pinned&&sidebarFits()?'<button type="button" class="navExpand iconbtn" data-key="nav-expand" data-act="expand-sidebar" aria-controls="primaryNavigation" aria-expanded="false" aria-label="Expand navigation" title="Expand navigation">'+ic('panel-right-open',20)+'</button>':'';
 const paused=gate(D),busy=R('restores').some(x=>['active','waiting'].includes(x.status));
 const context=page==='release'&&H('releases',id)?repo(D,H('releases',id))?.id:page==='repo'?id:0;
 const controls=btn(ic('search',15)+'<span>Go to identity</span><kbd>/</kbd>','search','searchbtn','Search by identity')+
  btn(ic('keyboard',18),'keys','iconbtn keyhelp','Keyboard shortcuts')+
  route('dispatch','<i></i>Dispatch '+(paused?'paused':'open'),'gate '+(paused?'paused':''))+
  action(ic(paused?'play':'pause',14)+(paused?'Resume':'Pause')+' dispatch','dispatch:'+!paused,'btn inverse',busy?'A restore owns the dispatch pause until it finishes.':'')+
  action(ic('plus',15)+'Admit tag','admit'+(context?':'+context:''),'btn primary');
 return '<div class="wrap"><div class="shellBrand">'+brand+toggle+expand+'</div>'+historyButtons()+
  '<div class="topright"><details class="global"><summary aria-label="Global actions">'+ic('chevron-down',18)+'</summary><div class="offers">'+controls+'</div></details>'+
  btn('<i></i>'+title(sessionLabel())+(playback?' · Playback':'')+ic('chevron-down',13),'live','connection '+(reasonOffline()?'off':''),'Connection status')+'</div></div>'
}

function foot(){
 return '<div>'+emphasis((pendingView?'Layout held · ':'')+dur(now-lastEvent)+' since update','sse')+'</div><div>'+route('controls','core-ci '+M.daemon_version,'versionfoot')+'<span class="deskClock">'+ic('clock-3',13)+code(tm(displayTime(),false))+' '+esc(zone)+'</span></div>'
}

function repositoryProgress(){
 const header='<div class="mgrid domains"><span>Repository</span><span>Release</span><span class="commitid">Source</span><span class="repoTrack">Build progress</span><span class="published">'+(check?'Passed / Published':'Published')+'</span><span class="extra">In progress</span></div>';
 const body=list(R('repositories'),p=>{
  const l=latestRel(D,p.id,check),items=l?rlist(l):[];
  const name=route('repo/'+p.id,brand(p,17)+strong(esc(short(p))),'rname');
  const label=l?rlink(l,code('v'+l.version)+(l.check_number?'<span class="checkn">#'+l.check_number+'</span>':'')):thin('—');
  const source='<span class="commitid">'+(l?code(l.source_commit.slice(0,8)):'—')+'</span>';
  const total=items.length,done=items.filter(i=>['passed','published'].includes(i.state)).length;
  const empty=!l&&check&&latestRel(D,p.id)?'No check run admitted'+action('Reconcile','reconcile','btn compact'):'No stable release admitted';
  const progress=total?route('repo/'+p.id,mix(items),'repoTrack','Open repository '+lName(l)+' · '+countState(items)+publishedNote(items)):'<span class="repoTrack muted">'+(l?'No builds':empty)+'</span>';
  const count=total?route('release/'+l.id,'<b>'+done+'</b><span> / '+total+'</span>','textlink','Open release '+lName(l)+' · '+done+' of '+total+(l.verification_only?' passed':' published')+publishedNote(items)):'—';
  const active=items.filter(i=>working(i)&&stage(i)!=='Withdrawn').length;
  return '<div class="mgrid dataline" data-key="repo-'+p.id+'">'+name+label+source+progress+'<div class="published">'+count+'</div><div class="extra">'+(total?active:'—')+'</div></div>'
 });
 return '<div class="repoBars">'+header+body+'</div>'
}

function repositoryIndex(){
 return head('Repositories',R('repositories').length+' repositories · '+(check?'Latest check runs':'Current stable releases'),'',crumbs(homeLink()))+
 section('releases','Repository releases',R('repositories').length?repositoryProgress():notice('No repositories in the registry.'),seg([['Stable','stable'],['Checks','checks']],check?'checks':'stable'))
}
function osIcon(os){
 const box=os==='rocky'?'32.34 32.3 192 192':os==='openwrt'?'0 0 12.883 15.447':'0 0 24 24';
 const mark=Object.hasOwn(distro,os)?'<svg width="17" height="17" viewBox="'+box+'">'+distro[os]+'</svg>':ic('server');
 return '<span class="brand osMark" aria-hidden="true">'+mark+'</span>'
}
const targetLabel=t=>osIcon(t?.environment?.distribution)+brief(t);
const distributionPath=(name,version)=>'distribution/'+encodeURIComponent(String(name))+(version===undefined?'':'/'+encodeURIComponent(String(version)));
function browse({name,label,path}){
 const valid=typeof path==='string'&&path.length<=255&&/^[\w./-]+$/.test(path);
 const link=valid?externalLink(M.package_browse_root,path.split('/'),'Browse '+label+' packages','browseLink'):'';
 return '<span class="browse" data-key="browse-'+esc(name)+'"'+(link?'':' hidden')+'>'+link+'</span>'
}

function distributionCatalog(){
 const targets=R('targets').filter(t=>typeof t.environment?.distribution==='string'&&t.environment.distribution);
 return Array.from(Map.groupBy(targets,t=>t.environment.distribution),([name,targets])=>{
  const dated=targets.filter(t=>t.environment.release!=null&&t.environment.release!=='');
  const versions=Array.from(Map.groupBy(dated,t=>String(t.environment.release)),([version,targets])=>({version,targets}));
  const {distribution_label:label,distribution_browse_path:path}=targets[0].environment;
  return {name,label:label||name,path,targets,versions,missing:targets.length-dated.length}
 })
}
const currentStableReleases=()=>R('repositories').map(p=>latestRel(D,p.id)).filter(Boolean);
const catalogItems=(targets,releases=currentStableReleases())=>{
 const ids=new Set(targets.map(t=>t.id));
 return releases.flatMap(l=>rlist(l).filter(i=>ids.has(i.target_id)))
};
const catalogAttention=items=>{
 const ids=new Set(items.map(i=>i.id));
 return section('attention','Needs attention',list(roots().filter(g=>g.open&&g.all.some(i=>ids.has(i.id))),g=>issueRow(g)),jump('attention','Review all'),'','attention')
};

function distroProgress(catalog,d=null,releases=currentStableReleases()){
 const header='<div class="mgrid domains"><span>'+(d?'Version':'Distribution')+'</span><span>'+(d?'Targets':'Versions')+'</span><span class="repoTrack">Build progress</span><span class="published">Published</span></div>';
 const body=list(catalog,entry=>{
  const items=catalogItems(entry.targets,releases),total=items.length,done=items.filter(i=>['passed','published'].includes(i.state)).length;
  const path=distributionPath(d?d.name:entry.name,entry.version),label=d?entry.version:entry.label;
  const name=route(path,(d?'':osIcon(entry.name))+strong(esc(label)),'rname');
  const progress=total?route(path,mix(items),'repoTrack','Open distribution '+label+' · '+countState(items)+publishedNote(items)):'<span class="repoTrack muted">No builds</span>';
  const count=total?route(path,'<b>'+done+'</b><span> / '+total+'</span>','',countState(items)+publishedNote(items)):'—';
  return '<div class="mgrid dataline" data-key="'+path+'"><span>'+name+(d?'':browse(entry))+'</span><span>'+ (d?entry.targets.length:entry.versions.length)+'</span>'+progress+'<div class="published">'+count+'</div></div>'
 });
 return '<div class="repoBars distroBars">'+header+body+'</div>'
}

function distributionIndex(catalog=distributionCatalog()){
 const unknown=R('targets').filter(t=>!t.environment?.distribution);
 return head('Distributions',catalog.length+' distributions · Current stable releases','',crumbs(homeLink()))+
 section('catalog','Target catalog',catalog.length?distroProgress(catalog):notice('No distributions in the target catalog.'))+
 (unknown.length?notice(unknown.length+' catalog targets have no distribution identity.','warn'):'')
}

function distributionPage(){
 const d=distributionCatalog().find(d=>d.name===id),version=d?.versions.find(v=>v.version===sub);
 if(!d||sub!==undefined&&!version){return distributionIndex();}
 const targets=version?.targets||d.targets,items=catalogItems(targets),base=crumbs(homeLink(),route('distributions','Distributions'),version?route(distributionPath(d.name),esc(d.label)):'');
 if(!version){
  return head(osIcon(d.name)+esc(d.label)+browse(d),d.versions.length+' versions · '+d.targets.length+' targets · Current stable releases','',base)+
   section('versions','Distribution versions',d.versions.length?distroProgress(d.versions,d):notice('No version identities in the target catalog.'))+
   (d.missing?notice(d.missing+' catalog targets have no version identity.','warn'):'')+catalogAttention(items)
 }
 const groups=currentStableReleases().map(l=>{
  const p=repo(D,l),is=catalogItems(targets,[l]);
  return {items:is,release:l,key:'release-'+l.id,aria:lName(l),title:'<div class="system"><b>'+route('repo/'+p.id,brand(p,17)+esc(short(p)))+'</b></div><div class="osv"><span>'+rlink(l,esc(vName(l)))+'</span></div>'}
 }).filter(g=>g.items.length);
 const included=new Set(items.map(i=>i.target_id)),unused=targets.filter(t=>!included.has(t.id));
 return head(osIcon(d.name)+esc(d.label+' '+sub)+browse(d),targets.length+' targets · '+(items.length?countState(items):'No builds')+' · Current stable releases','',base)+
 section('stable','Current stable releases',groups.length?catalogMatrix(groups,'Repository','Release'):notice('No builds for current stable releases.'),'','matrix')+
 catalogAttention(items)+
 section('unused','Targets without current stable builds',list(unused,t=>row('target-'+t.id,subline(esc(t.name),esc(t.environment?.arch||'')))))
}

function matrixCellTip(i,l,t,s,label){
 const a=H('attempts',i.attempt_id);
 return [
  lName(l)+' · '+brief(t)+(label===t.name?' · '+label:''),
  'Build #'+i.id+' · '+s,
  'Revision '+(i.selected_revision||'unallocated')+' · Latest try '+(i.attempt_id?'#'+i.attempt_id:'none'),
  next(i,s),
  a?.completed_at!=null?'Completion observed '+tm(a.completed_at)+' '+zone:''
 ].filter(Boolean).join('\n')
}

function matrix([l]){
 const groups=Map.groupBy(rlist(l),i=>{
  const e=targ(D,i).environment||{};
  return json([e.distribution,e.release])
 });
 return catalogMatrix([...groups.values()].map(group=>{
  const e=targ(D,group[0]).environment||{},os=e.distribution;
  return {items:group,release:l,key:'targets-'+group[0].target_id,aria:[e.distribution_label||os,e.release].join(' '),
   title:'<div class="system"><b>'+(os?route(distributionPath(os),osIcon(os)+esc(e.distribution_label||os)):osIcon(os)+'Unknown')+'</b></div><div class="osv"><span>'+(os&&e.release!=null?route(distributionPath(os,e.release),esc(e.release)):'Unknown')+'</span></div>'}
 }),'Distribution','Version',l)
}

function catalogMatrix(groups,firstHeading,secondHeading,release=null){
 if(!groups.length){return '';}
 const items=groups.flatMap(g=>g.items),totals={},nodes=dependencies();
 const arch=i=>targ(D,i).environment?.arch;
 const axes=uniq(items.map(arch));
 const shared=axes.length<=7&&axes.every(Boolean)&&groups.every(g=>new Set(g.items.map(arch)).size===g.items.length);
 const headings=shared?'<div class="arch">'+list(axes,a=>'<span>'+esc(a)+'</span>')+'</div>':'';
 const summary='<span class="published">'+(release?.verification_only?'Passed':'Published')+'</span><span class="extra">In progress</span>';
 const head='<div class="mgrid domains"><div class="catalogHead"><span>'+firstHeading+'</span><span>'+secondHeading+'</span><div class="system"><b>Architecture</b>'+headings+'</div></div>'+summary+'</div>';
 const body=list(groups,(g,k)=>{
  const group=g.items,l=g.release;
  const counts=Map.groupBy(group,arch);
  const ordered=shared?axes.map(a=>group.find(i=>arch(i)===a)):group;
  const cells=list(ordered,i=>{
   if(!i){return '<span class="blank" aria-hidden="true">—</span>';}
   const t=targ(D,i),s=stage(i),[clr,ico]=schemes[s];totals[s]=(totals[s]||0)+1;
   const label=arch(i)&&counts.get(arch(i)).length===1?arch(i):t.name;
   const name=matrixCellTip(i,l,t,s,label);
   const cl='cell '+clr+(s==='Building'?' spin':'')+(highlight&&highlight!==s?' dimmed':'');
   return '<div class="quads" data-key="target-'+i.id+'"><div class="arch"><span>'+esc(label)+'</span></div><a href="#build/'+i.id+'" class="'+cl+'" data-spot="'+i.id+'" data-x="'+t.id+'" data-y="'+k+'" '+hint(name)+'>'+ic(ico,15)+(nodes.get(i.id)?.causes.size?ic('refresh-cw',11):'')+'</a></div>'
  });
  return '<div class="catalogRow dataline" data-key="'+g.key+'" role="group" aria-label="'+esc(g.aria)+'">'+g.title+'<div class="catalogCells">'+cells+'</div></div>'
 });
 const done=items.filter(i=>['passed','published'].includes(i.state)).length;
 const count='<b>'+done+'</b><span> / '+items.length+'</span>';
 const impacts=new Set(items.filter(i=>nodes.get(i.id)?.causes.size).map(i=>i.id)).size;
 const stats='<div class="published" '+hint(countState(items)+publishedNote(items)+(impacts?' · Potential rebuilds '+impacts:''))+'><span class="compactPublished">'+(release?.verification_only?'Passed':'Published')+'</span>'+(release?rlink(release,count):'<span>'+count+'</span>')+'</div><div class="extra">'+items.filter(i=>working(i)&&stage(i)!=='Withdrawn').length+'</div>';
 const legend='<div class="matrixkey">'+list(stages.filter(s=>totals[s]||highlight===s),s=>btn('<span class="cell '+schemes[s][0]+'">'+ic(schemes[s][1],12)+'</span>'+s+' <b>'+(totals[s]||0)+'</b>','show:'+s,'keyitem'+(highlight===s?' ison':''),(highlight===s?'Clear emphasis':'Highlight '+s)+' · '+schemes[s][2]))+'</div>';
 return '<div class="gridmatrix verticalGrid repoGrid'+(shared?' commonAxes':'')+'">'+head+'<div class="mgrid dataline releaseGrid"><div class="catalogStack">'+body+'</div>'+stats+'</div></div>'+legend
}

function compactStatus(name,cls,icn){return '<span class="signal '+cls+'">'+ic(icn,14)+name+'</span>'}

function issuePane(){
 let open=roots().filter(g=>g.open),all=Object.values(issues),ack=all.filter(h=>h.acknowledged).length,sup=all.filter(h=>h.superseded_by).length;
 let rows=list(open,g=>{
  let i=g.root,p=repo(D,rel(D,i)),children=g.children,expanded=!collapsed.has(i.id),n=children.length;
  let kids=list(children,c=>{
    let l=rel(D,c),parent=H('items',issues[c.id].blocker);
    return '<div class="kid '+(parent&&parent!==i?'indirect':'')+'" data-key="kid-'+c.id+'">'+ic('corner-down-right',14)+previewLink(c,short(repo(D,l)))+code(vName(l))+(parent&&parent!==i?'<span class="via">via '+short(repo(D,rel(D,parent)))+'</span>':'')+status('Blocked')+'</div>'
  });
  return '<article data-key="issue'+i.id+'"><div class="issueTitle">'+ic('circle-x',17)+ilink(i,short(p))+code(vName(rel(D,i)))+'<span class="issueBadge">'+status(stage(i))+'</span></div>'+
   '<div class="location">'+targetLabel(targ(D,i))+'</div><p class="reason">'+esc(next(i))+'</p>'+
   (n?btn(ic(expanded?'chevron-down':'chevron-right',14)+n+' blocked builds','expand:'+i.id,'expand')+(expanded?'<div class="kids">'+kids+'</div>':''):'')+
   '<div class="causeTools">'+itemButtons(i)+btn(ic('panel-right-open',15),'inspect:'+i.id,'mini','Inspect build #'+i.id)+'</div></article>'
 });
 return '<section class="pane problems" data-key="attention">'+heading('circle-alert','Needs attention',num(open.length),jump('attention','Review all'),'attention')+'<div class="paneScroll">'+(rows||notice('No open root causes.','ok','circle-check'))+'</div><div class="panefoot">'+route('attention/0/acked',ic('check-check',14)+ack+' acknowledged records')+route('attention/0/sup',ic('replace',14)+sup+' superseded records')+'</div></section>'
}
function activePane(){
 const as=capacityNow().sort(by('dispatched_at')),wr=writerNow(),pending=R('items').filter(i=>stage(i)==='Queued').length;
 let counts=[0,0,0,M.capacity-as.length],ends=displayTime(),max=Math.max(1,...as.map(a=>ends-a.dispatched_at));
 let chips=list(as,a=>{let k=doc(D,a).kind!=='build'?2:a.claimed_at?0:1;counts[k]++;return route('try/'+a.id,'','rblock d'+k,'Try #'+a.id+' · '+tryName(a))})+'<i class="d3 rblock"></i>'.repeat(Math.max(0,counts[3]));
 let key=list(['running','external queue','writer','free'],(v,k)=>'<span><i class="dot d'+k+'"></i>'+counts[k]+' '+v+'</span>');
 let rows=list(as,a=>{
  let i=itemOf(D,a),target=i?targ(D,i):null,l=i&&rel(D,i),owner=i?short(repo(D,l)):tryName(a),writer=!i,run=!!a.claimed_at,
  handoff=ends-a.dispatched_at,queue=(a.claimed_at||ends)-a.dispatched_at,elapsed=ends-(a.claimed_at||a.dispatched_at);
  let name=writer?'Writer':run?'Running':'Queued',label=writer?(run?'Writer executing':'Writer awaiting external claim'):run?'Executing':'Reserved · awaiting external claim';
  if(a.uncertain){name='Uncertain';label='Observing the existing attempt'}
  else if(a.dispatch_state==='pending'){name='Reserved';label='Reserved · awaiting send decision'}
  let ruler='<span class="ruler" '+hint('Since reservation '+durationText(handoff)+' · time before claim '+durationText(queue)+(run?' · since claim '+durationText(elapsed):'')+' · relative to the longest current reservation')+'><i class="d1" style="width:'+100*queue/max+'%"></i><i class="d'+(writer?2:0)+'" style="width:'+100*(handoff-queue)/max+'%"></i></span>';
  return '<div class="execrow" data-key="exec'+a.id+'">'+tryLink(a.id)+'<strong>'+runLink(a,true)+esc(owner)+'</strong><span class="execTarget">'+(target?targetLabel(target):doc(D,a).kind==='restore'?'Restore':'Feed')+'</span><span class="execRun">'+runLink(a)+'</span><span class="workstate" '+hint(label)+'>'+compactStatus(name,writer?'violet':run?'blue':'neutral',run?writer?'upload':'loader-circle':'clock-3')+'</span>'+ruler+'<span class="elapsed">'+dur(elapsed)+'</span></div>'
 });
 return '<section class="pane activityPane" data-key="activity">'+heading('cpu','Execution slots','<span class="occupied">'+as.length+' / '+M.capacity+'</span>',jump('slots','Executions'),'slots')+
  '<div class="load"><div class="capacity">'+chips+'</div><div class="scaleKey">'+key+'</div></div>'+
  (as.length?'<div class="execrow labels"><span>Try</span><span>Work</span><span>Target</span><span class="execRun">Run ID</span><span>State</span><span class="rulerName">Wait / run</span><span class="elapsed">Elapsed</span></div>':'')+
  '<div class="paneScroll">'+(rows||notice('No execution reservations.'))+'</div>'+
  '<div class="panefoot">'+route('slots',ic('list',15)+pending+' queued locally')+route('publications',ic('database',14)+(wr?wr.completed_at?writerWait(wr):'Writer · '+(wr.claimed_at?'executing':'awaiting claim'):'Writer idle'))+'</div></section>'
}

function countStages(values,counts={}){
 for(const value of values){const s=schemes[value]?value:'Unknown';counts[s]=(counts[s]||0)+1}
 return stages.filter(s=>counts[s]).map(s=>counts[s]+' '+s.toLowerCase()+' / '+values.length+' ('+Number((counts[s]*100/values.length).toFixed(2))+'%)').join(' · ')
}

function mixStates(values,context=''){
 const counts={},label=(context?context+' · ':'')+(countStages(values,counts)||'No builds');
 let end=0;
 const layers=progressStages.map((s,k)=>{
  end=(s==='Published'?0:end)+(counts[s]||0);
  return '<i data-stage="'+s+'" data-end="'+end+'" style="'+(k<8?'right':'left')+':0;background:'+schemes[s][3]+';width:'+(values.length?100*end/values.length:0)+'%"></i>'
 });
 return '<span class="mix" role="img" tabindex="0" data-total="'+values.length+'" data-key="bar-'+client.generation+'" '+hint(label)+'>'+layers.reverse().join('')+'</span>'
}

function mix(items){
 const scope=[...new Map(items.map(i=>[i.id,i])).values()];
 return mixStates(scope.map(stage),publishedNote(scope).trim())
}

function updateBar(bar,next){
 const layers=[...bar.children],widths=[...next.children].map(layer=>layer.style.width);
 const growth=layers.map((layer,k)=>next.children[k].dataset.end*bar.dataset.total-layer.dataset.end*next.dataset.total);
 const snap=playback&&!playback.playing||matchMedia('(prefers-reduced-motion: reduce)').matches||
  !+bar.dataset.total||!+next.dataset.total||growth.some((gain,k)=>gain<(k<6?growth[0]:0));
 const [track,...starts]=[bar,...layers].map(node=>node.getBoundingClientRect().width);
 const paths=layers.map((layer,k)=>{
  const motion=!snap&&layer.style.width===widths[k]?layer.getAnimations()[0]:null;
  const future=motion?.effect.getKeyframes().slice(1).map(f=>[f.computedOffset-motion.currentTime/300,parseFloat(f.width)]).filter(([t])=>t>0);
  return future?.length?[[0,100*starts[k]/track],...future]:[]
 });
 // Sample unchanged trajectories at every bend. Between these offsets all edges are linear.
 const offsets=uniq(paths.flat().map(([t])=>t).filter(t=>t>0&&t<1)).sort((a,b)=>a-b);
 const frames=layers.map(()=>[]);
 for(const offset of offsets){
  const fixed=paths.map((path,k)=>{
   const j=path.findIndex(([t])=>t>=offset);
   const [a,x]=path[j-1]||[],[b,y]=path[j]||[];
   return j>0?x+(y-x)*(offset-a)/(b-a):layers[k].style.width===widths[k]?parseFloat(widths[k]):null
  });
  const width=k=>(1-offset)*100*starts[k]/track+offset*parseFloat(widths[k]);
  fixed[0]??=Math.max(fixed.slice(1,8).find(v=>v!=null)??0,Math.min(width(0),100-(fixed.slice(9).find(v=>v!=null)??0)));
  fixed[8]=100-fixed[0];
  layers.forEach((layer,k)=>{
   const high=fixed.slice(k<8?0:8,k).findLast(v=>v!=null)??100,low=fixed.slice(k+1,k<8?8:16).find(v=>v!=null)??0;
   frames[k].push({offset,width:Math.max(low,Math.min(high,fixed[k]??width(k)))+'%'})
  })
 }
 layers.forEach((layer,k)=>{
  if(snap||layer.style.width!==widths[k]){
   for(const motion of layer.getAnimations()){motion.cancel()}
   if(!snap&&track&&k!==8){layer.animate([{width:starts[k]+'px'},...frames[k],{width:widths[k]}],300)}
  }
 })
}

function wavePane(){
 let live=ongoing(),all=Ws.slice().sort(by('id',-1)),ws=live.length?live:all.filter(w=>!w.running).slice(0,6);
 let content=list(ws,w=>{
  let progress=waveProgress(w),active=w.attempts.filter(i=>busy(H('attempts',i))).length;
  let r=H('releases',w.release_id),c=wctrl(w.id),s=r&&w.kind==='admission'?short(repo(D,r)):title(w.kind);
  return '<div class="wline" data-key="wave-'+w.id+'">'+route('wave/'+w.id,'#'+w.id,'numlink')+route('wave/'+w.id,'<strong>'+s+'</strong>'+(r?code(vName(r)):''),'wname',waveTitle(w))+'<span class="started">'+code(tm(w.at,false))+'</span>'+(progress.states.length?'<span class="waveMiniProgress"'+(!w.running?' data-settled-wave="'+w.id+'"':'')+'>'+mixStates(progress.states,progress.label+' · '+progress.description)+'</span>':tag(c==='active'?title(w.kind):title(c),'neutral'))+'<span class="wsNum">'+active+'</span>'+route('wave/'+w.id+'/play',ic('circle-play',16),'mini','Playback wave #'+w.id)+'</div>'
 });
 return '<section class="pane wavesPane" data-key="livewaves">'+heading('layers',live.length?'Live waves':'Settled waves',num(ws.length),jump('waves','All waves'),'waves')+'<div class="wline labels"><span>Wave</span><span>Origin</span><span class="started">Started</span><span>'+(live.length?'Items now':'Recorded state')+'</span><span class="wsNum">Slots</span><span></span></div><div class="paneScroll">'+content+'</div></section>'
}

function feedPane(){
 let ps=publicationIndex().filter((p,n)=>n<5||['active','retry'].includes(p.status)),rs=R('restores').filter(x=>['active','waiting'].includes(x.status)),built=R('items').filter(i=>stage(i)==='Built').length;
 let body=list(rs,r=>'<div class="batchline">'+resLink(r)+writerBadge(r.status)+'<span>'+writerInfo(r)+'</span></div>')+
 list(ps,p=>{
  const stats=publicationFacts(p);
  return '<a class="batchline" data-key="pub'+p.id+'" href="#publication/'+p.id+'">'+emphasis('#'+p.id,'numlink')+
   emphasis(stats.label,'entrycount')+writerBadge(p.status||'not loaded')+'<span class="pubdetail" '+hint([stats.summary,p.reason||writerInfo(p)].filter(Boolean).join(' · '))+'>'+stats.summary+'</span><span class="settledAt">'+(p.settled_at?code(tm(p.settled_at,false)):'—')+'</span></a>'
 });
 return '<section class="pane feedPane" data-key="feed">'+heading('package','Publications',built?'<span class="dimtxt">'+built+' awaiting batch</span>':'',jump('publications','All batches'),'publications')+'<div class="batchline labels"><span>Batch</span><span>Plan</span><span>State</span><span>Result</span><span class="settledAt">Settled</span></div><div class="paneScroll">'+body+'</div></section>'
}

function inspector(i){
 const l=rel(D,i),p=repo(D,l),a=H('attempts',i.attempt_id),h=latest(D,i),is=issues[i.id],listings=M.tries.filter(t=>t.item_id===i.id),states=Fx('item_state_changes','item_id',i.id).reverse(),waves=itemWaves(i),out=R('outputs').filter(o=>H('requests',o.request_id)?.item_id===i.id);
 return '<aside class="pane inspector" data-key="inspector">'+heading('panel-right','Build inspector',code('#'+i.id),btn(ic('x',17),'dismiss','mini','Close inspector'),'build/'+i.id)+
 '<div class="paneScroll" data-key="inspect-body'+i.id+'"><div class="inspecttop">'+tools(brand(p,17),route('repo/'+p.id,strong(short(p))),rlink(l,code(vName(l))))+'<h3>'+targetLabel(targ(D,i))+'</h3>'+tools(status(stage(i)),ackLabel(i))+'<p>'+esc(next(i))+'</p>'+itemButtons(i)+'</div>'+
 '<div class="inspectProps">'+infoLine('Revision',i.selected_revision||'Unallocated')+infoLine('State record',h?'#'+h.id:'Unknown')+infoLine('Enrolled',tm(i.enrolled_at))+infoLine('Try',a?tryLink(a.id):'')+infoLine('External run',a?.run_id?runLink(a):'')+infoLine('Operation',a?code(doc(D,a).operation):'')+infoLine('Triggered by',waves.map(wlink).join(' · '))+infoLine('Blocker',is?.blocker?ilink(H('items',is.blocker)):'')+infoLine('Published',out.map(o=>outputLink(o.id)).join(' · '))+'</div>'+
 neighborhood(i,true)+'<h4>State history</h4>'+list(states,h=>'<div class="transition">'+code(tm(h.at,false))+'<span>'+esc(recordedCause(h)||title(h.disposition||h.state))+'</span>'+thin('#'+h.id)+'</div>')+'</div><div class="panefoot">'+route('build/'+i.id,'Open build'+ic('square-arrow-out-up-right',14),'more')+route('release/'+l.id,'Release details','more')+'</div></aside>'
}

function home(catalog=distributionCatalog()){
 let i=H('items',picked),stretch=!!i&&peekView();
 let controls='<div class="hd mainhd"><h2>'+route('repositories','Repositories','cardHeading')+num(R('repositories').length)+'</h2>'+seg([['Stable','stable'],['Checks','checks']],check?'checks':'stable')+'</div>';
 let distributions='<section class="pane repolist distributionPane" data-key="distributions"><div class="hd mainhd"><h2>'+route('distributions','Distributions','cardHeading')+num(catalog.length)+'</h2><span class="catalogScope">Current stable releases</span>'+jump('distributions','View all')+'</div><div class="paneScroll">'+distroProgress(catalog)+'</div></section>';
 let lower='<div class="desklower" data-key="deskLower">'+issuePane()+(i&&!stretch?inspector(i):activePane())+'<div class="pairpanes" data-key="events">'+wavePane()+feedPane()+'</div></div>';
 return '<div class="overview '+(stretch?'withDock':'')+'"><div class="bench"><div class="overviewCatalogs" data-key="catalogs">'+head('Overview')+'<section class="pane repolist" data-key="matrix">'+controls+'<div class="paneScroll">'+repositoryProgress()+'</div></section>'+distributions+'</div>'+lower+'</div>'+(stretch?inspector(i):'')+'</div>'
}
function externalLink(base,parts,tip,cls,label=''){
 const url=typeof base==='string'&&/^https:\/\/([a-z\d.-]+)(?::(\d+))?(?:\/(?!\.{1,2}(?:\/|$))[\w.~-]+)*$/i.exec(base);
 if(url&&URL.canParse(base)&&url[1].length<=253&&/\.[a-z][^.]*$/i.test(url[1])&&(!url[2]||url[2]>0&&url[2]<=65535)&&
    url[1].split('.').every(p=>/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(p))&&
    parts.every(p=>p&&p!=='.'&&p!=='..'&&!/[\/\\\s\x00-\x1f\x7f]/.test(p))){
  const href=base+'/'+parts.map(encodeURIComponent).join('/');
  label='<a class="textlink '+cls+'" target="_blank" rel="noopener noreferrer" '+hint(tip)+' href="'+esc(href)+'">'+ic('square-arrow-out-up-right',14)+label+'</a>'
 }
 return label
}

function runLink(a,compact=false){
 const run=a?.run_id,parts=typeof M.workflow_repository==='string'?M.workflow_repository.split('/'):[];
 const label=compact?'':run?code(run):'not observed';
 return parts.length===2&&/^[1-9]\d{0,19}$/.test(run)&&uint(idValue(run),1)?
  externalLink(M.github_web_base,[...parts,'actions','runs',String(run)],'Open workflow run on GitHub · Run '+run,'runLink',label):label
}

function gaps(){
 const limits=[
 ['Execution','Claim and completion are local observations. Runner identity, live steps, logs, external timeout diagnostics and completion forecasts are unavailable.','slots'],
 ['History','Equal seconds can lack cross-table order. Settlement, older causes and attribution may be unrecorded. Unloaded details can still be requested.','waves'],
 ['Packages','Upload evidence cannot establish retrievability. Membership and selection differ. Retirement marks do not explain all protection rules.','publications'],
 ['Commands','An offer reserves nothing. The server validates exact attempts, cancellation guards, states and wave sequences. Compare committed evidence after a lost reply.','controls'],
 ['Timing','Thresholds and polling intervals do not establish execution times or queue rank. A writer can outlive its slot.','dispatch'],
 ['Session','No expiry forecast is sent. Loss of authorization can end the connection.','connection']
 ];
 return head('Contract gaps','Revision 5 · Evidence limits',tools(route('reads','Read API','btn'),route('connection','Wire inspector','btn primary')),crumbs(homeLink(),controlsLink()))+
 section('limits','Available evidence',list(limits,([name,detail,path])=>row(path,route(path,name,'textlink'),detail)))
}

const badgePath=i=>'/api/v1/badge/'+encodeURIComponent(pkg(D,rel(D,i)).name)+'/'+encodeURIComponent(targ(D,i).name)+'.svg';
const badgeSvg=i=>'<img alt="Build status" src="'+esc(badgePath(i))+'">';

function reads(){
 let is=R('items'),i=H('items',id)||is.find(x=>M.tries.filter(t=>t.item_id===x.id).length>2)||is[0],r=rel(D,i),p=repo(D,r),key=encodeURIComponent(itemKey(D,i));
 const tries=M.tries.filter(t=>t.item_id===i.id),view=path=>{const r=readPath(path);return r.data??(r.pending?'Loading…':'Unavailable')};
 const owner=view('/api/dashboard/items/'+key),brief=view('/api/v1/status.json'),pub=view('/api/v1/items/'+key),repositoryData=view('/api/dashboard/repository/'+encodeURIComponent(p.name));
 return head('Read API','Server responses · raw times in epoch seconds','',crumbs(homeLink(),controlsLink()))+
 section('item','Item identity',pad('<select id="readItem" aria-label="Choose build identity">'+list(is,j=>'<option value="'+j.id+'" '+(i===j?'selected':'')+'>#'+j.id+' · '+esc(itemKey(D,j))+'</option>')+'</select>')+def([['Repository',repoLink(p)],['Release',rlink(r)],['Target',ilink(i,targ(D,i).name)],['State',status(stage(i))]]))+
 section('public','Public reads',fold('svg','GET /api/v1/badge/'+pkg(D,r).name+'/'+targ(D,i).name+'.svg',pad(tools(badgeSvg(i))+small('Greatest admission order for this package and target, with the recorded condition taking precedence.')),true)+raw(pub,'GET /api/v1/items/'+key,'hist')+raw(brief,'GET /api/v1/status.json · excerpt','statusjson'))+
 section('authenticated','Authenticated reads',raw(owner,'GET /api/dashboard/items/'+key,'keyread')+raw(repositoryData,'GET /api/dashboard/repository/'+encodeURIComponent(p.name),'rread')+pad(tools(ilink(i,'Build history'),...tries.map(a=>alink(a.id)))))+
 notice('Response excerpts illustrate the projections. State acknowledgement and historical attempt acknowledgement are separate. '+route('connection','Inspect row transport','textlink'))
}

function inspect(n){
 if(!deskView()||n&&!H('items',n)){return go('build/'+n);}
 if(n){lastActive=document.activeElement;cursorItem=n;hydrate('builds',n)}
 picked=n;render(false,true);
 if(n){$('.inspector [data-act="dismiss"]')?.focus({preventScroll:true});}
 else if(lastActive?.isConnected){lastActive.focus({preventScroll:true});}
 hideTip()
}

function arrange(tmp){
 let make=(name,key)=>{let n=document.createElement('div');n.className=name;if(key){n.dataset.key=key;}return n};
 let area=make('workspace ws-'+page,'ws-'+page),bar=make('mast','mast'),grid=make('docGrid','content'),main=make('docCol primaryCol','primary'),aux=make('docCol secondaryCol','secondary');
 const secondary='declaration outstanding identity requests impact entries ownership frozen actions publications feed restores commit writers transitions operation availability retained membership remove daemon passes providers wire reads documented authenticated recorded selections outputs pending problems items past authority'.split(' ');
 for(const node of [...tmp.children]){
  const key=node.dataset.key;
  if(node.matches('.pagehead,.crumb,.flow,.matrix,.slotscard')||['moments','workload'].includes(key)){bar.append(node)}
  else if(secondary.includes(key)||page==='wave'&&node.matches('details')||page==='attention'&&node.matches('.notice')||
    key==='attention'&&page!=='release'||key==='dispatch'&&page==='controls'){aux.append(node)}
  else {main.append(node)}
 }
 if(page==='attention'){
  let groups=roots(),open=groups.filter(g=>g.open);
  aux.insertAdjacentHTML('afterbegin',section('counts','Attention records',def([['Open causes',open.length],['Open records',Object.values(issues).filter(x=>x.attention).length],['Acknowledged',Object.values(issues).filter(x=>x.acknowledged).length],['Superseded',Object.values(issues).filter(x=>x.superseded_by).length]])));
  if(selected.size){aux.insertAdjacentHTML('beforeend',section('selected','Selected states '+num(selected.size),list([...selected.values()],v=>row('sel'+v.state_change,code(v.item),'#'+v.state_change))));}
 }
 if(page==='release'){
  main.className='docGrid docCol releaseCards';
  area.append(bar,main)
 }else{
  if(main.children.length){grid.append(main);}
  if(aux.children.length){grid.append(aux);}
  if(grid.children.length===1){grid.classList.add('single');}
  area.append(bar,grid)
 }
 tmp.replaceChildren(area)
}

let navTrail=[],navPos=-1,navSerial=0;
const navSession=Math.random().toString(36).slice(2);

function historyButtons(){
 return '<div class="historyNav" role="group" aria-label="Navigation history">'+[-1,1].map(delta=>{
  const entry=navTrail[navPos+delta],name=delta<0?'Back':'Forward',label=entry?name+' to '+(entry.label||entry.hash||'Overview'):'No '+(delta<0?'previous':'next')+' dashboard page';
  return '<button class="historyArrow iconbtn" type="button" data-key="history-'+name+'" data-act="history:'+delta+'" aria-label="'+esc(label)+'" title="'+esc(label)+'" '+(entry?'':'disabled')+'>'+ic(delta<0?'arrow-left':'arrow-right',19)+'</button>'
 }).join('')+'</div>'
}

// Key paths survive row insertion and repeated names. Unkeyed siblings use a local ordinal.
function viewPath(el,root){
 if(!el||!root.contains(el)){return null;}
 const path=[];
 for(let node=el;node!==root;node=node.parentElement){
  const key=nodeKey(node),tag=node.tagName,peers=[...node.parentElement.children].filter(e=>e.tagName===tag&&nodeKey(e)===key);
  path.unshift([tag,key,peers.indexOf(node)])
 }
 return path
}

function viewNode(path,root){
 if(!path){return null;}
 let node=root;
 for(const [tag,key,n] of path){node=[...node.children].filter(e=>e.tagName===tag&&nodeKey(e)===key)[n];if(!node){return null}}
 return node
}

function captureView(){
 const root=$('main'),focus=document.activeElement;
 return {check,problemMode,picked,cursorItem,highlight,selected:[...selected],mode:{...mode},collapsed:[...collapsed],
  playback:playback?{...playback,playing:false}:null,windowScroll:[scrollX,scrollY],
  scrolls:[...root.querySelectorAll('*')].filter(e=>e.scrollTop||e.scrollLeft).map(e=>[viewPath(e,root),e.scrollLeft,e.scrollTop]),
  details:[...root.querySelectorAll('details')].map(e=>[viewPath(e,root),e.open]),
  focus:root.contains(focus)?viewPath(focus,root):null,opener:viewPath(lastActive,root)}
}

function restoreView(view){
 const root=$('main');
 for(const [path,open] of view.details){let d=viewNode(path,root);if(d?.tagName==='DETAILS'){d.open=open}}
 for(const [path,x,y] of view.scrolls){let e=viewNode(path,root);if(e){e.scrollLeft=x;e.scrollTop=y}}
 window.scrollTo(...view.windowScroll);
 lastActive=viewNode(view.opener,root);
 const focus=viewNode(view.focus,root);if(focus?.getClientRects().length&&!focus.disabled){focus.focus({preventScroll:true})}
}

function enterHistory(){
 if(!client.m.run){return}
 if(client.m!==M){bind()}
 const hash=location.hash,token=history.state?.coreCiNavigation;
 const known=token?.session===navSession?navTrail.findIndex(e=>e.key===token.key&&e.hash===hash):-1;
 if(navPos>=0&&known===navPos){return;} // popstate and hashchange can describe the same transition.
 if(navPos>=0){navTrail[navPos].view=captureView();}
 if(known>=0){navPos=known}
 else{
  // A fresh link from an earlier position discards the browser's forward branch.
  navTrail.splice(navPos+1);
  const entry={key:++navSerial,hash,label:'',view:null};
  navTrail.push(entry);navPos=navTrail.length-1;
  history.replaceState({...history.state,coreCiNavigation:{session:navSession,key:entry.key}},'');
 }
 const entry=navTrail[navPos];
 entry.loading=true;
 navigate(entry.view);
 const label={home:'Overview',repo:'Repository',slots:'Executions',point:'Rollback point',points:'Rollback points',reads:'Read API',gaps:'Contract gaps'}[page]||title(page);
 entry.label=label+(id?' #'+id:'')+(sub?' · '+title(sub):'');
 document.title='core-ci · '+entry.label;
}
const pages={home,reads,repositories:repositoryIndex,distributions:distributionIndex,distribution:distributionPage,repo:repository,release:releasePage,build:buildPage,try:tryPage,attention,slots:slotsPage,waves:wavesPage,wave:wavePage,publications,publication,outputs,output,points,point:pointPage,restore:restorePage,controls:settings,dispatch:settings,rebuilds,connection,gaps};
let clickX=-1,clickY=-1,tipTimer,tipFocused=false,toastTimer,dialog=$('dialog');
const go=p=>{if(location.hash==='#'+p){dialog.close();modal=null;hideTip();return}else {location.hash=p}};

function navigate(saved=null){
 invalidateReads();dialog.close();modal=null;hideTip();playback=null;activeMenu='';$('#popup').innerHTML='';selected.clear();problemMode='open';
 let args=location.hash.slice(1).split('/');page=Object.hasOwn(pages,args[0])?args[0]:'home';id=/^\d+$/.test(args[1])?idValue(args[1]):0;sub=args[2];
 if(page==='outputs'&&!sub||page==='publications'&&!id){
  const first=page==='outputs'?outputList()[0]?.id:last(M.publication_ids);
  if(first){
   if(page==='outputs'){sub=String(first)}else{id=first}
   const hash='#'+page+'/'+id+(page==='outputs'?'/'+sub:'');
   navTrail[navPos].hash=hash;history.replaceState(history.state,'',hash)
  }
 }
 if(page==='distribution'){
  try{id=decodeURIComponent(args[1]||'');sub=sub===undefined?undefined:decodeURIComponent(sub)}catch{page='distributions';id=0;sub=undefined}
 }
 if(page==='attention'&&!id&&['open','acked','sup','all'].includes(sub)){problemMode=sub;}
 if(page!=='home'){picked=0;highlight=''}
 if(saved){
  check=saved.check;mode={...saved.mode};collapsed=new Set(saved.collapsed);problemMode=saved.problemMode;
  highlight=saved.highlight;cursorItem=saved.cursorItem;
  picked=page==='home'&&deskView()?saved.picked:0;
 }
 if(saved){selected=new Map(saved.selected);}
 if(picked&&!H('items',picked)){picked=0;}

 if(saved?.playback){playback={...saved.playback,playing:false}}
 if(!saved){window.scrollTo(0,0);lastActive=null}
 render(true)
}

function hideTip(){clearTimeout(tipTimer);$('#tip').hidden=true;tipFocused=false}

function paintTip(el){
 let r=el.getBoundingClientRect(),t=$('#tip');const i=el.dataset.spot&&H('items',el.dataset.spot);
 t.classList.toggle('matrixTip',!!i);t.textContent=[el.dataset.tip,i&&forecast(i)].filter(Boolean).join('\n');t.hidden=false;
 if(i){el.ariaLabel=t.textContent}
 t.style.left=Math.max(9,Math.min(innerWidth-t.offsetWidth-12,r.left+r.width/2-t.offsetWidth/2))+'px';t.style.top=(r.bottom+t.offsetHeight+12>innerHeight?Math.max(4,r.top-t.offsetHeight-7):r.bottom+7)+'px'
}

function tooltip(e,focused=false){
 let el=e.target.closest('[data-tip]');hideTip();if(!el||dialog.open){return;}
 tipTimer=setTimeout(()=>{if(!el.isConnected){return;}tipFocused=focused;paintTip(el)},focused?80:260)
}

function toast(text,err=false){
 clearTimeout(toastTimer);let t=$('#toast');t.hidden=false;t.textContent=text;t.className=err?'err':'';toastTimer=setTimeout(()=>t.hidden=true,5500)
}
const nodeKey=n=>n.nodeType===1?n.getAttribute('data-key')||n.classList.contains('inverse')&&'dispatch'||n.getAttribute('href')||n.getAttribute('data-act')||n.id||'':'';

function sync(old,src){
 if(old.nodeType===3){if(old.data!==src.data){old.data=src.data;}return}
 if(old.isEqualNode(src)){return;}
 if(old.classList?.contains('mix')){updateBar(old,src)}
 let keep=k=>old.tagName==='DETAILS'&&k==='open';
 for(let a of [...old.attributes]){if(!keep(a.name)&&!src.hasAttribute(a.name)){old.removeAttribute(a.name);}}
 for(let a of src.attributes){if(!keep(a.name)&&a.value!==old.getAttribute(a.name)){old.setAttribute(a.name,a.value);}}
 if(src.tagName==='INPUT'){if(src.type==='range'){old.value=src.value;}else if(src.type==='checkbox'){old.checked=src.checked}}
 const keys=Map.groupBy(old.childNodes,nodeKey);
 let o=old.firstChild;
 for(let n of [...src.childNodes]){
  let key=nodeKey(n),found=key&&keys.get(key)?.shift();
  if(found&&found!==o){
   if(found.contains(document.activeElement)){while(o&&o!==found){let prev=o;o=o.nextSibling;prev.remove()}}
   else {old.insertBefore(found,o);}o=found
  }
  if(!o||o.nodeName!==n.nodeName||nodeKey(o)!==key){old.insertBefore(n.cloneNode(true),o);continue}
  sync(o,n);o=o.nextSibling
 }
 while(o){let nn=o.nextSibling;o.remove();o=nn}
}

function template(el,html){let c=el.cloneNode(false);c.innerHTML=html;return c}

function stable(el,proposed,banner){
 let focus=document.activeElement,under=clickX>=0?document.elementFromPoint(clickX,clickY):null;
 if(window.getSelection()?.toString()&&!el.isEqualNode(proposed)){return false;}
 let scrollers=[...el.querySelectorAll('.paneScroll,.docCol,pre,.tracks,.catalogStack')].filter(s=>s.scrollTop||s.scrollLeft);
 if(!scrollers.length&&!el.contains(under)&&!el.contains(focus)&&scrollY<2){return true;}
 let tests=[],probe=p=>p&&el.contains(p)?p.closest('a,button,input,summary,[data-key]'):null;
 if(el.contains(focus)){tests.push(focus);}
 if(probe(under)){tests.push(probe(under));}
 if(scrollY>0){tests.push([...el.querySelectorAll('[data-key]')].find(x=>{let b=x.getBoundingClientRect();return b.top>=65&&b.top<innerHeight}));}
 let box=el.getBoundingClientRect();
 proposed.style.cssText='position:fixed;top:'+box.top+'px;left:'+box.left+'px;margin:0;width:'+box.width+'px;visibility:hidden;pointer-events:none;z-index:-10';
 if(deskView()){proposed.style.height=box.height+'px';}
 document.body.append(proposed);
 const corresponding=src=>viewNode(viewPath(src,el),proposed);
 for(const d of el.querySelectorAll('details')){let copy=corresponding(d);if(copy){copy.open=d.open}}
 let unmoved=scrollers.every(s=>{
  let copy=corresponding(s);if(!copy){return false;}copy.scrollTop=s.scrollTop;copy.scrollLeft=s.scrollLeft;
  let b=s.getBoundingClientRect();tests.push([...s.querySelectorAll('[data-key]')].find(x=>{let r=x.getBoundingClientRect();return r.top>=b.top&&r.top<b.bottom&&r.height>0}));
  return copy.scrollTop===s.scrollTop&&copy.scrollLeft===s.scrollLeft
 });
 let stable=$('#banner').isEqualNode(banner)&&unmoved&&tests.filter(Boolean).every(x=>{let y=corresponding(x);if(!y){return false;}
 let a=x.getBoundingClientRect(),b=y.getBoundingClientRect();return Math.abs(a.top-b.top)<.6&&Math.abs(a.left-b.left)<.6});
 if(scrollY>0&&box.bottom>=innerHeight-100&&proposed.getBoundingClientRect().bottom<box.bottom-1&&document.documentElement.scrollHeight-scrollY-innerHeight<box.height-proposed.getBoundingClientRect().height){stable=false;}
 proposed.remove();proposed.removeAttribute('style');return stable
}
const waveObserver=new IntersectionObserver(entries=>{
    for(const entry of entries){
        const node=entry.target,w=M.waves[node.dataset.settledWave];
        if(entry.isIntersecting&&node.isConnected&&w&&!w.running&&!reasonOffline()){
            readHistory('waves',w.id);
            waveObserver.unobserve(node);
        }
    }
});

function observeWaveBars(main){
    waveObserver.disconnect();
    for(const node of main.querySelectorAll('[data-settled-wave]')){
        const wave=M.waves[node.dataset.settledWave];
        if(wave&&!historical.has(waveReadKey(wave))){waveObserver.observe(node)}
    }
}

function currentPage(){
    const table={repo:'repositories',rebuilds:'repositories',release:'releases',build:'items',try:'attempts',publication:'publications',
        output:'outputs',point:'rollback_points',restore:'restores',wave:'wave_events'}[page];
    const missing=table&&!H(table,id)&&!(page==='wave'&&M.waves[id]||page==='rebuilds'&&!id);
    const target=page==='restore'?Ws.find(w=>w.restore_id===id):null;
    const waiting=target?historical.get(waveReadKey(target))?.pending:['publication','try','build'].includes(page)&&readHistory(page==='try'?'tries':page+'s',id).pending;
    let status='',loading=waiting;
    if(page==='wave'&&M.waves[id]&&!playback){
        const wave=M.waves[id];
        const piece=wave.running?null:readHistory('waves',id);
        const dispatch=sub==='play'?readHistory('dispatch-changes'):null;
        if(piece?.pending||dispatch?.pending){
            loading=true;
            status='Loading history…';
        }else if(piece&&!piece.data||dispatch&&!dispatch.data){
            status='History unavailable';
        }else if(sub==='play'){
            beginPlayback();
        }
    }else if(missing||page==='reads'&&!R('items').length){
        status=waiting?'Loading…':'Identity unavailable';
    }

    navTrail[navPos].loading&&=loading;
    return status?head(title(page)+(id?' #'+id:''),status,'',crumbs(homeLink())):pages[page]();
}

function render(force=false,manual=false){
 if(!client.m.run){return}
 const visit=navTrail[navPos],arriving=force||visit.loading,previous=M;
 ensurePage();bind();let main=$('main'),scroll=scrollY,html=currentPage(),head=$('header'),footer=$('footer'),banner=$('#banner');
 sync(head,template(head,shell()));
 if(matchMedia('(min-width:1051px)').matches){$('details.global').open=true}
 let warning=reasonOffline()?notice(esc(reasonOffline())+' · last received '+tm(lastEvent)+' '+zone+' '+route('connection','Connection controls','textlink'),'warn'):'';
 if(dialog.open&&$('#query')&&M!==previous){sync($('#results'),template($('#results'),results($('#query').value)))}
 if(dialog.open&&modal?.check&&!pendingCommand){$('.formerror').textContent=modal.check()||''}
 if(pendingCommand){warning+=notice('Submitting '+esc(pendingCommand.name)+'…')}
 if(commands.some(c=>c.unknown)){warning+=notice('Outcome unknown · '+route('controls','Review committed evidence and command details','textlink'),'warn')}
 const reads=[...client.readCache.values()];
 if(reads.some(r=>!r.pending&&r.status!==200)){warning+=notice('Some details are unavailable. '+route('connection','Connection','textlink'),'warn')}
 if(M.load_error){warning+=notice(esc(discoveryLabel())+' · '+route('controls','Controls','textlink'),'warn');}
 main.setAttribute('aria-busy',String(reads.some(r=>r.pending)));
 let tmp=template(main,html),nextBanner=template(banner,warning);
 if(page!=='home'&&deskView()){arrange(tmp);}
 pendingView=!force&&(!arriving||visit.loading)&&!manual&&!stable(main,tmp,nextBanner);
 $('#defer').hidden=!pendingView;
 const nav=$('#primaryNavigation');
 sync(nav,template(nav,'<nav aria-label="Main navigation">'+navPanel()+'</nav>'+progressLegend()));
 updateNavigation();sync(footer,template(footer,foot()));
 if(activeMenu==='live'){popup('live',true)}
 if(pendingView){
  for(const bar of main.querySelectorAll('.mix,.browse,[data-spot],.chain,.relationList .prospects,.releaseGrid .published')){
   const detail=bar.matches('.chain,.prospects'),next=viewNode(viewPath(bar,main),tmp)||(detail?bar.cloneNode(false):null);
   if(detail){next.setAttribute('style','height:'+bar.getBoundingClientRect().height+'px')}
   if(next?.nodeName===bar.nodeName){sync(bar,next)}
   else if(bar.matches('[data-spot]')){bar.querySelector('svg+svg')?.remove();bar.ariaLabel=bar.dataset.tip='Build #'+bar.dataset.spot+' · View held'}
   else if(!bar.matches('.mix')){bar.replaceChildren()}
  }
 }else{
  sync(banner,nextBanner);
  if(force){main.replaceChildren(...tmp.childNodes);}else {sync(main,tmp);}
  if(arriving&&!visit.loading&&visit.view){restoreView(visit.view)}
  observeWaveBars(main);
  if(!arriving&&scrollY!==scroll){window.scrollTo(0,scroll);}
 }
 if(!force&&$('#tip')&&!$('#tip').hidden){let current=(tipFocused?document.activeElement:document.elementFromPoint(clickX,clickY))?.closest('[data-tip]');if(current){if(current.matches('[data-spot]')){paintTip(current);}else {$('#tip').textContent=current.dataset.tip}}else {hideTip()}}
}

function popup(name,update=false){
 if(name==='menu'&&sidebarExpanded()){return;}
 const before=activeMenu;
 if(!update){activeMenu=activeMenu===name?'':name}
 const content=activeMenu==='live'?'<div class="popover live"><div class="pad">'+strong(title(sessionLabel()))+small((transport!=='live'?'Cached state only':M.discovery_ready?'Committed state available':'Recovering')+' · '+dur(now-lastEvent)+' since event')+small(tm(now)+' · '+zone)+'</div>'+list([['connection','Connection'],['gaps','Contract gaps']],([k,n])=>route(k,n+ic('chevron-right',14)))+'</div>':'';
 const box=$('#popup');sync(box,template(box,content));updateNavigation();
 if(activeMenu==='menu'){($('#primaryNavigation a.active')||$('#primaryNavigation a'))?.focus({preventScroll:true});}
 else if(before==='menu'&&$('#primaryNavigation').contains(document.activeElement)){$('.navToggle')?.focus({preventScroll:true})}
}

function openDialog(label,body,button='',sensitive=false){
 hideTip();dialog.innerHTML='<div class="drawerhead"><h2 id="modalname">'+label+'</h2>'+btn(ic('x',19),'close','drill','Close')+'</div><div class="modalbody">'+body+'<p class="formerror" role="alert"></p></div>'+(button?'<div class="modalfoot">'+btn('Back','close')+btn(button,'confirm','btn '+(sensitive?'danger':'primary'))+'</div>':'');
 dialog.setAttribute('aria-labelledby','modalname');if(!dialog.open){dialog.showModal()}
}

function confirmAction(label,name,payload,details,sensitive=false,check=null){
 modal={name,payload,check};
 openDialog(label,'<p>'+details+'</p>'+fold('intent','POST /api/'+name,'<pre>'+esc(json(payload,null,2))+'</pre>'),label,sensitive)
}
const unresolvedKey='core-ci.pending';

function saveUnresolved(){
    const unresolved=commands.filter(entry=>entry.unknown);
    try{
        if(unresolved.length){sessionStorage.setItem(unresolvedKey,json({operator:M.email,unresolved}))}
        else{sessionStorage.removeItem(unresolvedKey)}
    }catch{
        toast('Browser storage unavailable. Keep this tab open to retain pending requests.',true);
    }
}

function reconcileCommands(){
    if(navPos<0){
        let saved;
        try{saved=parseWire(sessionStorage.getItem(unresolvedKey)||'null')}
        catch{toast('Pending requests unavailable in browser storage.',true)}
        if(saved?.operator===M.email){commands.push(...saved.unresolved)}
        else if(saved){sessionStorage.removeItem(unresolvedKey)}
    }

    for(const entry of commands.filter(c=>c.unknown)){
        const request=entry.request;
        const pairs=request.items||[request];
        if(entry.name==='acknowledge'){
            const records=pairs.map(p=>H('state_acknowledgements',p.state_change));
            entry.evidence=records.filter(Boolean);
            entry.satisfied=records.every(Boolean);
        }else if(entry.name==='wave-dispatch'){
            entry.evidence=Fx('wave_changes','event_id',request.wave).filter(x=>x.sequence>request.expected_sequence);
        }else if(entry.name==='dispatch-paused'){
            entry.evidence=R('dispatch_changes').filter(x=>x.id>entry.after&&x.paused===request.paused);
        }else if(entry.name==='downstream-rebuilds'||entry.name==='automatic-rebuild'){
            const repository=name=>R('repositories').find(r=>r.name===name)?.id;
            entry.evidence=R('rebuild_setting_changes').filter(x=>x.id>entry.after&&x.provider_id===repository(request.provider)
                &&(x.consumer_id??undefined)===repository(request.repo)&&x.enabled===request.enabled);
        }else{
            entry.evidence=Ws.filter(w=>w.id>entry.after&&(
                entry.attempt&&w.repeated_attempt_id===entry.attempt&&w.requested_action===entry.name||
                request.target&&w.restored_to_point===request.target||
                request.tag&&w.release_id&&vName(H('releases',w.release_id))===request.tag&&repo(D,H('releases',w.release_id)).name===request.repo)).map(w=>({id:w.id,actor:w.started_by}));
        }
    }
}

async function send(){
    const form=modal;
    if(form?.name&&!pendingCommand){
        if(client.m!==M){bind()}
        const {name}=form;
        const payload=!form.payload?{repo:$('#repository').value,tag:$('#tag').value.trim()}:form.payload;
        let error=commandBlock()||form.check?.();
        if(location.protocol!=='https:'){error='Commands require the authenticated HTTPS origin.'}
        if(name==='admit-tag'&&!stableTag(payload.tag)){
            error='Enter a stable vMAJOR.MINOR.PATCH tag. Reconcile discovers checks.';
        }

        if(error){
            $('.formerror').textContent=error;
        }else if(!form.payload){
            confirmAction('Admit tag',name,payload,'Admit '+esc(payload.repo+' '+payload.tag)+' and evaluate its targets.');
        }else{
            const button=dialog.querySelector('[data-act="confirm"]');
            button.disabled=true;
            button.textContent='Submitting…';
            const scope=name==='dispatch-paused'?R('dispatch_changes'):payload.provider?R('rebuild_setting_changes'):Ws;
            const attempt=Ats.find(a=>payload.request&&doc(D,a)?.operation===payload.request&&same(a.number,payload.attempt));
            const publication=payload.publication&&R('publications').find(p=>doc(D,p)?.operation===payload.publication);
            const receipt={at:now,name,request:clone(payload),cursor:M.run+':'+M.version,unknown:true,
                after:last([...scope].sort(by('id')))?.id??0,attempt:attempt?.id??(publication?last(M.tries.filter(t=>t.publication_id===publication.id).sort(by('id')))?.id:undefined)};
            commands.unshift(receipt);
            pendingCommand=receipt;
            saveUnresolved();
            refresh();

            const reply=await exchange('POST','/api/'+name,payload).catch(()=>({status:0}));
            receipt.status=reply.status;
            const data=reply.data,scan=['reconcile','admit-tag'].includes(name);
            const decision=typeof data?.error==='boolean'&&typeof data.message==='string';
            const unavailable=reply.status===503&&scan&&decision&&data.error;
            receipt.unknown=![401,403,405].includes(reply.status)&&!(decision&&(reply.status===200||reply.status>=400&&reply.status<500||unavailable));
            if(decision){receipt.response=data}
            pendingCommand=null;
            saveUnresolved();
            invalidateReads();

            if(modal===form){
                dialog.close();
                modal=null;
                if(reply.status===200&&decision&&!data.error&&name==='acknowledge'){selected.clear()}
            }
            if([401,403].includes(reply.status)){
                requireLogin();
            }else{
                const summary=data?.skipped?data.acknowledged+' acknowledged · '+data.skipped.length+' skipped':data?.plan_disposition;
                const message=[data?.message,data?.code&&refusal(data.code)].filter(Boolean).join(' · ');
                const result=receipt.unknown?'Outcome unknown. Review committed evidence.':summary||message||'Command accepted.';
                toast(title(name)+' · '+(reply.status||'No reply')+' · '+result,receipt.unknown||data?.error);
                if(receipt.unknown){connect(true)}
                else{refresh()}
            }
        }
    }
}

function admit(rid){
 let rs=R('repositories'),r=latestRel(D,rid||rs[0]?.id),p=r?repo(D,r):H('repositories',rid)||rs[0];if(!p){return toast('No registered repository.',true);}
 modal={name:'admit-tag'};
 openDialog('Admit tag','<label>Repository<select id="repository">'+list(rs,v=>'<option '+(p===v?'selected':'')+'>'+esc(v.name)+'</option>')+'</select></label><label>Tag<input type="text" id="tag" spellcheck="false" value=""></label><p class="muted" id="range">Declared range '+esc(p.declaration?.releases||'Unknown')+'</p><p>Only a stable tag such as '+code('vMAJOR.MINOR.PATCH')+' can be admitted here. Reconcile discovers changed check tags.</p>','Review tag')
}

function results(q){
 let ls=[],add=(path,label,meta='',icon='box',attempt)=>ls.push([path,label,String(meta),icon,attempt]);
 add('repositories','Repositories','Repository catalog','git-branch');
 R('repositories').forEach(r=>add('repo/'+r.id,short(r),'Repository · '+r.name));
 add('distributions','Distributions','Target catalog','layers');
 for(const d of distributionCatalog()){
  add(distributionPath(d.name),d.label,'Distribution · '+d.targets.length+' targets','layers');
  for(const {version,targets} of d.versions){add(distributionPath(d.name,version),d.label+' '+version,'Distribution version · '+targets.length+' targets','layers')}
 }
 Ws.slice().reverse().forEach(w=>add('wave/'+w.id,'Wave #'+w.id+' · '+waveTitle(w),w.running?'Live':'Settled','layers'));
 R('releases').slice().reverse().forEach(r=>add('release/'+r.id,lName(r),'Release #'+r.id+' · '+r.source_commit,'tag'));
 publicationIndex().forEach(p=>add('publication/'+p.id,'Publication #'+p.id,(doc(D,p)?.operation||'Open history')+' · '+(p.status||'not loaded'),'package'));
 restoreIndex().forEach(r=>add('restore/'+r.id,'Restore #'+r.id,doc(D,r)?.operation||r.status,'history'));
 R('rollback_points').forEach(p=>add('point/'+p.id,p.name,'Point #'+p.id+' · '+p.target_commit,'history'));
 R('items').forEach(i=>add('build/'+i.id,'Build #'+i.id+' · '+groupName(i),itemKey(D,i),'cpu'));
 M.tries.slice().reverse().forEach(t=>{const a=H('attempts',t.id);add('try/'+t.id,'Try #'+t.id+' · '+tryName(t),(doc(D,t)?.operation||'Open history')+' · '+(a?.run_id||'Run unknown'),'activity',a)});
 R('outputs').forEach(o=>add('output/'+o.id,'Output #'+o.id+' · '+groupName(outItem(D,o)),targ(D,outItem(D,o)).name,'package'));
 let tokens=q.trim().toLowerCase().split(/\s+/);
 let found=ls.filter(([p,l,m])=>tokens.every(x=>(l+' '+m).toLowerCase().includes(x)));
 return list(found.slice(0,60),([p,l,m,i,a])=>'<div class="setting">'+route(p,ic(i,17)+subline(strong(esc(l)),esc(m)),'setting')+runLink(a,true)+'</div>')+(found.length>60?pad(small('Showing 60 of '+found.length+' matches. Refine the query to narrow the results.')):!found.length?pad('No matching identities.'):'')
}

function search(init=''){
 openDialog('Find an identity','<input autocomplete="off" id="query" type="search" aria-label="Search" placeholder="Repository, release, wave, try, publication, run…" value="'+init+'"><div id="results">'+results(init)+'</div>');$('#query').focus()
}

const writerAttempt=n=>last(client.m.tries.filter(t=>same(t.publication_id,n)))?.id;

async function repeat(k,n,attempt,selected){
 const writer=k==='pubretry',verb=writer?'retry':k;
 const kind=writer?'publications':page==='try'?'tries':'builds',key=kind==='tries'?attempt:n;
 const intent=modal={};
 const current=()=>writer?writerAttempt(n)===attempt:H('items',n)?.attempt_id===attempt&&M.actions[n]?.includes(verb);
 const scope=readHistory(kind,key);
 await scope.ready;
 if(intent===modal){
  if(client.m!==M){bind()}
  const detail=hydrate(kind,key),a=H('attempts',attempt),guard=detail?.expected_canceled_event_id;
  const target=writer?{publication:doc(D,H('publications',n))?.operation}:{item:H('items',n)&&itemKey(D,H('items',n)),request:doc(D,a)?.operation,attempt:a?.number};
  const check=()=>{
   const d=hydrate(kind,key),row=H('attempts',attempt);
   const stillExact=writer?doc(D,H('publications',n))?.operation===target.publication:
    doc(D,row)?.operation===target.request&&same(row?.number,target.attempt)&&H('items',n)&&itemKey(D,H('items',n))===target.item;
   return !stillExact||!current()?'Selected attempt or offer changed. Choose again.':!d?.actions?.includes(verb)?refusal(d?.refusals?.[verb]?.code):
    !same(guard,d.expected_canceled_event_id)?refusal('canceled_intent_changed'):''
  };
  const changed=Object.entries(target).some(([field,v])=>v==null||selected[field]!=null&&!same(selected[field],v));
  const error=commandBlock()||check()||(changed?'The operation changed. Choose again.':selected.guard!=null&&!same(selected.guard,guard??0)?refusal('canceled_intent_changed'):'');
  if(error){modal=null;toast(error,true)}
  else{
   const effect=writer?'Retry publication #'+n+' or replan obsolete work.':verb==='retry'?'Retry frozen inputs for '+esc(target.item):'Request a new revision for '+esc(target.item);
   confirmAction(writer?'Retry publication':title(k),verb,{...target,...(guard?{expected_canceled_event_id:guard}:{})},
    effect+' · Try #'+attempt+(guard?' · Repeat canceled Wave #'+guard:''),false,check)
  }
 }
}

function preview(n,name,previous){
 const p=H('rollback_points',n),diff=p?.name===name&&comparison(p);
 let error=diff?.why||(!diff?.complete?'Complete retained membership unavailable.':'');
 if(!error){
  const effect='Reinstate '+diff.add.length+' outputs ('+diff.add.join(', ')+'). Remove '+diff.remove.length+' ('+diff.remove.map(o=>o.id).join(', ')+').';
  if(previous!==effect){
   if(previous){error='Membership changed. Review and confirm again.'}
   confirmAction('Restore feed','restore',{target:name},'Pause dispatch and restore '+esc(name)+'. Resume manually. '+effect,true,()=>preview(n,name,effect))
  }
 }
 return error
}

function handle(act){
 let [k,x,y,z]=act.split(':'),n=idValue(x),m=idValue(y);
 if(k==='jump'&&/^[1-9]\d*$/.test($('#jumpId').value)){go(x+$('#jumpId').value);return}
 if(k==='history'){const delta=Number(x);if(navTrail[navPos+delta]&&[1,-1].includes(delta)){history.go(delta);}return}
 if(k==='collapse-sidebar'){return setSidebarPinned(false);}
 if(k==='expand-sidebar'&&sidebarFits()){return setSidebarPinned(true);}
 if(['menu','live'].includes(k)){popup(k);return}
 if(k==='close'){dialog.close();modal=null;return}
 if(k==='confirm'){return send();}
 if(k==='search'||k==='findwaves'){return search(k==='search'?'':'Wave #');}
 if(k==='rows'){const table=$('#table').value;openDialog('View rows',raw(piece(D,t=>t===table),table));return}
 if(k==='keys'){return openDialog('Keyboard shortcuts',def([['/','Find an identity'],['?','Keyboard shortcuts'],['Up / Down','Move between repository rows'],['Home / End','First or last repository'],['Enter','Open the focused link'],['Escape','Close dialog, menu or inspector']])+notice('Select a progress bar to open the repository. Select the published count to open the release.'));}
 if(k==='stable'||k==='checks'){check=k==='checks';picked=0;cursorItem=0;highlight=''}
 if(k==='expand'){if(collapsed.has(n)){collapsed.delete(n);}else {collapsed.add(n)}}
 if(k==='grid'){
  const key=page+':'+id;
  if(page==='release'){mode[key]=!(mode[key]??true);}
  highlight='';render(false,true);
  const control=$('[data-act="grid:'+n+'"]');
  control?.focus({preventScroll:true});
  return
 }
 if(k==='show'){highlight=highlight===x?'':x;}
 if(k==='inspect'){return inspect(n);}
 if(k==='dismiss'){return inspect(0);}
 if(['open','acked','sup','all'].includes(k)){go('attention/0/'+k);return}
 if(k==='clear'){selected.clear();}
 if(k==='selectall'){for(let b of document.querySelectorAll('[data-select]')){let i=H('items',b.dataset.select);selected.set(i.id,{item:itemKey(D,i),state_change:idValue(b.dataset.state)})}}
 if(k==='admit'){return admit(n);}
 if(k==='dispatch'){return confirmAction(x==='false'?'Resume dispatch':'Pause dispatch','dispatch-paused',{paused:x==='true'},x==='false'?'Ready builds and publication batches may dispatch again. Wave holds remain in force.':'New builds and publications will be held. Observation and committed operations continue.');}
 if(k==='reconcile'){return confirmAction('Reconcile','reconcile',{},'Scan all repositories, including changed check tags. Existing pins stay unchanged.');}
 if(k==='bulk'||k==='ack'){
  const payload=k==='bulk'?{items:parseWire(decodeURIComponent(x))}:{item:decodeURIComponent(z),state_change:m};
  const records=list(payload.items||[payload],v=>row('ack'+v.state_change,esc(v.item),'State #'+v.state_change));
  const check=()=>k==='ack'&&(!H('items',n)||!same(latest(D,H('items',n))?.id,m)||itemKey(D,H('items',n))!==payload.item)?refusal('state_changed'):'';
  return confirmAction('Acknowledge','acknowledge',payload,'Failures and dependent blocks remain. Changed bulk selections are skipped.'+records,false,check)
 }
 if(['retry','rebuild','pubretry'].includes(k)){return repeat(k,n,m,parseWire(decodeURIComponent(z)))}
 if(k==='restore'){const error=preview(n,decodeURIComponent(y));if(error){toast(error,true)}return}
 if(k==='pair'||k==='provider'){
 let p=H('repositories',k==='pair'?m:n),c=k==='pair'?H('repositories',n):null,on=(c?z:y)==='true';
 return confirmAction((on?'Enable':'Disable')+' automatic rebuilds',c?'automatic-rebuild':'downstream-rebuilds',{...(c?{repo:c.name}:{}),provider:p.name,enabled:on},esc((c?c.name+' from ':'')+p.name)+' · '+(on?'Re-evaluate changed inputs once for each eligible target. Settled waves stay closed.':'Inhibit automatic triggers only. Version constraints, explicit actions and admitted work are unchanged.'))
 }
 if(k==='wave'){
  const wave=idValue(z),w=M.waves[wave],restore=w?.kind==='restore'&&w.restore_status==='waiting';
  const check=()=>{
   const current=M.waves[wave],policy=wctrl(wave);
   return current&&policy===x?'':!current?.running||policy==='canceled'?refusal('wave_closed'):
    same(current.sequence??0,m)?'':refusal('stale_sequence')
  };
  const effect=x==='active'?'Reevaluate eligible work under existing gates.':x==='paused'?'Hold solely owned future work.':
   'Withdraw future authority permanently.'+(restore?' Withdraw the waiting restore. Dispatch stays paused.':'');
  return confirmAction(({active:'Continue',paused:'Pause',canceled:'Cancel'})[x]+' Wave #'+wave,'wave-dispatch',{wave,dispatch:x,expected_sequence:m},
   effect+(w?.attempts.some(n=>!H('attempts',n)?.settled)?' Handed-off work still settles.':''),x==='canceled',check)
 }

 if(k==='resume'||k==='fresh'){connect(k==='fresh')}
 if(k==='login'){location.reload()}
 if(playback){
 let z=playback,last=z.ticks.length-1;
 if(k==='play'){if(z.pos===last){z.pos=0;}z.playing=!z.playing}
 else {z.playing=false;z.pos=k==='first'?0:k==='last'?last:k==='next'?Math.min(last,z.pos+1):Math.max(0,z.pos-1)}
 }
 render(false,true)
}
document.addEventListener('click',e=>{
 let button=e.target.closest('[data-act]'),anchor=e.target.closest('a');
 if(activeMenu&&!['menu','live'].includes(button?.dataset.act)){popup(activeMenu);}
 const menu=$('details.global');if(menu?.open&&!matchMedia('(min-width:1051px)').matches&&(button||!menu.contains(e.target)||anchor)){menu.open=false;if(button&&menu.contains(button)){menu.querySelector('summary').focus()}}
 if(anchor&&!anchor.target&&dialog.open){modal=null;dialog.close();}
 if(!button&&!anchor){button=e.target.closest('.targetPanel>.panelhead')?.querySelector('.gridSwitch');}
 if(!button){return;}
 if(client.m!==M){bind()}
 if(button.getAttribute('aria-disabled')==='true'){toast(button.dataset.tip);return}
 hideTip();handle(button.dataset.act)
});
document.addEventListener('input',e=>{
 let el=e.target;if(el.id==='readItem'){go('reads/'+el.value);}
 if(el.id==='query'){$('#results').innerHTML=results(el.value);}
 if(el.id==='cursor'&&playback){playback.pos=Number(el.value);playback.playing=false;render(false,true)}
 if(el.id==='repository'){let p=R('repositories').find(p=>p.name===el.value);$('#range').textContent='Declared range '+(p.declaration?.releases||'Unknown');$('#tag').value=''}
 if(el.dataset.select){let i=H('items',el.dataset.select);if(el.checked){selected.set(i.id,{item:itemKey(D,i),state_change:idValue(el.dataset.state)});}else {selected.delete(i.id);}render(false,true)}
});
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&!dialog.open&&$('details.global[open]')&&matchMedia('(max-width:1050px)').matches){
  $('details.global').open=false;$('.global summary').focus();return
 }
 if(e.key==='Escape'){hideTip();if(activeMenu){popup(activeMenu);}else if(!dialog.open&&picked){inspect(0)}}
 if(!dialog.open&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.target.matches?.('input,textarea,select')){
  if(e.key==='?'){e.preventDefault();return handle('keys')}
  if(['home','repositories'].includes(page)&&e.target.closest?.('.repoBars .dataline')&&['ArrowUp','ArrowDown','Home','End'].includes(e.key)){
   const row=e.target.closest('.dataline'),rows=[...row.parentElement.querySelectorAll('.dataline')];
   const p=e.key==='Home'?0:e.key==='End'?rows.length-1:rows.indexOf(row)+(e.key==='ArrowDown'?1:-1);
   const other=rows[p];if(!other){return;}
   e.preventDefault();const links=[...row.querySelectorAll('a')],dest=other.querySelectorAll('a');
   (dest[links.indexOf(e.target)]||dest[0]).focus()
  }
 }
 if(dialog.open&&e.target.id==='query'&&e.key==='Enter'){$('#results a')?.click();}
 if(!dialog.open&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&e.key==='/'){e.preventDefault();search()}
});
document.addEventListener('pointermove',e=>{clickX=e.clientX;clickY=e.clientY});
document.addEventListener('pointerout',e=>{if(!e.relatedTarget){clickX=clickY=-1}hideTip()});
document.addEventListener('pointerover',e=>tooltip(e));document.addEventListener('focusin',e=>tooltip(e,true));document.addEventListener('focusout',hideTip);
addEventListener('hashchange',enterHistory);addEventListener('popstate',enterHistory);
$('#defer').onclick=()=>render(false,true);
matchMedia('(min-width:1051px)').addEventListener('change',e=>{if($('details.global')){$('details.global').open=e.matches}});
for(let bp of [1100,1780]){matchMedia('(min-width:'+bp+'px)').addEventListener('change',()=>{if(!deskView()){picked=0;}render(false,true)});}
matchMedia('(min-width:1280px)').addEventListener('change',()=>{
 const hadFocus=$('#primaryNavigation').contains(document.activeElement)||document.activeElement?.matches('.navToggle,.navExpand');
 if(activeMenu==='menu'){activeMenu='';$('#popup').innerHTML=''}
 render(false,true);
 if(hadFocus&&!sidebarExpanded()){$('.navToggle')?.focus({preventScroll:true})}
});
document.body.classList.toggle('sidebarPinned',sidebarPinned);
document.addEventListener('scroll',()=>{
 const cell=document.activeElement;
 if(cell?.matches('[data-spot]')&&cell.getBoundingClientRect().bottom>0&&cell.getBoundingClientRect().top<innerHeight){
  tipFocused=true;paintTip(cell)
 }else{hideTip()}
},true);
let requestedFrame;

function refresh(){
    if(!requestedFrame&&transport!=='expired'){
        requestedFrame=requestAnimationFrame(()=>{
            requestedFrame=null;
            if(client.m.run){
                if(navPos<0){bind();reconcileCommands();enterHistory()}
                else{render();reconcileCommands()}
            }else if(transport!=='expired'){
                $('main').textContent=streamError||'Connecting…';
            }
        });
    }
}

history.scrollRestoration='manual';
addEventListener('pagehide',()=>suspend('offline'));
addEventListener('pageshow',event=>{if(event.persisted){connect()}});
document.addEventListener('visibilitychange',()=>{
    if(transport!=='expired'){
        if(document.hidden){suspend('offline');refresh()}
        else{connect()}
    }
});
connect();

setInterval(()=>{
    if(transport==='live'&&client.m.run){
        now=lastEvent+Math.floor((performance.now()-receivedAt)/1000);
        if(activeMenu==='live'||!playback&&['home','build','slots','connection','try','wave','publication','restore'].includes(page)){
            refresh();
        }else{
            const footer=$('footer');
            sync(footer,template(footer,foot()));
        }
    }
},1000);
setInterval(()=>{if(playback?.playing){playback.pos=Math.min(playback.pos+1,playback.ticks.length-1);if(playback.pos===playback.ticks.length-1){playback.playing=false;}render(false,true)}},380);
