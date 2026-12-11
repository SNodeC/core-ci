"use strict";

const $=id=>document.getElementById(id);
const sortName=new Intl.Collator(undefined,{numeric:true});
const localTimestamp=new Intl.DateTimeFormat("sv-SE",{dateStyle:"short",timeStyle:"long",hourCycle:"h23"});
const browserZone=localTimestamp.resolvedOptions().timeZone;
const localStamp=t=>localTimestamp.format(t*1000);
const fullClock=t=>localStamp(t)+" ("+browserZone+")";
const localDate=t=>localStamp(t).slice(0,19).replace(" ","T");
const missing="not recorded before 2.1.0";
const stages={build_running:"Building",queued_on_github:"Waiting for a GitHub runner",processing:"Building",enrolled:"Waiting",queued:"Queued",waiting:"Waiting",built:"To publish",published:"Published",failed:"Failed",blocked:"Blocked",unsupported:"Unsupported","publication failed":"Publication failed"};
history.scrollRestoration="manual";
let snapshot,rowStore,pageHistory,events,receivedAt,renderFrame,viewSerial=0,loading=false,pointerRow;
let route={page:"",parts:[]};
let rowEpoch=null,detailsLoading=false;
let admissionTag="",selectionAnchor=null,modeHistoryLoaded=false;
const pieces=new Map(),legacyTries=new Map(),publicationPieces=new Map(),expanded=new Set(),selectedFailures=new Map();
const currentTime=()=>snapshot.generated_at+Math.floor((performance.now()-receivedAt)/1000);
const url=(...parts)=>"#/"+parts.map(encodeURIComponent).join("/");
const buildURL=(id,number)=>{
    const selected=number ?? pageHistory?.builds.find(b=>b.id===id)?.tries.at(-1)?.number;
    return selected==null ? url("build",...id.split("/")) : url("build",...id.split("/"),"try",selected);
};
const stateName=state=>stages[state] || state || "Unknown";
const plural=(n,one,many=one+"s")=>n+" "+(n===1 ? one : many);
const timeText=t=>t==null ? missing : fullClock(t);
function duration(value) {
    const seconds=Math.max(0,Math.floor(value)), minutes=Math.floor(seconds/60);
    return minutes>=60 ? Math.floor(minutes/60)+" h "+minutes%60+" m" : minutes+" m "+seconds%60+" s";
}
function element(tag,text,cls) {
    const node=document.createElement(tag);
    if (text!==undefined) { node.textContent=text; }
    if (cls) { node.className=cls; }
    return node;
}
function writeText(node,text) {
    const value=String(text ?? "—");
    if (node.textContent!==value) { node.textContent=value; }
}
function anchor(text,href) {
    const node=element("a",text);
    node.href=href;
    return node;
}
function syncRows(parent,entries,keyOf,create,update) {
    if (!parent.childElementCount && parent.textContent) { parent.textContent=""; }
    const existing=new Map([...parent.children].map(c=>[c.dataset.key,c]));
    let next=parent.firstElementChild;
    for (const [index,entry] of entries.entries()) {
        const key=String(keyOf(entry,index)), node=existing.get(key) || create(entry);
        existing.delete(key);
        node.dataset.key=key;
        if (!node.parentNode) { parent.insertBefore(node,next); }
        else if (node!==next) { parent.moveBefore(node,next); }
        update(node,entry,index);
        next=node.nextElementSibling;
    }
    for (const node of existing.values()) { node.remove(); }
}
function fields(parent,values) {
    syncRows(parent,values,(v,i)=>v.key ?? i,()=>element("span"),(node,v)=>{
        if (v.href) {
            let link=node.firstElementChild;
            if (!link) { link=element("a"); node.replaceChildren(link); }
            writeText(link,v.text); link.href=v.href;
        } else { writeText(node,v.text ?? v); }
        node.className=v.state ? "state "+v.state : "";
        node.title=v.title ?? node.textContent;
    });
}
function record(parent,entries) {
    parent.className="record";
    syncRows(parent,entries,([label])=>label,()=>{
        const row=element("div"); row.append(element("dt"),element("dd")); return row;
    },(row,[label,value])=>{ writeText(row.firstChild,label); fields(row.lastChild,[value ?? missing]); });
}
function table(parent,headers,rows,keyOf,cells) {
    let grid=parent.querySelector(":scope > table");
    if (!grid) {
        parent.replaceChildren(); grid=element("table");
        const head=grid.createTHead().insertRow();
        for (const label of headers) { head.append(element("th",label)); }
        grid.createTBody(); parent.append(grid);
    }
    syncRows(grid.tBodies[0],rows,keyOf,()=>element("tr"),(tr,row)=>{
        syncRows(tr,cells(row),(_,i)=>i,()=>element("td"),(td,value)=>fields(td,Array.isArray(value) ? value : [value ?? "—"]));
    });
}
function section(parent,name,label) {
    if (!parent.childElementCount && parent.textContent) { parent.replaceChildren(); }
    let host=parent.querySelector(":scope > ."+name);
    if (!host) { host=element("section",undefined,name); host.append(element("h3",label),element("div")); parent.append(host); }
    writeText(host.firstChild,label);
    return host.lastChild;
}
function anchored(work) {
    const focused=document.activeElement?.closest("[data-key]"), chosen=focused || pointerRow;
    const prior=chosen?.isConnected ? chosen.getBoundingClientRect().top : null;
    work();
    if (prior!=null && chosen.isConnected) { window.scrollBy(0,chosen.getBoundingClientRect().top-prior); }
}
document.addEventListener("pointermove",event=>{ pointerRow=event.target.closest("[data-key]"); },{passive:true});
function waveLabel(wave) {
    let cause="unknown cause";
    if (wave) {
        if (wave.kind==="retry") { cause="retry by "+(wave.started_by ?? missing); }
        else if (wave.kind==="admission") {
            const release=pageHistory.releases.find(r=>r.release_id===wave.release_id);
            cause="tag "+(release ? "v"+release.version+" · "+release.package : missing);
        } else if (wave.kind==="restore") { cause="restore by "+(wave.started_by ?? missing)+" · "+(wave.restored_to_publication_id ? "publication №"+wave.restored_to_publication_id : wave.restored_to_point ?? missing); }
        else if (wave.kind==="publication repair") { cause="publication repair · publication №"+(wave.publication_id ?? missing); }
        else {
            const targets=[...rowStore.tables.wave_event_targets.values()].filter(r=>r.event_id===wave.id).map(r=>"target "+rowStore.tables.targets.get(r.target_id)?.name);
            const registrations=[...rowStore.tables.wave_event_registrations.values()].filter(r=>r.event_id===wave.id).map(r=>(r.registered ? "registered " : "unregistered ")+rowStore.tables.repositories.get(r.repository_id)?.name);
            cause="catalog or registration change · "+(wave.catalog_commit ?? missing)+[...targets,...registrations].map(t=>" · "+t).join("");
        }
    }
    return cause;
}
function tryLabel(meta) {
    const wave=meta?.event_id && snapshot.waves[String(meta.event_id)];
    const repeats=meta?.parents?.some(id=>pageHistory.directory.get(id)?.document_id===meta.document_id);
    const cause=wave ? waveLabel(wave) : repeats ? "automatic retry" : meta?.parents?.length ? "refresh" : "unknown cause";
    return "Try "+meta.number+" · "+(meta.waves.length ? meta.waves.map(id=>"wave №"+id).join(", ") : "no recorded wave")+" · "+cause;
}
async function loadPiece(id) {
    if (!pieces.has(id)) {
        pieces.set(id,fetch("/api/waves/"+id).then(async response=>{
            if (!response.ok) { throw new Error("Wave №"+id+": "+response.status); }
            const data=await response.json(); return data;
        }).catch(error=>{ pieces.delete(id); throw error; }));
    }
    const data=await pieces.get(id); rowStore.apply(data.rows,true);
    snapshot.waves[String(id)].state_changes=(data.rows.item_state_changes || []).map(([key])=>key[0]);
}
async function loadTry(id) {
    if (!legacyTries.has(id)) {
        legacyTries.set(id,fetch("/api/tries/"+id).then(async response=>{
            if (!response.ok) { throw new Error("Try data: "+response.status); }
            const data=await response.json(); return data;
        }).catch(error=>{ legacyTries.delete(id); throw error; }));
    }
    const data=await legacyTries.get(id); rowStore.apply(data.rows,true);
}
function parseRoute() {
    const [page,...parts]=location.hash.slice(2).split("/").map(decodeURIComponent);
    const known=["repository","release","build","wave","publication"].includes(page);
    let parsed={page:known ? page : "",parts:known ? parts : []};
    if (parsed.page==="publication" && !parts[0]) { parsed.parts=[String(snapshot.publication_ids.at(-1) || "")]; }
    if (parsed.page==="build" && parts[3]!=="try") { parsed.parts=parts.slice(0,3); }
    return parsed;
}
async function navigate(reset=true) {
    const serial=++viewSerial;
    const previous=route;
    route=parseRoute();
    const address=new URL(location.href);
    if (reset && (previous.page!==route.page || previous.parts.join("/")!==route.parts.join("/")) && (route.page!=="wave" || !address.searchParams.has("t"))) { window.scrollTo(0,0); }
    if (route.page!=="wave") { address.search=""; history.replaceState(null,"",address); }
    Timeline.open(route.page==="wave" ? Number(route.parts[0]) : null);
    if (reset) {
        for (const id of ["acts","kpi","attRows","selection-tools","relRows","content","history","dbody","lanes"]) { $(id).replaceChildren(); }
        selectedFailures.clear(); loading=true; render();
    }
    try {
        if (route.page==="wave") {
            const wave=snapshot.waves[route.parts[0]];
            if (wave && !wave.running) { await loadPiece(wave.id); }
        } else if (route.page==="build") {
            const build=pageHistory.builds.find(b=>b.id===route.parts.slice(0,3).join("/"));
            const number=route.parts[3]==="try" ? Number(route.parts[4]) : build?.tries.at(-1)?.number;
            const meta=build?.tries.find(t=>t.number===number);
            if (meta && meta.id!==build.current?.id) {
                await Promise.all(meta.waves.filter(id=>!snapshot.waves[String(id)]?.running).map(loadPiece));
                const origin=snapshot.tries.find(t=>t.document_id===meta.document_id);
                await Promise.all((origin?.waves || []).filter(id=>!snapshot.waves[String(id)]?.running).map(loadPiece));
                if (!origin?.waves.length || !rowStore.tables.attempts.has(meta.id)) { await loadTry(meta.id); }
            }
        } else if (route.page==="publication") {
            const id=Number(route.parts[0]);
            if (id && !rowStore.tables.publications.get(id)?.status && !publicationPieces.has(id)) {
                const response=await fetch("/api/publications/"+id);
                if (!response.ok) { throw new Error("Publication №"+id+": "+response.status); }
                const data=await response.json(); rowStore.apply(data.rows,true); publicationPieces.set(id,true);
            }
        }
        if (serial===viewSerial) { projectRows(); loading=false; render(); if ($("dd").open) { loadDetails(); } }
    } catch (error) { if (serial===viewSerial) { loading=false; writeText($("toast"),error.message); render(); } }
}
async function action(name,body) {
    try {
        const response=await fetch("/api/"+name,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        writeText($("toast"),(await response.json()).message);
    } catch { writeText($("toast"),"Connection lost while submitting the action"); }
}
function actions(parent,entries) {
    syncRows(parent,entries,e=>e.key,()=>{
        const row=element("span",undefined,"action"); row.append(element("button"),element("span")); return row;
    },(row,e)=>{
        const button=row.querySelector("button");
        if (e.input && !row.querySelector("input")) {
            const label=element("label","Stable tag "), input=element("input"); input.id="admit-tag"; input.placeholder="v1.2.3";
            input.value=admissionTag; input.oninput=()=>{ admissionTag=input.value; render(); }; label.append(input); row.prepend(label);
        }
        writeText(button,e.text); button.disabled=Boolean(e.reason); button.title=e.reason || e.text;
        button.onclick=e.run; button.setAttribute("aria-description",e.reason || e.text); writeText(row.lastChild,e.reason || "");
    });
}
function buildActions(build,meta) {
    const current=build.tries.at(-1)?.id===meta?.id, paused=Timeline.playback();
    const unavailable=build.stage==="published" ? "Build is already published" : !build.current ? "No try has been recorded" :
        build.current.outcome==="built" ? "This try built successfully · "+(build.reason || stateName(build.stage)) :
        ["processing","build_running","queued_on_github"].includes(build.stage) ? "The current try is unfinished" :
        build.reason || stateName(build.stage);
    const retryReason=paused ? "Playback cursor is not at the present" : !current ? "A newer try is current" :
        !build.actions.includes("retry") ? unavailable : "";
    const ack=build.changes.at(-1)?.acknowledgement;
    const ackReason=paused ? "Playback cursor is not at the present" : !current ? "A newer try is current" : ack ?
        "Acknowledged "+timeText(ack.acknowledged_at)+" by "+(ack.acknowledged_by ?? missing) :
        !build.actions.includes("acknowledge") ? build.superseded_by ? "Superseded by "+build.superseded_by : "No unacknowledged failure" : "";
    return [{key:"retry",text:"Retry",reason:retryReason,run:()=>action("retry",{item:build.id,request:build.current?.request,attempt:build.current?.number})},
        {key:"rebuild",text:"Rebuild",reason:paused ? "Playback cursor is not at the present" : !current ? "A newer try is current" :
            !build.actions.includes("rebuild") ? build.stage==="published" ? "Target is not currently supported" : "Only a published build can be rebuilt" : "",
            run:()=>action("rebuild",{item:build.id,request:build.current?.request,attempt:build.current?.number})},
        {key:"acknowledge",text:"Acknowledge",reason:ackReason,run:()=>action("acknowledge",{item:build.id,state_change:build.changes.at(-1)?.id})}];
}
function stateAt(attempt,time,scoped) {
    let state="Not started";
    if (attempt && attempt.dispatched_at<=time) {
        state=attempt.completed_at!=null && attempt.completed_at<=time ? stateName(attempt.outcome || (attempt.run_state==="superseded" ? "Superseded" : "failed")) :
            attempt.claimed_at!=null && attempt.claimed_at<=time ? attempt.kind==="publish" ? "Publishing" : attempt.kind==="restore" ? "Restoring" : "Building" : "Waiting for a GitHub runner";
    }
    if (state==="To publish" && attempt) {
        if (scoped) {
            const last=scoped.filter(c=>c.attempt_id===attempt.id && c.at<=time && ["built","published","failed"].includes(c.state)).at(-1);
            if (last) { state=stateName(last.disposition || last.state); }
        } else {
            const outputs=[...rowStore.tables.outputs.values()].filter(o=>o.artifact_attempt_id===attempt.id);
            const changes=[...rowStore.tables.availability_changes.values()].filter(c=>outputs.some(o=>o.id===c.output_id) && c.at<=time).sort((a,b)=>a.id-b.id);
            if (changes.at(-1)?.available) { state="Published"; }
        }
    }
    return state;
}
function pipeline(parent,builds) {
    const counts=new Map(["published","built","build_running","queued_on_github","queued","waiting","enrolled","blocked","failed","publication failed","unsupported"].map(s=>[s,0]));
    for (const b of builds) { if (counts.has(b.stage)) { counts.set(b.stage,counts.get(b.stage)+1); } }
    parent.className="pipeline";
    parent.setAttribute("role","img");
    parent.setAttribute("aria-label",[...counts].map(([s,n])=>plural(n,stateName(s).toLowerCase(),stateName(s).toLowerCase())).join(" · "));
    parent.title=parent.getAttribute("aria-label");
    syncRows(parent,[...counts].filter(([,n])=>n),([state])=>state,()=>element("i"),(node,[state,count])=>{ node.className=state; node.style.flexGrow=count; });
}
function links(parent,builds) {
    syncRows(parent,builds,b=>b.id,()=>element("div",undefined,"relation"),(row,b)=>fields(row,[{text:b.id,href:buildURL(b.id)},
        {text:stateName(b.stage),state:b.stage}]));
}
function matrix(parent,builds) {
    const targets=pageHistory.targets.filter(t=>builds.some(b=>b.target_id===t.id));
    const versions=[...new Set(builds.map(b=>b.release))].sort((a,b)=>sortName.compare(b,a));
    const columns=Math.max(1,Math.floor((parent.clientWidth-130)/20));
    const chunks=[];
    for (let i=0;i<targets.length;i+=columns) { chunks.push(targets.slice(i,i+columns)); }
    syncRows(parent,chunks,chunk=>chunk[0].id,()=>element("div",undefined,"matrix-chunk"),(host,chunk)=>{
        let grid=host.firstChild;
        if (!grid) { grid=element("table",undefined,"matrix"); grid.createTHead(); grid.createTBody(); host.append(grid); }
        syncRows(grid.tHead,[null],()=>"head",()=>element("tr"),(tr)=>{
            syncRows(tr,[null,...chunk],t=>t?.id || "version",()=>element("th"),(th,t)=>{ writeText(th,t?.name || "Version"); th.title=t?.name || "Version"; });
        });
        syncRows(grid.tBodies[0],versions,r=>r,()=>element("tr"),(tr,release)=>{
            syncRows(tr,[null,...chunk],t=>t?.id || "version",()=>element("td"),(td,t)=>{
                if (!t) { fields(td,[{text:release,href:url("release",...release.split("/"))}]); }
                else {
                    const b=builds.find(b=>b.release===release && b.target_id===t.id);
                    if (b) {
                        let link=td.querySelector("a");
                        if (!link) { link=anchor("",buildURL(b.id)); td.replaceChildren(link); }
                        link.href=buildURL(b.id); link.className="cell "+b.stage; link.title=b.id+" · "+stateName(b.stage);
                        link.setAttribute("aria-label",link.title); writeText(link,b.acknowledged ? "✓" : b.stage==="unsupported" ? "–" : "");
                    } else { writeText(td,"—"); }
                }
            });
        });
    });
}
function overview(parent,builds) {
    syncRows(parent,pageHistory.repositories,r=>r.id,()=>{
        const host=element("section",undefined,"repository");
        const row=element("div",undefined,"repository-summary"); row.append(element("button"),element("a"),element("span"),element("div"));
        host.append(row,element("div",undefined,"versions")); return host;
    },(host,repo)=>{
        const own=builds.filter(b=>b.repo===repo.name), row=host.firstChild, open=expanded.has(repo.id);
        writeText(row.children[0],open ? "−" : "+"); row.children[0].setAttribute("aria-expanded",String(open));
        row.children[0].title=(open ? "Collapse " : "Expand ")+repo.name;
        row.children[0].onclick=()=>{ if (open) { expanded.delete(repo.id); } else { expanded.add(repo.id); } render(); };
        writeText(row.children[1],repo.declaration?.title || repo.name); row.children[1].href=url("repository",repo.name);
        const versions=[...new Set(own.map(b=>b.release))].sort((a,b)=>sortName.compare(b,a));
        writeText(row.children[2],plural(versions.length,"version")); pipeline(row.children[3],own);
        host.lastChild.hidden=!open;
        syncRows(host.lastChild,open ? versions : [],v=>v,()=>{
            const row=element("div",undefined,"version-summary"); row.append(element("a"),element("span"),element("div")); return row;
        },(node,release)=>{
            const members=own.filter(b=>b.release===release);
            writeText(node.firstChild,release); node.firstChild.href=url("release",...release.split("/"));
            writeText(node.children[1],plural(members.length,"target")); pipeline(node.lastChild,members);
        });
    });
}
function tries(parent,build) {
    const number=route.parts[3]==="try" ? Number(route.parts[4]) : build.tries.at(-1)?.number;
    const meta=build.tries.find(t=>t.number===number), attempt=meta && pageHistory.attempts.get(meta.id);
    const tabs=section(parent,"try-tabs","Tries"); tabs.setAttribute("role","tablist");
    syncRows(tabs,build.tries,t=>t.id,t=>anchor("",buildURL(build.id,t.number)),(node,t)=>{
        writeText(node,tryLabel(t)); node.setAttribute("role","tab"); node.setAttribute("aria-selected",String(t.id===meta?.id));
    });
    const details=section(parent,"try-content",meta ? "Try "+meta.number : "No try recorded");
    record(details,[["State",stateAt(attempt,currentTime())],["Cause",meta ? tryLabel(meta) : "unknown cause"],
        ["Dispatched",timeText(attempt?.dispatched_at)],["Claimed",attempt?.claimed_at==null ? "Not claimed" : timeText(attempt.claimed_at)],["Completed",attempt?.completed_at==null ? "Not completed" : timeText(attempt.completed_at)],
        ["GitHub run",attempt?.run ? {text:String(attempt.run_id),href:attempt.run} : missing],["Reason",attempt?.reason || "—"]]);
    const frozen=section(parent,"frozen-inputs","Frozen inputs");
    syncRows(frozen,attempt?.bound || [],b=>b.output_id,()=>element("div"),(node,b)=>fields(node,[
        {text:b.producer || missing,href:b.producer ? buildURL(b.producer) : null}," · revision "+(b.revision ?? missing)]));
    if (!attempt?.bound.length) { writeText(frozen,"None recorded"); }
}
function waveTree(parent,wave) {
    const time=Timeline.time(), members=(snapshot.tries || []).filter(t=>t.waves.includes(wave.id));
    const states=wave.state_changes.map(id=>rowStore.tables.item_state_changes.get(id)).filter(Boolean);
    const ids=new Set(members.map(t=>t.id)), children=new Map();
    const publishedBy=new Map();
    for (const change of rowStore.tables.availability_changes.values()) {
        const producer=rowStore.tables.outputs.get(change.output_id)?.artifact_attempt_id;
        if (producer && change.available && change.publication_id && change.attempt_id && (!publishedBy.has(producer) || publishedBy.get(producer).id>change.id)) { publishedBy.set(producer,change); }
    }
    const presentation=new Map(members.map(meta=>[meta.id,meta.kind==="publish" ? [...meta.parents,...(meta.publishes || [])] : meta.parents.map(id=>{
        const publisher=publishedBy.get(id)?.attempt_id;
        return publisher && ids.has(publisher) && publisher!==meta.id ? publisher : id;
    })]));
    for (const meta of members) {
        const parents=[...new Set(presentation.get(meta.id).filter(id=>ids.has(id)))];
        for (const parent of parents.length ? parents : [0]) {
            if (!children.has(parent)) { children.set(parent,[]); }
            children.get(parent).push(meta);
        }
    }
    function draw(host,parent) {
        syncRows(host,children.get(parent) || [],m=>m.id,()=>{
            const node=element("li"); node.append(element("div"),element("ul")); return node;
        },(node,meta)=>{
            const b=pageHistory.builds.find(b=>b.item_id===meta.item_id), a=pageHistory.attempts.get(meta.id);
            const pub=!b && pageHistory.publications.find(p=>p.document_id===a?.document_id);
            const identity=b?.id || (pub ? "Publication №"+pub.id : a?.request || missing);
            fields(node.firstChild,[{text:identity,href:b ? buildURL(b.id,meta.number) : pub ? url("publication",pub.id) : null},
                " · Try "+meta.number+" · "+stateAt(a,time,states),b ? " · subwave" : " · writer"]);
            const primary=presentation.get(meta.id).find(id=>ids.has(id)) || 0;
            if (parent===primary) { draw(node.lastChild,meta.id); }
            else { node.lastChild.replaceChildren(); node.firstChild.append(element("span"," · shared try")); }

        });
    }
    if (!parent.childElementCount && parent.textContent) { parent.replaceChildren(); }
    let tree=parent.querySelector("ul");
    if (!tree) { tree=element("ul",undefined,"cause-tree"); parent.append(tree); }
    draw(tree,0);
    table(section(parent,"retry-waves","Retry waves"),["Wave","Cause"],pageHistory.waves.filter(w=>members.some(a=>a.id===w.repeated_attempt_id)),w=>w.id,w=>[
        {text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w)]);
}
function publication(parent,pub) {
    table(section(parent,"published-builds","Published builds"),["Build","State","Reason"],pub?.plan || [],r=>r.position,r=>[
        r.build ? {text:r.build.id,href:buildURL(r.build.id)} : missing,r.result || pub?.status || "Waiting",[r.failure,r.reason].filter(Boolean).join(" · ") || "—"]);
    table(section(parent,"restores","Restores"),["Restore","State","Reason"],[...rowStore.tables.restores.values()].filter(r=>rowStore.tables.rollback_points.get(r.point_id)?.publication_id===pub?.id),r=>r.id,r=>["№"+r.id,r.status,r.reason || "—"]);
}
function attention(builds) {
    const failures=builds.filter(b=>b.attention), groups=new Map();
    for (const [id,state] of selectedFailures) {
        if (!failures.some(b=>b.item_id===id && b.changes.at(-1)?.id===state)) { selectedFailures.delete(id); }
    }
    for (const b of failures) {
        let root=b;
        const seen=new Set();
        while (root.stage==="blocked" && root.blocker && !seen.has(root.item_id)) {
            seen.add(root.item_id);
            const parent=pageHistory.builds.find(p=>p.id===root.blocker);
            if (parent && ["failed","blocked"].includes(parent.stage) && !seen.has(parent.item_id)) { root=parent; }
            else { seen.add(root.item_id); }
        }
        const subject=root.changes.at(-1)?.blocking_subject;
        const key=root.stage==="failed" ? "build/"+root.item_id : root.reason+"/"+JSON.stringify(subject);
        if (!groups.has(key)) { groups.set(key,{key,root,members:[]}); }
        groups.get(key).members.push(b);
    }
    const entries=[...groups.values()], ordered=entries.flatMap(g=>g.members);
    const choose=(b,event,checkbox=false)=>{
        const toggle=event.ctrlKey || event.metaKey || checkbox;
        if (event.shiftKey && selectionAnchor!=null) {
            const first=ordered.findIndex(b=>b.item_id===selectionAnchor), last=ordered.indexOf(b);
            if (!event.ctrlKey && !event.metaKey) { selectedFailures.clear(); }
            for (const member of ordered.slice(Math.min(first,last),Math.max(first,last)+1)) { selectedFailures.set(member.item_id,member.changes.at(-1).id); }
        } else {
            const had=selectedFailures.has(b.item_id);
            if (!toggle) { selectedFailures.clear(); }
            if (toggle && had) { selectedFailures.delete(b.item_id); }
            else { selectedFailures.set(b.item_id,b.changes.at(-1).id); }
            selectionAnchor=b.item_id;
        }
        render();
    };
    syncRows($("attRows"),entries,g=>g.key,()=>{
        const group=element("section",undefined,"failure-group"), header=element("div",undefined,"failure");
        const input=element("input"); input.type="checkbox"; header.append(input,element("div")); group.append(header,element("div")); return group;
    },(group,g)=>{
        const input=group.firstChild.firstChild, selected=g.members.filter(b=>selectedFailures.has(b.item_id)).length;
        input.checked=selected===g.members.length; input.indeterminate=selected>0 && selected<g.members.length;
        input.disabled=Timeline.playback(); input.title=input.disabled ? "Playback cursor is not at the present" : "Select root group";
        input.setAttribute("aria-label",input.title);
        input.onclick=()=>{
            for (const b of g.members) { if (input.checked) { selectedFailures.set(b.item_id,b.changes.at(-1).id); } else { selectedFailures.delete(b.item_id); } }
            render();
        };
        fields(group.firstChild.lastChild,[{text:g.root.id,href:buildURL(g.root.id)}," · "+(g.root.reason || stateName(g.root.stage))]);
        syncRows(group.lastChild,g.members,b=>b.item_id,()=>{
            const row=element("div",undefined,"failure"); const input=element("input"); input.type="checkbox";
            row.append(input,element("div"),element("div",undefined,"acts")); return row;
        },(row,b)=>{
            const input=row.firstChild; input.checked=selectedFailures.has(b.item_id); input.disabled=Timeline.playback();
            input.title=input.disabled ? "Playback cursor is not at the present" : "Select "+b.id; input.setAttribute("aria-label",input.title);
            input.onclick=event=>{ event.stopPropagation(); choose(b,event,true); };
            row.onclick=event=>{ if (!event.target.closest("a,button,input")) { choose(b,event); } };
            fields(row.children[1],[{text:b.id,href:buildURL(b.id)}," · "+stateName(b.stage)]);
            actions(row.lastChild,buildActions(b,b.displayTry || b.tries.at(-1)).filter(a=>a.key!=="rebuild" && (b.stage==="failed" || a.key==="acknowledge")));
        });
    });
    if (!entries.length) { writeText($("attRows"),"No unacknowledged failure"); }
    const reason=Timeline.playback() ? "Playback cursor is not at the present" : "";
    actions($("selection-tools"),entries.length ? [
        {key:"select",text:"Select all",reason,run:()=>{ for (const b of failures) { selectedFailures.set(b.item_id,b.changes.at(-1).id); } render(); }},
        {key:"none",text:"None",reason,run:()=>{ selectedFailures.clear(); render(); }},
        {key:"ack",text:"Acknowledge selected ("+selectedFailures.size+")",reason:reason || (!selectedFailures.size ? "No failure selected" : ""),
            run:()=>action("acknowledge",{items:[...selectedFailures].map(([id,state_change])=>({item:pageHistory.builds.find(b=>b.item_id===id).id,state_change}))})}
    ] : []);
}
function timingFacts(build,attempt) {
    const now=currentTime(), previous=snapshot.last_build_seconds?.[build.package+"/"+build.target];
    const queued=pageHistory.builds.filter(b=>b.stage==="queued").sort((a,b)=>a.release_id-b.release_id || a.item_id-b.item_id);
    const known=pageHistory.slots.filter(a=>a.kind==="build" && a.claimed_at && snapshot.last_build_seconds?.[a.build?.package+"/"+a.build?.target]!=null);
    const finish=Math.min(...known.map(a=>a.claimed_at+snapshot.last_build_seconds[a.build.package+"/"+a.build.target]).filter(t=>t>now));
    let next=build.reason || stateName(build.stage);
    if (build.stage==="waiting") { next=build.blocker ? "Waits for "+build.blocker : "Waits for a dependency"; }
    else if (build.stage==="queued") {
        next="Queue position "+(queued.indexOf(build)+1)+(snapshot.paused ? " · dispatch paused" : Number.isFinite(finish) ? " · next slot in ~"+duration(finish-now) :
            known.length===pageHistory.slots.filter(a=>a.kind==="build").length && known.length ? " · next slot any moment" : "");
    } else if (build.stage==="built") { next="Awaiting publication"; }
    else if (build.stage==="build_running") { next=previous==null ? "Running · no recorded estimate" : "Running · estimated remaining "+duration(Math.max(0,attempt?.claimed_at+previous-now)); }
    const historical=attempt && attempt.try!==build.tries.at(-1)?.number;
    return [["State",historical ? attempt.outcome==="built" ? "Built" : stateName(attempt.outcome || attempt.run_state) : stateName(build.stage)],
        ["Next",historical ? "This try is final" : next],...Object.entries(attempt?.timings || {}).map(([name,value])=>[name,duration(value)]),
        ["Runner wait",attempt?.claimed_at!=null ? duration(attempt.claimed_at-attempt.dispatched_at) : attempt?.completed_at ? "No accepted claim" : attempt?.dispatched_at ? "Waiting · "+duration(now-attempt.dispatched_at) : "No try recorded"]];
}
function targets(parent,builds) {
    const groups=new Map();
    for (const b of builds) {
        const env=rowStore.tables.targets.get(b.target_id).environment || {}, key=(env.distribution_label || env.distribution || b.target)+" "+(env.release || "");
        if (!groups.has(key)) { groups.set(key,[]); } groups.get(key).push(b);
    }
    syncRows(parent,[...groups],([label])=>label,()=>{
        const group=element("section"); group.append(element("h3"),element("div")); return group;
    },(node,[label,members])=>{
        writeText(node.firstChild,label);
        table(node.lastChild,["Target","State"],members,b=>b.item_id,b=>[{text:b.architecture+" · "+b.target,href:buildURL(b.id)},stateName(b.stage)+(b.acknowledged ? " · acknowledged" : "")]);
    });
}
function render() {
    if (snapshot) { writeText($("hclock")," · "+localStamp(currentTime()).slice(11,19)+" "+browserZone); }
    if (snapshot) {
        const page=route.page, parts=route.parts, build=pageHistory.builds.find(b=>b.id===parts.slice(0,3).join("/"));
        const release=pageHistory.releases.find(r=>r.id===parts.slice(0,2).join("/")), wave=pageHistory.waves.find(w=>String(w.id)===parts[0]);
        const pub=pageHistory.publications.find(p=>String(p.id)===parts[0]);
        const title=page==="repository" ? parts[0] : page==="release" ? parts.slice(0,2).join("/") : page==="build" ? build?.id || "Build unavailable" :
            page==="wave" ? "Wave №"+parts[0] : page==="publication" ? "Publication №"+parts[0] : "Overview";
        if (loading) {
            anchored(()=>{
                writeText($("hlText"),title); writeText($("hlRest"),"Loading"); document.title=title+" · core-ci";
                fields($("crumb"),[{text:"Overview",href:url()},...(page ? [{text:title}] : [])]);
                for (const id of ["acts","kpi","attRows","relRows","content","history","dbody"]) { writeText($(id),"Loading "+title+"…"); }
                $("lanes-section").hidden=Boolean(page && page!=="wave"); writeText($("lanes"),"Loading runners…");
            });
            $("timeline").hidden=true;
        } else {
            let own=pageHistory.builds.filter(b=>!page || (page==="repository" && b.repo===parts[0]) ||
                (page==="release" && b.release===parts.slice(0,2).join("/")) || (page==="build" && b===build) ||
                (page==="wave" && wave?.items.includes(b.item_id)) || (page==="publication" && pub?.plan.some(p=>p.build===b)));
            if (page==="publication" && pub) {
                own=own.map(b=>{
                    const result=pub.plan.find(r=>r.build===b);
                    return {...b,stage:result.result==="published" ? "published" : pub.status==="failed" ? "publication failed" : "built",
                        attention:pub.status==="failed" && b.attention && b.current?.id===result.attempt_id,reason:result.reason || pub.reason || ""};
                });
            }
            if (page==="wave" && wave) {
                own=own.map(b=>{
                    const a=b.attempts.filter(a=>wave.attempts.includes(a.id) && a.dispatched_at<=Timeline.time()).at(-1);
                    const changes=b.changes.filter(c=>wave.state_changes.includes(c.id) && c.at<=Timeline.time()).map(c=>({...c,acknowledgement:(!Timeline.playback() || c.acknowledgement?.acknowledged_at<=Timeline.time()) ? c.acknowledgement : null}));
                    const phase=stateAt(a,Timeline.time(),changes), last=changes.at(-1);
                    const attemptStage=a ? ({Published:"published",Building:"build_running",Failed:"failed","To publish":"built","Publication failed":"publication failed","Waiting for a GitHub runner":"queued_on_github"})[phase] || "unknown" : "unknown";
                    const stage=last && last.state!=="processing" ? last.disposition || last.state : attemptStage;
                    return {...b,stage,changes,reason:last?.reason || "",blocker:pageHistory.builds.find(p=>p.item_id===last?.blocker_id)?.id,
                        displayTry:b.tries.find(t=>t.id===a?.id),attention:["failed","blocked","publication failed"].includes(stage) && !last?.acknowledgement};
                });
            }
            const relevantWaves=pageHistory.waves.filter(w=>!page || (page==="wave" ? w.id===wave?.id : page==="repository" ?
                w.repositories.includes(pageHistory.repositories.find(r=>r.name===parts[0])?.id) : (page==="release" && w.release_id===release?.release_id) || w.items.some(id=>own.some(b=>b.item_id===id))))
                .sort((a,b)=>Number(b.running)-Number(a.running) || (b.at || 0)-(a.at || 0) || b.id-a.id);
            const failures=own.filter(b=>b.attention);
            anchored(()=>{
                writeText($("hlText"),title); document.title=title+" · core-ci";
                writeText($("hlRest"),page==="wave" && Timeline.playback() ? "Playback · "+localStamp(Timeline.time()) : page==="wave" ? wave?.running ? "Running" : "Settled" : "Live");
                fields($("crumb"),[{text:"Overview",href:url()},...(page ? [{text:title}] : [])]);
                let commands=[];
                if (!page) {
                    const reason=Timeline.playback() ? "Playback cursor is not at the present" : !snapshot.discovery_ready ? "Repository discovery is not ready" : "";
                    commands=[{key:"pause",text:snapshot.paused ? "Resume" : "Pause",reason:reason || (snapshot.paused && [...rowStore.tables.restores.values()].some(r=>["waiting","active"].includes(r.status)) ? "A restore is pending" : ""),run:()=>action("dispatch-paused",{paused:!snapshot.paused})},
                        {key:"reconcile",text:"Reconcile",reason,run:()=>action("reconcile",{})}];
                } else if (page==="repository") {
                    commands=[{key:"admit",text:"Admit tag",input:true,reason:!snapshot.discovery_ready ? "Repository discovery is not ready" :
                        !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(admissionTag) ? "Enter a stable vA.B.C tag" : "",run:()=>action("admit-tag",{repo:parts[0],tag:admissionTag})}];
                } else if (page==="build" && build) { commands=buildActions(build,build.tries.find(t=>t.number===(parts[3]==="try" ? Number(parts[4]) : build.tries.at(-1)?.number))); }
                if (page==="publication") {
                    const points=(snapshot.retained_points || []).map(id=>rowStore.tables.rollback_points.get(id)).filter(Boolean);
                    const writerBusy=pageHistory.slots.some(s=>s.kind!=="build") || pageHistory.publications.some(p=>["active","retry"].includes(p.status)) || [...rowStore.tables.restores.values()].some(r=>r.status==="active");
                    commands=[{key:"retry",text:"Retry publication",reason:pub?.status!=="failed" ? "Publication is not failed" : writerBusy ? "Writer is busy" : "",
                        run:()=>action("retry",{publication:rowStore.tables.documents.get(pub.document_id)?.operation})},
                        ...points.map(point=>({key:"restore-"+point.id,text:"Restore "+(point.publication_id ? "publication №"+point.publication_id : point.name),
                        reason:pageHistory.publications.some(p=>["active","retry"].includes(p.status) && p.rotate_point===point.id) ? "Rotation in progress" : "",run:()=>action("restore",{target:point.name})}))];
                }
                actions($("acts"),commands);
                fields($("kpi"),page==="build" && build ? timingFacts(build,build.attempts.find(a=>a.try===(parts[3]==="try" ? Number(parts[4]) : build.tries.at(-1)?.number))).map(([label,value])=>({text:label+": "+value})) : [{text:plural(own.length,"build")},{text:plural(own.filter(b=>b.stage==="published").length,"published build")},
                    {text:plural(failures.length,"unacknowledged failure")},...(!page || page==="wave" ? [{text:"Slots "+pageHistory.slots.length+"/"+snapshot.capacity}] : [])]);
                attention(own);
                const ownIds=new Set(own.map(b=>b.item_id)), related=new Set();
                for (const edge of rowStore.tables.edges.values()) {
                    if (ownIds.has(edge.consumer_id) && !ownIds.has(edge.producer_id)) { related.add(edge.producer_id); }
                    if (ownIds.has(edge.producer_id) && !ownIds.has(edge.consumer_id)) { related.add(edge.consumer_id); }
                }
                links($("relRows"),pageHistory.builds.filter(b=>related.has(b.item_id)));
                if (!related.size) { writeText($("relRows"),"No related build outside this entity"); }
                writeText($("content-title"),({repository:"Versions by targets",release:"Targets",build:"Tries",wave:"Cause tree",publication:"Published builds"})[page] || "Repositories");
                if (page==="repository") { matrix($("content"),own); }
                else if (page==="release") { targets($("content"),own); }
                else if (page==="build" && build) { tries($("content"),build); }
                else if (page==="wave" && wave) { waveTree($("content"),wave); }
                else if (page==="publication") { publication($("content"),pub); }
                else if (!page) { overview($("content"),own); }
                else { writeText($("content"),"Entity unavailable"); }
                if (page==="build" && build) {
                    table($("history"),["Try","Cause"],build.tries,t=>t.id,t=>[{text:"Try "+t.number,href:buildURL(build.id,t.number)},tryLabel(t)]);
                } else if (page==="publication") {
                    table($("history"),["Publication"],(snapshot.publication_ids || []).filter(id=>id!==pub?.id).toReversed(),id=>id,id=>[{text:"Publication №"+id,href:url("publication",id)}]);
                } else {
                    table($("history"),["Wave","Cause","State"],relevantWaves,w=>w.id,w=>[{text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w),w.running ? "Running" : "Settled"]);
                }
                const ack=build?.changes.at(-1)?.acknowledgement;
                const repeated=wave?.repeated_attempt_id && pageHistory.directory.get(wave.repeated_attempt_id);
                const repeatedBuild=repeated && pageHistory.builds.find(b=>b.item_id===repeated.item_id);
                const facts=page==="wave" ? [["Cause",wave?.publication_id ? {text:waveLabel(wave),href:url("publication",wave.publication_id)} : waveLabel(wave)],["Started",timeText(wave?.at)],["Last attempt",timeText(wave?.last)],
                    ...(wave?.repeated_attempt_id ? [["Repeated try",repeatedBuild ? {text:repeatedBuild.id+" · Try "+repeated.number,href:buildURL(repeatedBuild.id,repeated.number)} : "Attempt №"+wave.repeated_attempt_id]] : [])] :
                    page==="build" ? [["Identity",build?.identity],["Current try",build?.tries.at(-1)?.number],["Acknowledgement",ack ? timeText(ack.acknowledged_at)+" · "+(ack.acknowledged_by ?? missing) : "Not acknowledged"],
                        ...Object.entries(build?.attempts.find(a=>a.try===(parts[3]==="try" ? Number(parts[4]) : build.tries.at(-1)?.number))?.timings || {}).map(([name,value])=>[name,duration(value)])] :
                    page==="release" ? [["Source commit",release?.source_commit],["Admitted",timeText(release?.admitted_at)],["Admitted by",release?.admitted_by]] :
                    page==="repository" ? [["Repository",parts[0]],["Branch",pageHistory.repositories.find(r=>r.name===parts[0])?.branch],["Pinned declaration",pageHistory.repositories.find(r=>r.name===parts[0])?.ci_commit]] :
                    page==="publication" ? [["State",pub?.status],["Commit",pub?.resulting_commit],["Settled",timeText(pub?.settled_at)]] :
                    [["Dispatch",snapshot.paused ? "Paused" : "Enabled"],["Changed",timeText(pageHistory.dispatch?.changed_at)],["Operator",pageHistory.dispatch?.changed_by]];
                record(section($("dbody"),"entity-record","Recorded facts"),facts);
                if (!page && modeHistoryLoaded) {
                    table(section($("dbody"),"dispatch-history","Dispatch history"),["Changed","Operator","State"],
                        [...rowStore.tables.dispatch_changes.values()].sort((a,b)=>b.id-a.id),r=>r.id,r=>[timeText(r.changed_at),r.changed_by ?? missing,r.paused ? "Paused" : "Enabled"]);
                }
                if (page==="build" && build && $("dd").open) {
                    const number=parts[3]==="try" ? Number(parts[4]) : build.tries.at(-1)?.number;
                    const meta=build.tries.find(t=>t.number===number), attempt=meta && pageHistory.attempts.get(meta.id);
                    const artifacts=[...rowStore.tables.artifact_splits.values()].filter(r=>r.attempt_id===meta?.id);
                    const outputs=new Set([...rowStore.tables.outputs.values()].filter(r=>r.artifact_attempt_id===meta?.id).map(r=>r.id));
                    const inventory=[...rowStore.tables.inventory.values()].filter(r=>outputs.has(r.output_id));
                    table(section($("dbody"),"artifacts","Build artifacts"),["Name","Version","Architecture","SHA-256"],artifacts,r=>r.id,r=>[r.name,r.version,r.arch,r.sha256]);
                    table(section($("dbody"),"inventory","Published files"),["Path","Served SHA-256"],inventory,r=>r.id,r=>[r.path,r.served_sha256]);
                    if (attempt?.outcome==="built" && !artifacts.length) { writeText($("dsum"),"Loading build artifacts…"); } else { writeText($("dsum"),""); }
                }
                $("lanes-section").hidden=Boolean(page && page!=="wave");
                const slots=page==="wave" ? [...pageHistory.attempts.values()].filter(a=>wave?.attempts.includes(a.id) && a.dispatched_at<=Timeline.time() && (a.completed_at==null || a.completed_at>Timeline.time())).map(a=>({...a,since:a.claimed_at ?? a.dispatched_at,build:pageHistory.builds.find(b=>b.attempts.some(t=>t.id===a.id))})) : pageHistory.slots;
                syncRows($("lanes"),slots,a=>a.id,()=>element("div",undefined,"lane"),(node,a)=>fields(node,[a.build ? {text:a.build.id,href:buildURL(a.build.id)} : a.kind,
                    " · "+stateAt(a,currentTime())+" · "+duration(currentTime()-a.since)]));
                if (!slots.length) { writeText($("lanes"),"No runner in use"); }
            });
            Timeline.draw();
        }
    }
}
function projectRows() { pageHistory=rowStore.history(snapshot); }
function setConnection(text) { writeText($("connection"),text); }
function receive(event) {
    const data=JSON.parse(event.data), initial=event.type==="snapshot", first=!snapshot;
    if (!initial && (!snapshot || event.lastEventId!==snapshot.run+":"+data.version || data.version!==snapshot.version+1)) { connect(); }
    else {
        receivedAt=performance.now();
        const {rows,keys,actions,...metadata}=data;
        if (initial) {
            rowStore=new DashboardRows(data); snapshot={...metadata,actions:actions || {}};
            if (first || snapshot.run!==rowEpoch) { pieces.clear(); legacyTries.clear(); publicationPieces.clear(); }
            rowEpoch=snapshot.run; modeHistoryLoaded=false;
            writeText($("daemon-version"),snapshot.daemon_version); writeText($("session"),snapshot.email);
            writeText($("online"),timeText(snapshot.daemon_started_at));
        } else {
            rowStore.apply(rows);
            const {waves,tries,publication_ids,last_build_seconds,output_waves,...rest}=metadata;
            Object.assign(snapshot,rest); Object.assign(snapshot.actions,actions);
            for (const [id,wave] of Object.entries(waves || {})) { snapshot.waves[id]={...snapshot.waves[id],...wave}; }
            Object.assign(snapshot.output_waves,output_waves);
            Object.assign(snapshot.last_build_seconds,last_build_seconds);
            if (tries) { snapshot.tries.push(...tries); }
            if (publication_ids) { snapshot.publication_ids.push(...publication_ids); }
        }
        setConnection(snapshot.load_error ? "Error · "+snapshot.load_error : snapshot.discovery_ready ? "Live" : "Recovering");
        projectRows();
        if (initial) { navigate(first); }
        else if (!renderFrame) { renderFrame=requestAnimationFrame(()=>{ renderFrame=0; render(); }); }
    }
}
function connect(resume) {
    setConnection(events ? "Reconnecting…" : "Connecting"); events?.close();
    events=new EventSource("/events"+(resume ? "?resume="+encodeURIComponent(resume) : ""));
    events.addEventListener("snapshot",receive); events.addEventListener("patch",receive);
    events.addEventListener("caught-up",event=>{ if (JSON.parse(event.data)===snapshot?.run+":"+snapshot?.version) { setConnection("Live"); } });
    events.onerror=()=>setConnection(events.readyState===EventSource.CLOSED ? "Disconnected · reload to reconnect" : "Reconnecting…");
}
async function loadDetails() {
    if ($("dd").open && !detailsLoading) {
        detailsLoading=true;
        try {
            if (!route.page && !modeHistoryLoaded) {
                const response=await fetch("/api/dispatch-changes");
                if (!response.ok) { throw new Error("Dispatch history: "+response.status); }
                const data=await response.json(); rowStore.apply(data.rows,true); modeHistoryLoaded=true;
            } else if (route.page==="build") {
                const build=pageHistory.builds.find(b=>b.id===route.parts.slice(0,3).join("/"));
                const number=route.parts[3]==="try" ? Number(route.parts[4]) : build?.tries.at(-1)?.number;
                const meta=build?.tries.find(t=>t.number===number);
                if (meta) {
                    await Promise.all(meta.waves.filter(id=>!snapshot.waves[String(id)]?.running).map(loadPiece));
                    const outputs=[...rowStore.tables.outputs.values()].filter(o=>o.artifact_attempt_id===meta.id);
                    await Promise.all([...new Set(outputs.flatMap(o=>snapshot.output_waves?.[String(o.id)] || []))].filter(id=>!snapshot.waves[String(id)]?.running).map(loadPiece));
                    if (!meta.waves.length || outputs.some(o=>!snapshot.output_waves?.[String(o.id)]?.length)) { await loadTry(meta.id); }
                }
            }
            projectRows(); render();
        } catch (error) { writeText($("toast"),error.message); }
        detailsLoading=false;
    }
}
$("dd").ontoggle=loadDetails;
document.addEventListener("click",event=>{
    const href=event.target.closest("a")?.getAttribute("href");
    if (href?.startsWith("#/") && href!==location.hash && !event.defaultPrevented && event.button===0 &&
        !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault(); history.pushState(null,"",location.pathname+href);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
});
window.addEventListener("hashchange",()=>{ if (snapshot) { navigate(); } });
window.addEventListener("resize",()=>{ if (snapshot) { render(); } });
setInterval(()=>{
    if (snapshot) { writeText($("uptime"),duration(currentTime()-snapshot.daemon_started_at)); render(); }
},1000);
window.onpagehide=()=>events?.close();
window.onpageshow=event=>connect(event.persisted && snapshot && snapshot.run+":"+snapshot.version);
