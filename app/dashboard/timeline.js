function control(id,list,t=Infinity){
 return last(list.filter(h=>same(h.event_id,id)&&h.changed_at!=null&&h.changed_at<=t).sort(by('sequence')))?.dispatch||'active'
}

function recordedStage(change,attempt,end){
 if(!change){return 'Unknown';}
 const d=change.disposition;
 if(d==='publication failed'){return 'Failed';}
 if(['artifact-invalid','immutable-conflict','artifact-unavailable','artifact-expired','served-digest-changed'].includes(change.reason_code)&&change.state==='failed'){return 'Rejected';}
 if(['blocked','unsupported'].includes(d)){return title(d);}
 if(change.state==='enrolled'){return d==='queued'?'Queued':'Waiting';}
 if(change.state==='processing'){return !attempt?'Unknown':attempt.claimed_at!=null&&attempt.claimed_at<=end?'Building':'External queue';}
 const s=title(change.state);return schemes[s]?s:'Unknown'
}

const recordedCause=s=>s.disposition==='publication failed'?'Publication writer failed':recordedStage(s)==='Rejected'?'Artifact rejected':'';

function recordedStages(d,w,heads,end){
 const changes=rows(d,'writer_state_changes').filter(h=>h.at!=null&&h.at<=end).sort((a,b)=>a.at-b.at||by('id')(a,b));
 const writers=new Map(changes.map(h=>[h.document_id,h.state]));
 const active=new Set(rows(d,'publications').filter(p=>writers.get(p.document_id)==='active').map(p=>p.id));
 const publishing=new Set(rows(d,'publication_items').filter(e=>active.has(e.publication_id)).map(e=>e.attempt_id));
 const gate=last(rows(d,'dispatch_changes').filter(h=>h.changed_at!=null&&h.changed_at<=end).sort(by('id')));
 const controls=rows(d,'wave_changes');
 return uniq(w.items).map(id=>{
  const h=heads.get(id),s=recordedStage(h,h&&get(d,'attempts',h.attempt_id),end);
  const policy=h?.event_id?control(h.event_id,controls,end):'active';
  return s==='Built'&&publishing.has(h.attempt_id)?'Publishing':['Queued','Waiting','Built'].includes(s)?
    (policy==='canceled'?'Withdrawn':gate?.paused||policy==='paused'?'Held':s):s
 })
}

function settlementStates(w,body){
 const items=uniq(w.items);if(!body?.rows){return items.map(()=> 'Unknown');}
 const end=w.settled_at??w.last;
 if(end==null){return items.map(()=> 'Unknown');}
 const d=blank(body.keys);consume(d,body);
 const heads=new Map(),scope=new Set(items);
 for(const h of rows(d,'item_state_changes')){if(scope.has(h.item_id)&&h.at!=null&&h.at<=end){
  const old=heads.get(h.item_id);
  if(!old||h.at>old.at||h.at===old.at&&BigInt(h.id)>BigInt(old.id)){heads.set(h.item_id,h)}
 }}
 return recordedStages(d,w,heads,end)
}
const waveReadPath=w=>'/api/waves/'+w.id+'?representation=2';
const waveReadKey=w=>client.generation+'/'+client.m.run+':'+waveReadPath(w);
const settlementCache=new Map();

function waveProgress(w){
 if(w.running){return {states:uniq(w.items).map(i=>stage(H('items',i))),label:'Items now',description:'Current distinct item states'+publishedNote(w.items.map(i=>H('items',i)))};}
 const key=waveReadKey(w),response=historical.get(key)?.data,bound=w.settled_at??w.last;
 let cached=settlementCache.get(key);
 // The immutable response is separate from the current row projection.
 if(!cached||cached.response!==response||cached.bound!==bound||cached.items!==w.items.join(',')){
  cached={response,bound,items:w.items.join(','),states:settlementStates(w,response)};
  settlementCache.set(key,cached)
 }
 return {states:cached.states,label:w.settled_at!=null?'At settlement':'Last recorded state',
  description:response?(w.settled_at!=null?'Causally recorded item states at settlement':'Last causally recorded states · settlement time unavailable'):historical.get(key)?.status?'Historical read unavailable':'Historical piece not loaded'}
}

const frozenIds=(d,a)=>filter(d,'frozen_bindings','request_id',a.document_id).sort(by('position')).map(b=>b.output_id);

function beginPlayback(){
 const w=M.waves[id];if(!w){return;}
 const d=blank(M.keys),response=w.running?null:readHistory('waves',id);
 consume(d,clone(piece(D,(t,r)=>!response||['repositories','releases','packages','items','targets','state_acknowledgements'].includes(t))));
 if(response?.data){consume(d,clone(response.data));}
 const history=readHistory('dispatch-changes').data;
 if(history){consume(d,clone(history))}
 const table=t=>rows(d,t),ls=w.attempts.map(i=>get(d,'attempts',i)).filter(Boolean);
 const related=h=>w.items.includes(h.item_id);
 const changes=table('item_state_changes').filter(h=>related(h)&&(!w.running||!w.state_changes||w.state_changes.includes(h.id))),
  sels=table('prerequisite_selections').filter(h=>related(h)&&(!w.running||h.event_id===id||h.bound_at<=w.at||parentIds(d,'prerequisite_selection_parents','selection_id',h.id).some(p=>w.attempts.includes(p)))),writers=table('writer_state_changes').filter(h=>w.attempts.includes(h.attempt_id)||h.event_id===id);
 let outputIds=uniq([...ls.flatMap(a=>frozenIds(d,a)),...sels.map(x=>x.output_id),...table('outputs').filter(o=>w.attempts.includes(o.artifact_attempt_id)).map(o=>o.id),...table('availability_changes').filter(x=>w.attempts.includes(x.attempt_id)).map(x=>x.output_id)]);
 const avail=table('availability_changes').filter(h=>outputIds.includes(h.output_id)),dispatch=table('dispatch_changes'),acks=table('state_acknowledgements').filter(a=>changes.some(h=>h.id===a.state_change_id)),controls=table('wave_changes').filter(x=>x.event_id===id).sort(by('sequence'));
 let startAt=w.at,end=w.running?M.generated_at:w.settled_at??w.last;
 if(startAt==null||end==null){playback={unknown:true};return}
 let ticks=uniq([startAt,end,...changes.map(x=>x.at),...sels.map(x=>x.bound_at),...writers.map(x=>x.at),...avail.map(x=>x.at),...ls.flatMap(a=>[a.dispatched_at,a.claimed_at,a.completed_at]),...dispatch.map(x=>x.changed_at),...acks.map(x=>x.acknowledged_at),...controls.map(x=>x.changed_at)].filter(t=>t!=null&&t>=startAt&&t<=end)).sort((a,b)=>a-b);
 playback={d,ls,knownControls:!!(response?.data?.keys??M.keys).wave_changes,w:clone(w),changes,sels,writers,avail,dispatch,acks,controls,startAt,end,ticks,pos:0,playing:false,origin:response?'Immutable history':'Captured row projection'}
}

function playbackPage(){
 let z=playback;
 if(z.unknown){return head('Wave #'+id+' playback')+notice('Recorded time bounds unavailable. Earlier history is unknown.')+route('wave/'+id,'Return to wave','btn');}
 let {d,w,ls,changes,sels,writers,avail,dispatch,acks,controls,startAt,end,ticks,pos}=z,t=ticks[pos];
 const timed=(ls,k)=>ls.filter(x=>x[k]!=null&&x[k]<=t).sort((a,b)=>by(k)(a,b)||by('id')(a,b));
 const recent=(ls,k='at')=>last(timed(ls,k));
 const latestBy=(ls,key,k='at')=>Object.values(Object.fromEntries(timed(ls,k).map(x=>[typeof key==='function'?key(x):x[key],x])));
 const attempts=ls.filter(a=>a.dispatched_at!=null&&a.dispatched_at<=t),states=latestBy(changes,'item_id').filter(s=>s.at>=startAt||attempts.some(a=>itemOf(d,a)?.id===s.item_id)),seen=states.map(s=>s.item_id);
 const picks=latestBy(sels.filter(h=>seen.includes(h.item_id)),h=>json([h.item_id,h.prerequisite]),'bound_at'),gateAt=recent(dispatch,'changed_at');
 let members=latestBy(avail.filter(h=>w.attempts.includes(h.attempt_id)||picks.some(x=>x.output_id===h.output_id)||attempts.some(a=>frozenIds(d,a).includes(h.output_id))),'output_id');
 const tracks=attempts.map(a=>{
  const q=get(d,'requests',a.document_id),document=get(d,'documents',a.document_id);
  const started=a.claimed_at!=null&&a.claimed_at<=t,finished=a.completed_at!=null&&a.completed_at<=t;
  const writer=recent(writers.filter(h=>h.attempt_id===a.id&&['published','restored','failed'].includes(h.state)));
  const completion=q?observedOutcome(a):writer?title(writer.state):'Completion observed';
  const state=finished?completion:started?'Executing':'External queue';
  return {a,q,document,started,finished,writer,state}
 });
 const showAttempt=({a,q,document,started,finished,state})=>{
  const parents=parentIds(d,'attempt_parents','attempt_id',a.id).filter(p=>attempts.some(x=>x.id===p));
  const inputs=frozenIds(d,a).map(n=>'#'+n+(get(d,'outputs',n)?'':' (outside capture)'));
  return row('ra'+a.id,subline(alink(a.id)+' · '+title(document?.kind),q?esc(targ(d,itemOf(d,a))?.name)+' · r'+q.revision:esc(document?.operation)),
   subline(tag(state,/fail/i.test(state)?'red':finished?'neutral':'blue'),finished?'Observed '+tm(a.completed_at,false):''),
   subline('Reserved '+tm(a.dispatched_at,false),started?'Claimed '+tm(a.claimed_at,false):''),
   subline('Operation attempt '+a.number,parents.map(p=>'Parent #'+p).join(' · ')+(inputs.length?' Frozen '+inputs.join(', '):'')))
 };
 const shown=new Map(states.map(s=>[s.item_id,s]));
 const scope=uniq(w.items);
 const labels=recordedStages(d,w,shown,t);
 const playbackItems=list(scope,(key,index)=>{
  const s=shown.get(key);
  if(!s){return row('rs'+key,'Build #'+key,status('Unknown'),'','');}
  let i=get(d,'items',s.item_id),acked=acks.find(x=>x.state_change_id===s.id&&x.acknowledged_at!=null&&x.acknowledged_at<=t);
  const name=labels[index];
  return row('rs'+i.id,subline(short(repo(d,rel(d,i)))+' · '+esc(targ(d,i).name),esc([recordedCause(s),s.reason].filter(Boolean).join(' · '))||'State #'+s.id),schemes[name]?status(name):tag(name),acked?'Acknowledged · '+tm(acked.acknowledged_at,false):'',tm(s.at,false))
 });
 const evidence=list(picks,h=>row('sel'+h.item_id+'-'+h.prerequisite,subline(esc(targ(d,get(d,'items',h.item_id)).name),esc(h.prerequisite)),
  subline(h.output_id?'Selected #'+h.output_id:'No output selected',h.producer_id?'Producer item #'+h.producer_id:''),tm(h.bound_at,false)));
 let controlBar='<div class="player" data-key="player">'+tools(btn(ic('skip-back'),'first','btn compact','Start of wave'),btn(ic('step-back'),'prev','btn compact','Previous recorded second'),btn(ic(z.playing?'pause':'play',16)+(z.playing?'Pause':'Play'),'play','btn primary compact'),btn(ic('step-forward'),'next','btn compact','Next recorded second'),btn(ic('skip-forward'),'last','btn compact','End of captured history'))+'<input type="range" min="0" max="'+(ticks.length-1)+'" step="1" value="'+pos+'" aria-label="Recorded second" id="cursor">'+subline(code(tm(t)),zone+' · '+(pos+1)+' / '+ticks.length+' moments')+'</div>';
 return head('Wave #'+w.id+' '+tag('Playback','violet','history'),title(w.kind)+' · '+z.origin,route('wave/'+id,'Return to wave','btn'),crumbs(homeLink(),route('waves','Waves')))+
 section('moments','Recorded moments',controlBar+mixStates(labels,'Recorded item states')+def([['Dispatch',gateAt?(gateAt.paused?'Paused':'Open'):'Unknown'],['Wave control',!z.knownControls||!same(controls.length,w.sequence??0)?'Unknown':title(control(id,controls,t))],['Visible tries',ls.length<w.attempts.length?attempts.length+' known · incomplete':attempts.length],['Last recorded writer transition',recent(writers)?.state||'No evidence yet']]),small('One step per recorded second with changes'))+
 notice('Read-only playback. Undated evidence has no position. Earlier history is unknown. Events in the same second are grouped. '+(w.running?'Captured through ':w.settled_at!=null?'Settled at ':'Settlement unknown · last activity ')+tm(end)+' · '+zone+'.')+
 executionChart(z,t,tracks)+
 section('transitions','Writer transitions',list(timed(writers,'at'),h=>row('wr'+h.id,'Document #'+h.document_id,writerBadge(h.state),esc(h.reason),tm(h.at,false))))+
 section('recorded','Recorded item states',playbackItems)+section('execution','External execution',list(tracks,showAttempt))+
 section('selections','Selection and binding evidence',evidence)+section('outputs','Output availability',list(members,h=>row('ma'+h.output_id,'Output #'+h.output_id,h.available?'Effective':'Removed',h.publication_id?'Publication #'+h.publication_id:'Restore #'+h.restore_id,tm(h.at))))
}

function executionChart(z,t,as){
 if(!as.length){return '';}
 const scale=Math.max(1,z.end-z.startAt);
 let segment=(from,to,cls)=>{let left=Math.max(from,z.startAt),right=Math.min(to??t,t);if(left>right){return '';}
 return '<i class="'+cls+'" style="left:'+100*(left-z.startAt)/scale+'%;width:'+100*(right-left)/scale+'%"></i>'};
 let tracks=list(as,({a,started,finished,writer,state,document})=>{
  const isWriter=document&&document.kind!=='build';
  const label='#'+a.id+' · '+(isWriter?document.kind:brief(targ(z.d,itemOf(z.d,a))))+' · '+state;
  return '<div class="trackrow" data-key="track'+a.id+'" '+hint(label)+'>'+code('#'+a.id)+'<div class="track">'+segment(a.dispatched_at,a.claimed_at??a.completed_at,'queued')+(started?segment(a.claimed_at,a.completed_at,'executed'):'')+(isWriter&&finished&&writer?segment(a.completed_at,writer.at,'reported'):'')+'<em style="left:'+100*(t-z.startAt)/scale+'%"></em></div><span>'+state+'</span></div>'
 });
 return section('timeline','Try timeline','<div class="tracks">'+tracks+'</div>',tools('<span class="marker"><i class="dot d1"></i>Queue</span>','<span class="marker"><i class="dot d0"></i>Execution</span>','<span class="marker"><i class="dot d2"></i>Report pending</span>'),'')
}
