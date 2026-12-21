function control(id,list,t=Infinity){
 return last(list.filter(h=>same(h.event_id,id)&&h.changed_at<=t).sort(by('sequence')))?.dispatch||'active'
}

function recordedStage(change,attempt,end){
 if(!change){return 'Unknown';}
 const d=change.disposition;
 if(d==='publication failed'){return 'Rejected';}
 if(['blocked','unsupported'].includes(d)){return title(d);}
 if(change.state==='enrolled'){return d==='queued'?'Queued':'Waiting';}
 if(change.state==='processing'){return !attempt?'Unknown':attempt.claimed_at!=null&&attempt.claimed_at<=end?'Building':'External queue';}
 const s=title(change.state);return schemes[s]?s:'Unknown'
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
 return items.map(id=>{const h=heads.get(id);return recordedStage(h,h&&get(d,'attempts',h.attempt_id),end)})
}
const waveReadPath=w=>'/api/waves/'+w.id+'?representation=2';
const waveReadKey=w=>client.generation+'/'+client.m.run+':'+waveReadPath(w);
const settlementCache=new Map();

function waveProgress(w){
 if(w.running){return {states:uniq(w.items).map(i=>stage(H('items',i))),label:'Items now',description:'Current distinct item states'};}
 const key=waveReadKey(w),response=historical.get(key)?.data,bound=w.settled_at??w.last;
 let cached=settlementCache.get(key);
 // The immutable response is separate from the current row projection.
 if(!cached||cached.response!==response||cached.bound!==bound||cached.items!==w.items.join(',')){
  cached={response,bound,items:w.items.join(','),states:settlementStates(w,response)};
  settlementCache.set(key,cached)
 }
 return {states:cached.states,label:w.settled_at!=null?'At settlement':'Last recorded state',
  description:response?(w.settled_at!=null?'Causally recorded item states at settlement':'Last causally recorded states · settlement time unavailable'):'Historical piece not loaded; item states unknown'}
}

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
 let outputIds=uniq([...ls.flatMap(a=>bindings(d,a.document_id).filter(Boolean).map(o=>o.id)),...sels.map(x=>x.output_id),...table('outputs').filter(o=>w.attempts.includes(o.artifact_attempt_id)).map(o=>o.id),...table('availability_changes').filter(x=>w.attempts.includes(x.attempt_id)).map(x=>x.output_id)]);
 const avail=table('availability_changes').filter(h=>outputIds.includes(h.output_id)),dispatch=table('dispatch_changes'),acks=table('state_acknowledgements').filter(a=>changes.some(h=>h.id===a.state_change_id)),controls=table('wave_changes').filter(x=>x.event_id===id).sort(by('sequence'));
 let startAt=w.at,end=w.running?M.generated_at:w.settled_at??w.last;
 if(startAt==null||end==null){playback={unknown:true};return}
 let ticks=uniq([startAt,end,...changes.map(x=>x.at),...sels.map(x=>x.bound_at),...writers.map(x=>x.at),...avail.map(x=>x.at),...ls.flatMap(a=>[a.dispatched_at,a.claimed_at,a.completed_at]),...dispatch.map(x=>x.changed_at),...acks.map(x=>x.acknowledged_at),...controls.map(x=>x.changed_at)].filter(t=>t!=null&&t>=startAt&&t<=end)).sort((a,b)=>a-b);
 playback={d,ls,knownControls:!!(response?.data?.keys??M.keys).wave_changes,w:clone(w),changes,sels,writers,avail,dispatch,acks,controls,startAt,end,ticks,pos:0,playing:false,origin:response?'Immutable history':'Captured row projection'}
}

function playbackPage(){
 let z=playback;
 if(z.unknown){return notice('Recorded time bounds unavailable. Earlier history is unknown.')+route('wave/'+id,'Return to wave','btn');}
 let {d,w,ls,changes,sels,writers,avail,dispatch,acks,controls,startAt,end,ticks,pos}=z,t=ticks[pos];
 const recent=(ls,k='at')=>last(ls.filter(x=>x[k]!=null&&x[k]<=t).sort(by(k)));
 const latestBy=(ls,key,k='at')=>Object.values(Object.fromEntries(ls.filter(x=>x[k]!=null&&x[k]<=t).sort(by(k)).map(x=>[typeof key==='function'?key(x):x[key],x])));
 const attempts=ls.filter(a=>a.dispatched_at<=t),states=latestBy(changes,'item_id').filter(s=>s.at>=startAt||attempts.some(a=>itemOf(d,a)?.id===s.item_id)),seen=states.map(s=>s.item_id);
 const picks=latestBy(sels.filter(h=>seen.includes(h.item_id)),h=>json([h.item_id,h.prerequisite]),'bound_at'),gateAt=recent(dispatch,'changed_at');
 let members=latestBy(avail.filter(h=>h.at>=startAt||picks.some(x=>x.output_id===h.output_id)||attempts.some(a=>bindings(d,a.document_id).some(o=>o.id===h.output_id))),'output_id');
 let showAttempt=a=>{
   let q=get(d,'requests',a.document_id),started=a.claimed_at!=null&&a.claimed_at<=t,finished=a.completed_at!=null&&a.completed_at<=t,writer=writers.find(h=>h.attempt_id===a.id&&h.at<=t&&['published','restored','failed'].includes(h.state));
   let state=finished&&a.run_state==='superseded'?'Withdrawn':!started?'External queue':!finished?'Executing':!q&&!writer?'Awaiting report':title(a.outcome||'unknown');
   let stageFact=finished&&a.run_state==='superseded'?'No send committed':!started?'Waiting for claim':!finished?'Awaiting report':!q&&!writer?'Feed unresolved':tm(a.completed_at,false);
   return row('ra'+a.id,subline('Try #'+a.id+' · '+title(doc(d,a).kind),q?brief(targ(d,itemOf(d,a)))+' · r'+q.revision:doc(d,a).operation),subline(tag(state,state==='Failed'?'red':finished&&state!=='Awaiting report'?'green':'blue'),stageFact),subline('Reserved '+tm(a.dispatched_at,false),started?'Claimed '+tm(a.claimed_at,false):''),subline('Operation attempt '+a.number,byTry[a.id]?.parents.filter(p=>attempts.some(x=>x.id===p)).map(p=>'Parent #'+p).join(' · ')))
 };
 const playbackItems=list(states,s=>{
  let i=get(d,'items',s.item_id),a=attempts.find(a=>a.id===s.attempt_id),acked=acks.find(x=>x.state_change_id===s.id&&x.acknowledged_at!=null&&x.acknowledged_at<=t);
  let name=s.disposition==='publication failed'?'Rejected':s.disposition?title(s.disposition):s.state==='processing'?(a?.claimed_at&&a.claimed_at<=t?'Building':'External queue'):s.state==='enrolled'?'Waiting':title(s.state);
  return row('rs'+i.id,subline(short(repo(d,rel(d,i)))+' · '+brief(targ(d,i)),esc(s.reason)||'State #'+s.id),schemes[name]?status(name):tag(name),acked?'Acknowledged · '+tm(acked.acknowledged_at,false):'',tm(s.at,false))
 });
 let evidence=list(picks,h=>{let i=get(d,'items',h.item_id),a=last(attempts.filter(a=>itemOf(d,a)?.id===i.id)),bind=a&&bindings(d,a.document_id);
  return row('sel'+i.id+'-'+h.prerequisite,subline(brief(targ(d,i)),esc(h.prerequisite)),subline(h.output_id?'Selected #'+h.output_id:'Awaiting output',h.producer_id?'Producer item #'+h.producer_id:''),bind?.length?'Frozen '+bind.map(x=>'#'+x.id).join(', '):'No frozen input observed',tm(h.bound_at,false))
 });
 let controlBar='<div class="player" data-key="player">'+tools(btn(ic('skip-back'),'first','btn compact','Start of wave'),btn(ic('step-back'),'prev','btn compact','Previous recorded second'),btn(ic(z.playing?'pause':'play',16)+(z.playing?'Pause':'Play'),'play','btn primary compact'),btn(ic('step-forward'),'next','btn compact','Next recorded second'),btn(ic('skip-forward'),'last','btn compact','End of captured history'))+'<input type="range" min="0" max="'+(ticks.length-1)+'" step="1" value="'+pos+'" aria-label="Recorded second" id="cursor">'+subline(code(tm(t)),zone+' · '+(pos+1)+' / '+ticks.length+' moments')+'</div>';
 return head('Wave #'+w.id+' '+tag('Playback','violet','history'),title(w.kind)+' · '+z.origin,route('wave/'+id,'Return to wave','btn'),crumbs(homeLink(),route('waves','Waves')))+
 section('Recorded moments',controlBar+def([['Dispatch',gateAt?(gateAt.paused?'Paused':'Open'):'Unknown'],['Wave control',!z.knownControls||!same(controls.length,w.sequence??0)?'Unknown':title(control(id,controls,t))],['Visible tries',ls.length<w.attempts.length?attempts.length+' known · incomplete':attempts.length],['Current writer state',recent(writers)?.state||'No evidence yet']]),small('One step per recorded second with changes'))+
 notice('Read-only playback. Earlier history is unknown. Events in the same second are grouped. '+(w.running?'Captured through ':w.settled_at!=null?'Settled at ':'Settlement unknown · last activity ')+tm(end)+' · '+zone+'.')+
 executionChart(z,t,attempts)+
 section('Writer transitions',list(writers.filter(h=>h.at<=t),h=>row('wr'+h.id,'Document #'+h.document_id,writerBadge(h.state),esc(h.reason),tm(h.at,false))))+
 section('Recorded item states',playbackItems)+section('External execution',list(attempts,showAttempt))+
 section('Selection and binding evidence',evidence)+section('Output availability',list(members,h=>row('ma'+h.output_id,'Output #'+h.output_id,h.available?'Effective':'Removed',h.publication_id?'Publication #'+h.publication_id:'Restore #'+h.restore_id,tm(h.at))))
}

function executionChart(z,t,as){
 if(!as.length){return '';}
 const scale=Math.max(1,z.end-z.startAt);
 let segment=(from,to,cls)=>{let left=Math.max(from,z.startAt),right=Math.min(to??t,t);if(left>right){return '';}
 return '<i class="'+cls+'" style="left:'+100*(left-z.startAt)/scale+'%;width:'+100*(right-left)/scale+'%"></i>'};
 let tracks=list(as,a=>{
  let claimed=a.claimed_at&&a.claimed_at<=t,finished=a.completed_at&&a.completed_at<=t,writer=z.writers.filter(x=>x.attempt_id===a.id&&x.at<=t&&['published','restored','failed'].includes(x.state))[0];
  let isWriter=doc(z.d,a).kind!=='build',state=finished&&a.run_state==='superseded'?'Withdrawn':!claimed?'Waiting for claim':!finished?'Executing':isWriter&&!writer?'Awaiting report':title(a.outcome||'unknown');
  let label='#'+a.id+' · '+(isWriter?doc(z.d,a).kind:brief(targ(z.d,itemOf(z.d,a))))+' · '+state;
  return '<div class="trackrow" data-key="track'+a.id+'" '+hint(label)+'>'+code('#'+a.id)+'<div class="track">'+segment(a.dispatched_at,a.claimed_at??a.completed_at,'queued')+(claimed?segment(a.claimed_at,a.completed_at,'executed'):'')+(isWriter&&finished?segment(a.completed_at,writer?.at,'reported'):'')+'<em style="left:'+100*(t-z.startAt)/scale+'%"></em></div><span>'+state+'</span></div>'
 });
 return section('Try timeline','<div class="tracks">'+tracks+'</div>',tools('<span class="marker"><i class="dot d1"></i>Queue</span>','<span class="marker"><i class="dot d0"></i>Execution</span>','<span class="marker"><i class="dot d2"></i>Report pending</span>'),'','trackchart')
}
