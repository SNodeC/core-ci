'use strict';
// Numeric projections and decimal row IDs share an exact in-memory identity.
const idValue=x=>{
 if(typeof x!=='string'||!/^\d+$/.test(x)){return x;}
 const n=BigInt(x);return n<=9007199254740991n?Number(n):n
};
const uint=(n,min=0)=>((typeof n==='bigint'||Number.isSafeInteger(n))&&n>=min&&n<=18446744073709551615n);

function parseWire(s){
 // Preserve original number tokens even on engines without a reviver source context.
 if(!/\d{16}/.test(s)){return JSON.parse(s);}
 const tag='~integer-'+Math.random().toString(36).slice(2)+'~',safe=s.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,token=>{
  if(!/^-?\d{16,}$/.test(token)||Number.isSafeInteger(Number(token))){return token;}
  return JSON.stringify(tag+token)
 });
 return safe===s?JSON.parse(s):JSON.parse(safe,(_,value)=>typeof value==='string'&&value.startsWith(tag)?BigInt(value.slice(tag.length)):value)
}

function json(obj,replacer=null,space){
 if(JSON.rawJSON){return JSON.stringify(obj,(_,v)=>typeof v==='bigint'?JSON.rawJSON(String(v)):v,space);}
 const tag='~exact-'+Math.random().toString(36).slice(2)+'~';
 return JSON.stringify(obj,(_,v)=>typeof v==='bigint'?tag+v:v,space)?.replace(new RegExp('"'+tag+'(-?[0-9]+)"','g'),'$1')
}
const clone=o=>parseWire(json(o)),uniq=a=>[...new Set(a)],last=a=>a.at(-1),by=(k,dir=1)=>(a,b)=>dir*((a[k]>b[k])-(a[k]<b[k])),arr=v=>v==null?[]:[v],same=(a,b)=>String(a)===String(b);
const idColumn=k=>k==='id'||k.endsWith('_id')||['sequence','next_attempt','final_pass','rotate_point','state_change','expected_canceled_event_id'].includes(k);
const norm=(k,x)=>idColumn(k)&&!['run_id','artifact_id'].includes(k)?idValue(x):x;
const rowKey=p=>JSON.stringify(p.map(String));
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const dbKeys=new WeakMap();

function blank(schema={}){
 const db=Object.fromEntries(Object.keys(schema).map(k=>[k,new Map()]));
 dbKeys.set(db,schema);return db
}
const rows=(d,t)=>Array.from(d[t]?.values()||[]),get=(d,t,...pk)=>d[t]?.get(rowKey(pk)),filter=(d,t,k,v)=>rows(d,t).filter(x=>same(x[k],v));

// Patches replace relation maps. Scoped reads can add rows to an existing map.
const planIndexes=new WeakMap();
function planRows(relation=new Map(),id,key='publication_id'){
 if(!planIndexes.has(relation)){planIndexes.set(relation,{});}
 const index=planIndexes.get(relation);
 index[key]??=Map.groupBy(relation.values(),r=>r[key]);
 return index[key].get(idValue(id))||[]
}

function merge(d,ks,t,p,c){
 const key=rowKey(p),map=d[t]??=new Map();
 planIndexes.delete(map);
 if(c===null){map.delete(key);}
 else{
  const rec=map.has(key)?{...map.get(key)}:Object.fromEntries(ks[t].map((k,i)=>[k,norm(k,p[i])]));
  for(const [k,v] of Object.entries(c)){rec[k]=norm(k,v)}
  map.set(key,rec)
 }
}

function validateRows(e,ks){
 if(!object(ks)||('rows'in e&&!object(e.rows))){throw Error('Missing relational envelope');}
 for(const [t,changes] of Object.entries(e.rows||{})){
  if(t==='__proto__'||t==='constructor'||!Object.hasOwn(ks,t)||!Array.isArray(ks[t])||!ks[t].length||!Array.isArray(changes)){throw Error('Invalid relation '+t);}
  for(const a of changes){if(!Array.isArray(a)||a.length!==2||!Array.isArray(a[0])||a[0].length!==ks[t].length||a[0].some(v=>v==null||!['string','number','bigint'].includes(typeof v))||a[1]!==null&&(!object(a[1])||Object.hasOwn(a[1],'__proto__')||ks[t].some(k=>Object.hasOwn(a[1],k)))){throw Error('Invalid row in '+t)}}
 }
}

function consume(d,e,ks=e.keys||dbKeys.get(d)){
 validateRows(e,ks);
 for(const [t,os] of Object.entries(e.rows||{})){for(const [p,c] of os){merge(d,ks,t,p,c)}}
}

function piece(d,allow=()=>true){
 const schema=dbKeys.get(d),res={keys:schema,rows:{}};
 for(const t in schema){for(const record of d[t].values()){if(allow(t,record)){
   let c={...record},pk=schema[t].map(k=>{delete c[k];return record[k]});(res.rows[t]??=[]).push([pk,c])
 }}}return res
}
// The reader sees serialized HTTP and SSE payloads only. Scoped reads are
// versioned locally to avoid attaching late decisions to newer state.
let byTry={};
const fullHistory=['publications','publication_items','publication_retirements'];
const client={db:blank(),m:{},controls:[],deleted:new Set(),generation:0,details:new Map(),readCache:new Map()};
let lastPatch='',streamError='';

function normalizeDirectory(e){
 const lists=['attempts','repositories','items','state_changes','waves','parents','publishes'];
 for(const row of [...Object.values(e.waves||{}),...e.tries||[]].filter(Boolean)){
  for(const k in row){row[k]=lists.includes(k)?row[k].map(idValue):norm(k,row[k])}
 }
 for(const key of ['publication_ids','retained_points']){if(e[key]){e[key]=e[key].map(idValue);}}
 if(e.dependencies){e.dependencies=e.dependencies.map(pair=>pair.map(idValue));}
 if('current_publication'in e){e.current_publication=idValue(e.current_publication);}
 for(const [k,v] of Object.entries(e.output_waves||{})){if(v){e.output_waves[k]=v.map(idValue);}}
 return e
}

function install(type,e,token){
 const m=client.m;
 if(type==='caught-up'){
   if(e!==m.run+':'+m.version){throw Error('Missing stream suffix');}
   transport='live';return
 }
 const snapshot=type==='snapshot';
 if(!snapshot&&type!=='patch'){return;}
 if(snapshot&&(!e?.run||!object(e.keys)||!object(e.rows)||!Array.isArray(e.tries)||!object(e.waves))){throw Error('Incomplete snapshot')}
 if(!object(e)||Object.hasOwn(e,'__proto__')||!uint(e.version)||token!==(snapshot?e.run:m.run)+':'+e.version){throw Error('Invalid event identity');}
 if(!snapshot&&m.version!=null&&BigInt(e.version)<=BigInt(m.version)){return;}
 if(!snapshot&&(m.version==null||BigInt(e.version)!==BigInt(m.version)+1n)){throw Error('Stream gap');}
 const schema=snapshot?e.keys:m.keys;
 validateRows(e,schema);normalizeDirectory(e);
 let directory=byTry;
 const next=snapshot?{waves:{},actions:{},failures:{},dependencies:[],tries:[],publication_ids:[],retained_points:[],output_waves:{},last_build_seconds:{}}:{...m};
 for(const [k,v] of Object.entries(e)){
  if(k==='rows'){continue;}
  if(['waves','actions','failures','output_waves','last_build_seconds'].includes(k)){
    if(!object(v)){throw Error('Invalid '+k);}
    const map=Object.assign(Object.create(null),next[k]);
    for(const [key,val] of Object.entries(v)){if(val===null){delete map[key];}else {map[key]=val;}}
    next[k]=map
  }else if(k==='tries'){
    directory=snapshot?{}:{...byTry};
    const added=[];
    for(const a of v){
     if(!Object.hasOwn(directory,a.id)){directory[a.id]=a;added.push(a)}
    }
    next.tries=next.tries.concat(added)
  }else if(k==='publication_ids'){next[k]=uniq([...next[k],...v]);}
  else if(k!=='keys'||snapshot){next[k]=v}
 }
 const db=snapshot?blank(schema):{...client.db},tomb=snapshot?new Set():new Set(client.deleted);
 dbKeys.set(db,schema);
 for(const [t,changes] of Object.entries(e.rows||{})){
  if(!snapshot){db[t]=new Map(db[t]);}
  for(const [p,c] of changes){
   const name=t+':'+rowKey(p);
   if(c===null){tomb.add(name)}else{tomb.delete(name)}
   merge(db,schema,t,p,c)
  }
 }
 if(snapshot&&(!Array.isArray(e.publication_ids)||!fullHistory.every(t=>Array.isArray(schema[t]))||
     db.publications.size!==next.publication_ids.length||next.publication_ids.some(id=>!get(db,'publications',id)?.status))){
  throw Error('Incomplete publication history')
 }
 // Check the candidate after all row and directory changes, before publishing any of them.
 for(const a of snapshot||e.rows?.publication_items?next.tries:e.tries||[]){
  if(a.publication_id!=null){
   const entries=planRows(db.publication_items,a.publication_id);
   const attempts=new Set(entries.map(r=>r.attempt_id));
   if(!get(db,'publications',a.publication_id)?.status||entries.length!==attempts.size||
      a.publishes.length!==attempts.size||a.publishes.some(n=>!attempts.delete(n))){
    throw Error('Inconsistent publication membership')
   }
  }
 }
 // A poll updates the live attempt without changing graph evidence.
 if(snapshot||e.rows?.attempts?.some(([[id],c])=>!c||!get(client.db,'attempts',id)||Object.keys(c).some(k=>k!=='poll_at'))){dependencyView=null}
 if(snapshot){
  client.completeMembership=!!(e.rows&&e.keys.outputs&&e.keys.rollback_members&&Array.isArray(e.retained_points)&&
   (Object.hasOwn(e.rows,'outputs')||!e.retained_points.length)&&
   (Object.hasOwn(e.rows,'rollback_members')||!e.retained_points.length));
  historical.clear();settlementCache.clear();client.generation++;transport='live';lastPatch=''
 }
 byTry=directory;
 client.db=db;client.deleted=tomb;client.m=next;client.controls=rows(db,'wave_changes');
 invalidateReads(snapshot?null:e);lastEvent=now=next.generated_at;receivedAt=performance.now();streamError='';
}
let pendingSse='';

function receive(s){
 let accepted=true;
 try{
  // Wait for a complete SSE record, including across split CRLFs.
  const text=pendingSse+s,keepCR=text.endsWith('\r');
  const chunks=(keepCR?text.slice(0,-1):text).replace(/\r\n?/g,'\n').split(/\n\n+/);
  pendingSse=chunks.pop()+(keepCR?'\r':'');
  for(const raw of chunks){
   let type='',token='',parts=[];
   for(const line of raw.split('\n')){
    const n=line.indexOf(':'),k=line.slice(0,n),v=line.slice(n+1).replace(/^ /,'');
    if(k==='event'){type=v;}else if(k==='id'){token=v;}else if(k==='data'){parts.push(v)}
   }
   if(!type||!parts.length){continue;}
   install(type,parseWire(parts.join('\n')),token);
   if(type==='patch'){lastPatch=raw+'\n\n'}
  }

 }catch(err){pendingSse='';streamError=err.message;transport='offline';accepted=false}

 return accepted
}
// A failed repository scan is diagnostic. Transport and readiness gate live work.
const reasonOffline=()=>transport!=='live'?'Stream '+transport+' · reconnect before sending commands':
 client.m.discovery_ready!==true?'Recovering · waiting for discovery readiness':'';
const sessionLabel=()=>transport!=='live'?'disconnected':client.m.discovery_ready===true?'live':'recovering';
const commandBlock=()=>playback?'Playback is read-only. Return to the live wave to act.':pendingCommand?'Submitting command…':reasonOffline();
const discoveryLabel=()=>client.m.load_error?'Repository discovery failed · '+client.m.load_error:client.m.discovery_ready?'Ready':'Recovering';
const displayTime=()=>now;

function mergeScope(e){
 validateRows(e,e.keys);
 // A scoped GET may arrive before its attempt directory insert.
 if(e.rows?.attempts?.some(([[id]])=>!Object.hasOwn(byTry,id))){return false;}
 const db=client.db;
 for(const [t,os] of Object.entries(e.rows||{})){for(const [p,c] of os){
  if(fullHistory.includes(t)||c===null||client.deleted.has(t+':'+rowKey(p))){continue;}
  const old=get(db,t,...p),extra=Object.fromEntries(Object.entries(c).filter(([k])=>!old||!Object.hasOwn(old,k)));
  if(!old||Object.keys(extra).length){
   if(t==='attempts'||dependencyView?.inputs.includes(db[t])){dependencyView=null}
   merge(db,e.keys,t,p,extra)
  }
 }}
 client.controls=rows(db,'wave_changes');return true
}
let transport='connecting', now, lastEvent, receivedAt, stream, reconnectTimer, pendingCommand;
const historical=new Map(),apiReads=[],commands=[];

function invalidateReads(delta){
 const changed=(table,n,...fields)=>delta.rows?.[table]?.some(([[key],columns])=>
  same(key,n)&&(!columns||!fields.length||fields.some(field=>Object.hasOwn(columns,field))));
 for(const [key,read] of client.readCache){
  const [kind,value]=read.path.slice(5).split('/');
  const n=idValue(value),t=kind==='tries'?byTry[n]:null,publication=kind==='publications';
  const item=t?.item_id??n;
  const attempt=publication?writerAttempt(n):t?.id??get(client.db,'items',item)?.attempt_id;
  let discard=!delta;
  if(delta&&kind==='dispatch-changes'){discard=!!delta.rows?.dispatch_changes}
  else if(delta&&['tries','builds','publications'].includes(kind)){
   const repeat=Object.values(delta.waves||{}).some(w=>attempt&&w?.repeated_attempt_id===attempt);
   const target=publication?changed('publications',n)||changed('publication_items',n)||changed('publication_retirements',n)||delta.tries?.some(a=>a.publication_id===n):
    changed('items',item)||delta.actions?.[item]||delta.tries?.some(a=>a.item_id===item);
   discard=target||repeat||changed('attempts',attempt,'number','document_id','settled')
  }else if(delta){discard=true}
  if(discard){
   client.readCache.delete(key);
   client.details.delete(kind+'/'+value)
  }
 }
 if(!delta){client.details.clear()}
}

function suspend(state){
    clearTimeout(reconnectTimer);
    stream?.abort();
    stream=null;
    pendingSse='';
    transport=state;
    invalidateReads();
}

function requireLogin(){
    suspend('expired');
    dialog.close();
    byTry={};
    client.m={};
    client.db=blank();
    historical.clear();
    settlementCache.clear();
    navTrail=[];
    playback=null;
    M=D=null;
    document.body.replaceChildren();
    const link=document.createElement('a');
    link.href='/';
    link.textContent='Authorization unavailable · Sign in again';
    document.body.append(link);
}

async function connect(fresh=false){
    suspend('reconnecting');
    for(const [key,r] of historical){if(!r.pending&&!r.data){historical.delete(key)}}
    const active=stream=new AbortController();
    const cursor=!fresh&&client.m.run?client.m.run+':'+client.m.version:'';
    const url='/events'+(cursor?'?resume='+encodeURIComponent(cursor):'');
    let replace=fresh;
    refresh();

    try{
        const response=await fetch(url,{signal:active.signal,redirect:'manual',cache:'no-store',mode:'same-origin'});
        if(active===stream){
            if(response.type==='opaqueredirect'||[401,403].includes(response.status)){
                requireLogin();
            }else if(!response.ok||!response.headers.get('Content-Type')?.startsWith('text/event-stream')){
                throw Error('Stream unavailable · HTTP '+response.status);
            }else if(response.headers.get('X-CoreCI-Dashboard')!=='5'){
                throw Error('Incompatible dashboard · refresh required');
            }else{
                const decoder=new TextDecoder('utf-8',{fatal:true});
                for await(const chunk of response.body){
                    if(stream===active){
                        const before=client.m,state=transport;
                        if(!receive(decoder.decode(chunk,{stream:true}))){
                            replace=true;
                            throw Error(streamError);
                        }
                        replace=replace&&before===client.m&&state===transport;
                        if(before!==client.m||state!==transport){
                            refresh();
                        }
                    }
                }
            }
        }
    }catch(error){
        if(stream===active){
            streamError=error.message;
        }
    }finally{
        if(stream===active){
            suspend('reconnecting');
            reconnectTimer=setTimeout(()=>connect(replace),1500);
            refresh();
        }
    }
}

async function exchange(method,path,payload){
    const options={method,mode:'same-origin',redirect:method==='POST'?'error':'manual',cache:path.startsWith('/api/waves/')?'default':'no-store'};
    if(payload!==undefined){
        options.headers={'Content-Type':'application/json','X-CoreCI-Dashboard':'5'};
        options.body=json(payload);
    }

    const response=await fetch(path,options);
    const type=response.headers.get('Content-Type')||'';
    const body=await response.text();
    const data=type.startsWith('application/json')&&body?parseWire(body):body;

    return {status:response.status,data,login:response.type==='opaqueredirect'||[401,403].includes(response.status),
        policy:response.headers.get('Cache-Control')||'Unknown'};
}

function readPath(path){
    const immutable=path.startsWith('/api/waves/');
    const cache=immutable?historical:client.readCache;
    const key=client.generation+'/'+client.m.run+':'+path;
    let result=cache.get(key);
    if(!result&&!reasonOffline()){
        result={pending:true,path};
        cache.set(key,result);
        const load=result;
        load.ready=exchange('GET',path).then(reply=>{
            if(reply.status===200&&typeof reply.data==='object'&&reply.data!==null){
                if(/^\/api\/(builds|tries|publications|waves|dispatch-changes)\b/.test(path)){
                    validateRows(reply.data,reply.data.keys);
                    for(const [table,parts] of Object.entries(reply.data.keys)){
                        if(json(client.m.keys[table])!==json(parts)){throw Error('Unexpected scope key')}
                    }
                }
            }else{
                delete reply.data;
            }
            Object.assign(load,reply);
        }).catch(()=>{
            load.status=0;
        }).finally(()=>{
            load.pending=false;
            if(cache.get(key)===load){
                apiReads.unshift({path,status:load.status,policy:load.policy});
                apiReads.length=Math.min(8,apiReads.length);
                if(load.login){requireLogin()}
                else{refresh()}
            }
        });
    }

    return result||{status:0};
}

function readHistory(kind,id){
 const path='/api/'+kind+(id==null?'':'/'+id)+(kind==='waves'?'?representation=2':'');
 return readPath(path)
}

function hydrate(kind,id){
 const r=readHistory(kind,id);
 if(!r.data||r.status!==200){return;}
 if(client.details.has(kind+'/'+id)){return r.data;}
 const e=r.data;
 if(!mergeScope(e)){return;}
 const {rows:_,...meta}=e;
 if(meta.expected_canceled_event_id!=null){meta.expected_canceled_event_id=idValue(meta.expected_canceled_event_id);}
 client.details.set(kind+'/'+id,meta);return e
}

function detailFor(kind,id){
 return client.details.get(kind+'/'+id)||hydrate(kind,id)
}

function ensurePage(){
 if(reasonOffline()){return}
 if(page==='home'&&picked){hydrate('builds',picked);}
 if(['build','try','publication'].includes(page)){hydrate(page==='try'?'tries':page+'s',id)}
 if(page==='dispatch'){hydrate('dispatch-changes');}
 const point=page==='point'&&get(client.db,'rollback_points',id);
 const output=page==='output'&&get(client.db,'outputs',id);
 const wave=page==='restore'?Object.values(client.m.waves).find(w=>same(w.restore_id,id)):page==='wave'&&!playback&&client.m.waves[id];
 if(point?.publication_id){hydrate('publications',point.publication_id)}
 if(output){hydrate('tries',output.artifact_attempt_id)}
 if(wave&&!wave.running){hydrate('waves',wave.id)}
}

function attemptDeadline(a,kind){
 const t=client.m.timing_seconds;if(!t||a.settled){return;}
 if(a.completed_at!=null){return kind!=='build'&&!a.outcome?a.completed_at+t.writer_grace:undefined;}
 if(a.claimed_at!=null){return a.claimed_at+t.execution;}
 if(a.dispatched_at!=null){return a.dispatched_at+t.unclaimed}
}

function evaluationTime(i){
 const a=get(client.db,'attempts',i.attempt_id),batch=client.m.timing_seconds?.batch;
 if(i.state!=='built'||i.disposition||a?.completed_at==null||batch==null){return null;}
 return Math.max(a.completed_at+batch,a.retry_at??0)
}

function initiatingActor(x){
 if(!x){return 'Unknown';}
 if(x.changed_by!=='restore'){return esc(x.changed_by)||'Unknown';}
 const w=restoreLookup.get(String(x.restore_id));
 return 'restore · '+(w?.length===1&&w[0].started_by?esc(w[0].started_by):'operator unknown')
}
let restoreLookup=new Map();
