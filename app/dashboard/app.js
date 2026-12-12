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
let selectionAnchor=null,modeHistoryLoaded=false;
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
        if (v.label) {
            if (!node.querySelector("b")) { node.replaceChildren(element("span"),element("b")); }
            writeText(node.firstChild,v.label); writeText(node.lastChild,v.value);
        } else if (v.href) {
            let link=node.firstElementChild;
            if (!link) { link=element("a"); node.replaceChildren(link); }
            writeText(link,v.text); link.href=v.href;
        } else { writeText(node,v.text ?? v); }
        node.className=v.className || (v.state ? "state "+v.state : "");
        node.title=v.title ?? (v.label ? v.label+": "+v.value : node.textContent);
        if (v.label) { node.dataset.measure=v.label; node.setAttribute("aria-label",node.title); }
    });
}
function record(parent,entries) {
    table(parent,["Fact","Value"],entries,([label])=>label,entry=>entry.map(value=>value ?? missing));
    parent.firstChild.className="facts";
}
function table(parent,headers,rows,keyOf,cells) {
    let grid=parent.querySelector(":scope > table");
    if (!grid) {
        parent.replaceChildren(); grid=element("table",undefined,"list");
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
// Keep the remainder after viewport scrolling, including clamping at the document edge.
function anchored(work) {
    const focus=document.activeElement, chosen=focus && ![document.body,document.documentElement].includes(focus) ? focus : pointerRow;
    const prior=chosen?.isConnected ? chosen.getBoundingClientRect().top : null;
    work();
    if (prior!=null && chosen.isConnected) {
        document.body.style.translate="";
        window.scrollBy(0,chosen.getBoundingClientRect().top-prior);
        document.body.style.translate="0px "+(prior-chosen.getBoundingClientRect().top)+"px";
    }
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
    const refocus=document.activeElement?.getAttribute("role")==="tab" && route.page==="build" && previous.parts.slice(0,3).join("/")===route.parts.slice(0,3).join("/");
    const address=new URL(location.href);
    if (reset && (previous.page!==route.page || previous.parts.join("/")!==route.parts.join("/")) && (route.page!=="wave" || !address.searchParams.has("t"))) { document.body.style.translate=""; window.scrollTo(0,0); }
    if (route.page!=="wave") { address.search=""; history.replaceState(null,"",address); }
    Timeline.open(route.page==="wave" ? Number(route.parts[0]) : null);
    if (reset) {
        $("dd").open=false;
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
        if (serial===viewSerial && refocus) { document.querySelector('[role="tab"][aria-selected="true"]')?.focus({preventScroll:true}); }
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
        button.className="btn"+(e.key.startsWith("restore-") ? " warn" : e.key==="admit" || (e.key==="retry" && !e.reason) ? " pri" : "");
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
const pipelineOrder=["published","built","build_running","queued","waiting","blocked","failed","unsupported"];
function stateCounts(builds) {
    const counts=new Map(pipelineOrder.map(s=>[s,0]));
    for (const b of builds) {
        const state=({processing:"build_running",queued_on_github:"build_running",enrolled:"waiting","publication failed":"failed"})[b.stage] || b.stage;
        if (counts.has(state)) { counts.set(state,counts.get(state)+1); }
    }
    return counts;
}
function pipeline(parent,builds) {
    const counts=stateCounts(builds);
    parent.className="pipeline";
    parent.setAttribute("role","img");
    parent.title=[...counts].map(([s,n])=>n+" "+stateName(s).toLowerCase()).join(" · "); parent.setAttribute("aria-label",parent.title);
    syncRows(parent,[...counts].filter(([,n])=>n),([state])=>state,()=>element("i"),(node,[state,count])=>{ node.className=state; node.style.flexGrow=count; });
}
function waveRefs(parent,ids) {
    fields(parent,ids.map(id=>({key:id,text:"wave №"+id,href:url("wave",id),className:"wave-link"+(snapshot.waves[String(id)]?.running ? " running" : "")})));
}
function links(parent,builds) {
    const grouped=new Map();
    for (const b of builds) { const key=route.page==="build" ? b.id : b.release; if (!grouped.has(key)) { grouped.set(key,[]); } grouped.get(key).push(b); }
    syncRows(parent,[...grouped],([key])=>key,()=>{
        const row=element("div",undefined,"relation"); row.append(element("div"),element("div"),element("span",undefined,"cnt")); return row;
    },(row,[key,members])=>{
        fields(row.firstChild,[{text:key.replace("/"," "),href:route.page==="build" ? buildURL(key) : url("release",...key.split("/"))}]);
        if (route.page==="build") { fields(row.children[1],[{text:stateName(members[0].stage),state:members[0].stage}]); } else { pipeline(row.children[1],members); }
        writeText(row.lastChild,route.page==="build" ? "" : members.filter(b=>b.stage==="published").length+"/"+members.length);
    });
}
function matrix(parent,builds) {
    const targets=pageHistory.targets.filter(t=>builds.some(b=>b.target_id===t.id)).toSorted((a,b)=>sortName.compare([a.environment?.distribution,a.environment?.release,a.environment?.arch,a.name].join("/"),[b.environment?.distribution,b.environment?.release,b.environment?.arch,b.name].join("/")));
    const versions=[...new Set(builds.map(b=>b.release))].sort((a,b)=>sortName.compare(b,a));
    const columns=Math.max(1,Math.floor((parent.clientWidth-130)/20));
    const chunks=[];
    for (let i=0;i<targets.length;i+=columns) { chunks.push(targets.slice(i,i+columns)); }
    syncRows(parent,chunks,chunk=>chunk[0].id,()=>element("div",undefined,"matrix-chunk"),(host,chunk)=>{
        let grid=host.firstChild;
        if (!grid) { grid=element("table",undefined,"matrix"); grid.createTHead(); grid.createTBody(); host.append(grid); }
        const groups=Map.groupBy(chunk,t=>t.environment?.distribution || t.name);
        const headings=[{key:"version",label:"Version"},...[...groups].map(([key,members])=>({key,label:members[0].environment?.distribution_label || key,span:members.length}))];
        syncRows(grid.tHead,[true,false],grouped=>grouped,()=>element("tr"),(tr,grouped)=>{
            syncRows(tr,grouped ? headings : chunk,t=>t.key ?? t.id,()=>element("th"),(th,t)=>{
                th.className=grouped ? "group" : "target"; th.rowSpan=t.key==="version" ? 2 : 1; th.colSpan=t.span || 1;
                writeText(th,grouped ? t.label : [t.environment?.release,t.environment?.arch].filter(Boolean).join(" · ") || t.name); th.title=t.name || t.label;
            });
        });
        syncRows(grid.tBodies[0],versions,r=>r,()=>element("tr"),(tr,release)=>{
            syncRows(tr,[null,...chunk],t=>t?.id || "version",()=>element("td"),(td,t)=>{
                if (!t) { fields(td,[{text:release.split("/")[1],href:url("release",...release.split("/"))}]); }
                else {
                    const b=builds.find(b=>b.release===release && b.target_id===t.id);
                    if (b) {
                        let link=td.querySelector("a");
                        if (!link) { link=anchor("",buildURL(b.id)); td.replaceChildren(link); }
                        link.href=buildURL(b.id); link.className="cell "+b.stage+(b.acknowledged ? " acknowledged" : ""); link.title=b.id+" · "+stateName(b.stage);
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
        const row=element("div",undefined,"repository-summary"); row.append(element("button"),element("a"),element("span"),element("div"),element("div",undefined,"cnt"),element("div"));
        host.append(row,element("div",undefined,"versions")); return host;
    },(host,repo)=>{
        const own=builds.filter(b=>b.repo===repo.name), row=host.firstChild, open=expanded.has(repo.id);
        writeText(row.children[0],open ? "▼" : "▶"); row.children[0].setAttribute("aria-expanded",String(open));
        row.children[0].title=(open ? "Collapse " : "Expand ")+repo.name; row.children[0].setAttribute("aria-label",row.children[0].title);
        row.children[0].onclick=()=>{ if (open) { expanded.delete(repo.id); } else { expanded.add(repo.id); } render(); };
        writeText(row.children[1],repo.declaration?.title || repo.name); row.children[1].href=url("repository",repo.name);
        const versions=[...new Set(own.map(b=>b.release))].sort((a,b)=>sortName.compare(b,a));
        writeText(row.children[2],plural(versions.length,"version")); pipeline(row.children[3],own);
        fields(row.children[4],[own.filter(b=>b.stage==="published").length+"/"+own.length,...own.some(b=>b.attention) ? [{text:plural(own.filter(b=>b.attention).length,"unacknowledged failure"),state:"failed"}] : []]);
        waveRefs(row.children[5],pageHistory.waves.filter(w=>w.running && w.repositories.includes(repo.id)).map(w=>w.id));
        host.lastChild.hidden=!open;
        syncRows(host.lastChild,open ? versions : [],v=>v,()=>{
            const row=element("div",undefined,"version-summary"); row.append(element("span"),element("a"),element("span"),element("div"),element("div",undefined,"cnt"),element("div")); return row;
        },(node,release)=>{
            const members=own.filter(b=>b.release===release);
            writeText(node.children[1],release.replace("/"," ")); node.children[1].href=url("release",...release.split("/"));
            writeText(node.children[2],plural(members.length,"target")); pipeline(node.children[3],members);
            fields(node.children[4],[members.filter(b=>b.stage==="published").length+"/"+members.length]);
            waveRefs(node.children[5],[...new Set(members.flatMap(b=>b.tries.at(-1)?.waves || []))]);
        });
    });
}
function tries(parent,build) {
    const number=route.parts[3]==="try" ? Number(route.parts[4]) : build.tries.at(-1)?.number;
    const meta=build.tries.find(t=>t.number===number), attempt=meta && pageHistory.attempts.get(meta.id);
    const tabs=section(parent,"try-tabs","Tries"); tabs.setAttribute("role","tablist");
    syncRows(tabs,build.tries,t=>t.id,t=>anchor("",buildURL(build.id,t.number)),(node,t)=>{
        const a=pageHistory.attempts.get(t.id);
        if (!node.firstChild) { node.append(element("b"),element("span")); }
        writeText(node.firstChild,"Try "+t.number+(a ? " · "+stateAt(a,currentTime()) : "")); writeText(node.lastChild,tryLabel(t).slice(("Try "+t.number+" · ").length));
        node.title=tryLabel(t); node.setAttribute("role","tab"); node.setAttribute("aria-selected",String(t.id===meta?.id));
    });
    tabs.onkeydown=event=>{
        const index=[...tabs.children].indexOf(document.activeElement), keys={ArrowRight:Math.min(build.tries.length-1,index+1),ArrowLeft:Math.max(0,index-1),Home:0,End:build.tries.length-1};
        if (keys[event.key]!=null) { event.preventDefault(); tabs.children[keys[event.key]]?.click(); }
    };
    const result=section(parent,"try-result",meta ? "Try "+meta.number : "No try recorded"); result.className="try-result";
    fields(result,[{text:stateAt(attempt,currentTime()),state:attempt?.outcome==="failed" ? "failed" : build.stage},attempt?.reason || "",...(attempt?.run ? [{text:"GitHub run "+attempt.run_id,href:attempt.run}] : [])]);
    const phase=section(parent,"try-phase","Recorded time"); phase.className="phase";
    const end=attempt?.completed_at ?? currentTime(), parts=attempt ? [["Runner wait",(attempt.claimed_at ?? end)-attempt.dispatched_at,"queued"],...(attempt.claimed_at ? [["Execution",end-attempt.claimed_at,"build_running"]] : [])] : [];
    syncRows(phase,parts,([label])=>label,()=>element("i"),(node,[label,seconds,state])=>{
        node.className=state; node.style.flexGrow=Math.max(1,seconds); writeText(node,label+" · "+duration(seconds)); node.title="Recorded "+label.toLowerCase();
    });
    record(section(parent,"try-content","Recorded try"),[["Cause",meta ? tryLabel(meta) : "unknown cause"],
        ["Dispatched",timeText(attempt?.dispatched_at)],["Claimed",attempt?.claimed_at==null ? "Not claimed" : timeText(attempt.claimed_at)],["Completed",attempt?.completed_at==null ? "Not completed" : timeText(attempt.completed_at)]]);
    const frozen=section(parent,"frozen-inputs","Built with");
    syncRows(frozen,attempt?.bound || [],b=>b.output_id,()=>element("div"),(node,b)=>fields(node,[
        {text:b.producer || missing,href:b.producer ? buildURL(b.producer) : null}," · revision "+(b.revision ?? missing)]));
    if (!attempt?.bound.length) { writeText(frozen,"None recorded"); }
    const files=section(parent,"package-files","Packages"), artifacts=[...rowStore.tables.artifact_splits.values()].filter(r=>r.attempt_id===meta?.id);
    if (!files.querySelector("button")) {
        const button=element("button","View recorded package details"); button.onclick=()=>{ $("dd").open=true; loadDetails(); }; files.replaceChildren(element("div",undefined,"files"),button);
    }
    syncRows(files.firstChild,artifacts,r=>r.id,()=>element("div"),(node,r)=>writeText(node,r.file));
}
function childWaves(wave) {
    const attempts=new Set(wave.attempts), children=[];
    for (const w of pageHistory.waves.toSorted((a,b)=>a.id-b.id)) {
        if (w.repeated_attempt_id && attempts.has(w.repeated_attempt_id)) {
            children.push(w); for (const id of w.attempts) { attempts.add(id); }
        }
    }
    return children;
}
function waveTree(parent,wave,retries) {
    const time=Timeline.time(), members=(snapshot.tries || []).filter(t=>t.waves.includes(wave.id));
    const states=wave.state_changes.map(id=>rowStore.tables.item_state_changes.get(id)).filter(Boolean);
    if (wave.running && !Timeline.playback()) {
        for (const b of pageHistory.builds.filter(b=>b.state==="enrolled" && b.disposition!=="unsupported")) {
            const parents=[...rowStore.tables.item_pending_parents.values()].filter(p=>p.item_id===b.item_id).map(p=>p.parent_attempt_id);
            if (b.pending_event_id===wave.id || parents.some(id=>pageHistory.directory.get(id)?.waves.includes(wave.id))) {
                members.push({id:"pending/"+b.item_id,item_id:b.item_id,kind:"build",parents,event_id:b.pending_event_id,pending:true});
            }
        }
    }
    const ids=new Set(members.map(t=>t.id)), groups=new Map(), owners=new Map(), publishedBy=new Map();
    for (const change of rowStore.tables.availability_changes.values()) {
        const producer=rowStore.tables.outputs.get(change.output_id)?.artifact_attempt_id;
        if (producer && change.available && change.publication_id && change.attempt_id && (!publishedBy.has(producer) || publishedBy.get(producer).id>change.id)) { publishedBy.set(producer,change); }
    }
    for (const meta of members) {
        const build=pageHistory.items.get(meta.item_id);
        const parents=[...new Set((meta.kind==="publish" ? [...meta.parents,...(meta.publishes || [])] : meta.parents.map(id=>{
            const publisher=publishedBy.get(id)?.attempt_id; return publisher && ids.has(publisher) && publisher!==meta.id ? publisher : id;
        })).filter(id=>ids.has(id)))];
        const key=build ? "build/"+build.release+"/"+parents.join(",") : "writer/"+meta.id;
        if (!groups.has(key)) { groups.set(key,{key,build,parents,members:[],kind:meta.kind}); }
        groups.get(key).members.push(meta); owners.set(meta.id,key);
    }
    for (const w of retries) {
        const key="wave/"+w.id; groups.set(key,{key,parents:[w.repeated_attempt_id],members:[],kind:"retry",wave:w});
        for (const id of w.attempts) { if (!owners.has(id)) { owners.set(id,key); } }
    }
    const children=new Map();
    for (const group of groups.values()) {
        group.parentKeys=[...new Set(group.parents.map(id=>owners.get(id)).filter(key=>key && key!==group.key))];
        for (const key of group.parentKeys.length ? group.parentKeys : ["root"]) {
            if (!children.has(key)) { children.set(key,[]); } children.get(key).push(group);
        }
    }
    function draw(host,key) {
        syncRows(host,children.get(key) || [],g=>g.key,()=>{
            const li=element("li"), row=element("div"); row.append(element("div",undefined,"who"),element("div",undefined,"cells"),element("div",undefined,"cnt")); li.append(row,element("ul")); return li;
        },(li,g)=>{
            const row=li.firstChild, meta=g.members[0], a=meta && pageHistory.attempts.get(meta.id);
            const pub=a && pageHistory.publications.find(p=>p.document_id===a.document_id);
            row.className="node "+(pub ? "pub" : g.kind); row.dataset.writer=meta && !g.build ? meta.id : "";
            fields(row.firstChild,g.wave ? [{text:"↻ wave №"+g.wave.id,href:url("wave",g.wave.id)},{text:waveLabel(g.wave),className:"kind"}] : g.build ?
                [{text:g.build.release.replace("/"," "),href:url("release",...g.build.release.split("/"))},{text:meta.event_id ? waveLabel(snapshot.waves[String(meta.event_id)]) : "subwave",className:"kind"}] :
                [{text:pub ? "Publication №"+pub.id : stateName(g.kind),href:pub ? url("publication",pub.id) : null},{text:meta ? "Try "+meta.number : "",className:"kind"}]);
            syncRows(row.children[1],g.members.filter(m=>m.item_id!=null),m=>m.id,m=>anchor("",m.pending ? url("build",...pageHistory.items.get(m.item_id).id.split("/")) : buildURL(pageHistory.items.get(m.item_id).id,m.number)),(cell,m)=>{
                const phase=m.pending ? stateName(pageHistory.items.get(m.item_id).stage) : stateAt(pageHistory.attempts.get(m.id),time,states);
                cell.className="cell "+(m.pending ? pageHistory.items.get(m.item_id).stage : {Published:"published",Building:"build_running",Failed:"failed","To publish":"built","Waiting for a GitHub runner":"queued_on_github"}[phase] || "waiting");
                cell.dataset.attempt=m.pending ? "" : m.id; cell.title=pageHistory.items.get(m.item_id).id+(m.pending ? " · Next try" : " · Try "+m.number)+" · "+phase; cell.setAttribute("aria-label",cell.title);
            });
            writeText(row.lastChild,g.build ? g.members.filter(m=>stateAt(pageHistory.attempts.get(m.id),time,states)==="Published").length+"/"+g.members.length : "");
            if ((g.parentKeys[0] || "root")===key) { draw(li.lastChild,g.key); } else { li.lastChild.replaceChildren(); row.firstChild.append(element("span","shared", "kind")); }
        });
    }
    if (!parent.querySelector(".cause-tree")) { parent.replaceChildren(element("ul",undefined,"cause-tree")); }
    draw(parent.firstChild,"root");
}
function publication(parent,pub) {
    const groups=[...new Set((pub?.plan || []).map(r=>r.build?.release))];
    syncRows(parent,groups,release=>release,()=>{
        const node=element("div",undefined,"node"); node.append(element("div",undefined,"who"),element("div",undefined,"cells"),element("div",undefined,"cnt")); return node;
    },(node,release)=>{
        const plan=pub.plan.filter(r=>r.build?.release===release);
        fields(node.firstChild,[{text:release?.replace("/"," ") || missing,href:release ? url("release",...release.split("/")) : null},plural(plan.length,"build")]);
        syncRows(node.children[1],plan,r=>r.position,r=>anchor("",r.build ? buildURL(r.build.id,pageHistory.directory.get(r.attempt_id)?.number) : "#"),(cell,r)=>{
            cell.className="cell "+(r.result==="published" ? "published" : r.result==="rejected" ? "failed" : "built"); cell.title=(r.build?.id || missing)+" · "+(r.result || pub.status)+(r.reason ? " · "+r.reason : ""); cell.setAttribute("aria-label",cell.title);
        });
        writeText(node.lastChild,plan.filter(r=>r.result==="published").length+"/"+plan.length);
    });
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
function targetLabel(build) { return [build.distribution,pageHistory.targets.find(t=>t.id===build.target_id)?.environment?.release,build.architecture].filter(Boolean).join(" · "); }
function targets(parent,builds) {
    table(parent,["Target","State","Try","Wave","Duration"],builds,b=>b.item_id,b=>[
        {text:targetLabel(b),href:buildURL(b.id)},
        {text:stateName(b.stage)+(b.acknowledged ? " · acknowledged" : ""),state:b.acknowledged ? "acknowledged" : b.stage},
        b.tries.at(-1) ? {text:"Try "+b.tries.at(-1).number,href:buildURL(b.id)} : "No try",
        (b.tries.at(-1)?.waves || []).map(id=>({text:"wave №"+id,href:url("wave",id),className:"wave-link"})),
        b.current ? duration((b.current.completed_at ?? currentTime())-b.current.dispatched_at) : "—"]);
}
function render() {
    if (snapshot) { anchored(()=>{
        const page=route.page, parts=route.parts, build=pageHistory.builds.find(b=>b.id===parts.slice(0,3).join("/"));
        const release=pageHistory.releases.find(r=>r.id===parts.slice(0,2).join("/")), wave=pageHistory.waves.find(w=>String(w.id)===parts[0]);
        const pub=pageHistory.publications.find(p=>String(p.id)===parts[0]);
        const writer=pub && [...pageHistory.attempts.values()].findLast(a=>a.document_id===pub.document_id);
        $("admission").hidden=page!=="repository"; $("restore").hidden=page!=="publication"; $("legend").hidden=page!=="repository" || loading;
        if (page==="repository") { fields($("legend"),pipelineOrder.map(state=>({text:stateName(state),className:state}))); }
        const selected=build?.tries.find(t=>t.number===(parts[3]==="try" ? Number(parts[4]) : build?.tries.at(-1)?.number));
        const selectedAttempt=selected && pageHistory.attempts.get(selected.id);
        const playback=page==="wave" && Timeline.playback();
        const clock=localStamp(playback ? Timeline.time() : currentTime());
        writeText($("uptime"),duration(currentTime()-snapshot.daemon_started_at));
        writeText($("hclock")," · "+(playback ? clock.slice(11) : clock.slice(11,16)+" "+clock.slice(20))); $("hclock").title=fullClock(playback ? Timeline.time() : currentTime());
        document.querySelector(".live").classList.toggle("play",playback);
        if (events?.readyState===EventSource.OPEN && snapshot.discovery_ready && !snapshot.load_error) { writeText($("connection"),playback ? "Playback" : "Live"); }
        const title=page==="repository" ? parts[0] : page==="release" ? parts.slice(0,2).join("/") : page==="build" ? build ? build.package+" "+build.version+" · "+targetLabel(build) : "Build unavailable" :
            page==="wave" ? "Wave №"+parts[0] : page==="publication" ? "Publication №"+parts[0] : "Overview";
        fields($("crumb"),[{text:"Overview",href:url()},...(build || release ? [{text:build?.repo || release.repository,href:url("repository",build?.repo || release.repository)}] : []),
            ...(build ? [{text:build.release.replace("/"," "),href:url("release",...build.release.split("/"))}] : []),...(page ? [{text:title}] : [])]);
        if (loading) {
            writeText($("hlText"),title); writeText($("hlRest"),"Loading"); document.title=title+" · core-ci";
            for (const id of ["acts","kpi","attRows","relRows","content","history","dbody"]) { writeText($(id),"Loading "+title+"…"); }
            $("lanes-section").hidden=Boolean(page && page!=="wave"); writeText($("lanes"),"Loading runners…");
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
            const relevantWaves=(page==="wave" && wave ? childWaves(wave) : pageHistory.waves.filter(w=>!page || (page==="repository" ?
                w.repositories.includes(pageHistory.repositories.find(r=>r.name===parts[0])?.id) : (page==="release" && w.release_id===release?.release_id) || w.items.some(id=>own.some(b=>b.item_id===id)))))
                .sort((a,b)=>Number(b.running)-Number(a.running) || (b.at || 0)-(a.at || 0) || b.id-a.id);
            const failures=own.filter(b=>b.attention), counts=stateCounts(own), running=pageHistory.waves.filter(w=>w.running).length;
            const summary=page==="build" && build ? stateName(build.stage)+" · "+plural(build.tries.length,"try","tries") : page==="publication" ?
                (pub?.status || "Unavailable")+(pub?.settled_at ? " · "+timeText(pub.settled_at) : "") :
                (page==="wave" ? (wave?.running ? "Running" : "Settled")+" · " : "")+counts.get("published")+" of "+own.length+" published · "+plural(failures.length,"unacknowledged failure");
            writeText($("hlText"),!page ? running ? plural(running,"wave")+" running" : snapshot.paused ? "Dispatch paused" : failures.length ? plural(failures.length,"failure")+(failures.length===1 ? " needs attention" : " need attention") : "No wave running" : page==="wave" ? title+" · "+waveLabel(wave) : title); document.title=title+" · core-ci";
            $("hl").className="hl "+(failures.length ? "act" : own.some(b=>["build_running","processing","queued_on_github","queued","built"].includes(b.stage)) ? "run" : own.some(b=>!["published","unsupported"].includes(b.stage)) ? "wait" : "ok");
            writeText($("hlRest"),playback ? "Playback · "+localStamp(Timeline.time()) : summary);
            let commands=[];
            if (!page) {
                const reason=Timeline.playback() ? "Playback cursor is not at the present" : !snapshot.discovery_ready ? "Repository discovery is not ready" : "";
                commands=[{key:"pause",text:snapshot.paused ? "Resume" : "Pause",reason:reason || (snapshot.paused && [...rowStore.tables.restores.values()].some(r=>["waiting","active"].includes(r.status)) ? "A restore is pending" : ""),run:()=>action("dispatch-paused",{paused:!snapshot.paused})},
                    {key:"reconcile",text:"Reconcile",reason,run:()=>action("reconcile",{})}];
            } else if (page==="repository") {
                commands=[{key:"admit",text:"Admit tag",reason:!snapshot.discovery_ready ? "Repository discovery is not ready" :
                    !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test($("admit-tag").value) ? "Enter a stable vA.B.C tag" : "",run:()=>action("admit-tag",{repo:parts[0],tag:$("admit-tag").value})}];
            } else if (page==="build" && build) { commands=buildActions(build,selected); }
            if (page==="publication") {
                const points=(snapshot.retained_points || []).map(id=>rowStore.tables.rollback_points.get(id)).filter(Boolean);
                syncRows($("restore-point"),points,p=>p.id,()=>element("option"),(option,p)=>{ option.value=p.id; writeText(option,p.publication_id ? "Publication №"+p.publication_id : p.name); });
                const point=points.find(p=>String(p.id)===$("restore-point").value);
                const writerBusy=pageHistory.slots.some(s=>s.kind!=="build") || pageHistory.publications.some(p=>["active","retry"].includes(p.status)) || [...rowStore.tables.restores.values()].some(r=>r.status==="active");
                commands=[...(pub?.status==="failed" ? [{key:"retry",text:"Retry publication",reason:writerBusy ? "Writer is busy" : "",
                    run:()=>action("retry",{publication:rowStore.tables.documents.get(pub.document_id)?.operation})}] : []),
                    {key:"restore-to",text:"Restore",reason:!point ? "No retained publication" : pageHistory.publications.some(p=>["active","retry"].includes(p.status) && p.rotate_point===point.id) ? "Rotation in progress" : "",run:()=>action("restore",{target:point.name})}];
            }
            actions($("acts"),commands);
            fields($("kpi"),page==="build" && build ? timingFacts(build,selectedAttempt).map(([label,value])=>({key:label,label,value,className:"tl"})) :
                page==="publication" ? [["Builds",own.length],["State",pub?.status || "Unavailable"],["Elapsed",writer ? duration((writer.completed_at ?? currentTime())-writer.dispatched_at) : "—"]].map(([label,value])=>({key:label,label,value,className:"tl"})) :
                [...counts].map(([state,value])=>({key:state,label:stateName(state),value,className:"k "+state+(value ? "" : " zero")})));
            attention(own);
            const ownIds=new Set(own.map(b=>b.item_id)), upstream=new Set(), downstream=new Set();
            for (const edge of rowStore.tables.edges.values()) {
                if (ownIds.has(edge.consumer_id) && !ownIds.has(edge.producer_id)) { upstream.add(edge.producer_id); }
                if (ownIds.has(edge.producer_id) && !ownIds.has(edge.consumer_id)) { downstream.add(edge.consumer_id); }
            }
            $("relations").hidden=page!=="publication" && !upstream.size && !downstream.size;
            for (const [label,ids,before] of [["dependencies",upstream,true],["dependents",downstream,false]]) {
                const host=section($("relRows"),label,page==="publication" ? before ? "Predecessor" : "Successor" : before ? "↑ Depends on" : "↓ Used by");
                if (page==="publication") {
                    const id=before ? snapshot.publication_ids.findLast(id=>id<pub?.id) : snapshot.publication_ids.find(id=>id>pub?.id);
                    host.className="relation"; fields(host,id ? [{text:"Publication №"+id,href:url("publication",id)},pageHistory.publications.find(p=>p.id===id)?.status || "Open to view"] : ["None"]);
                } else { links(host,pageHistory.builds.filter(b=>ids.has(b.item_id))); }
            }
            writeText($("content-title"),({repository:"Versions × targets",release:"Targets",build:"Tries",wave:"Cause tree",publication:"Published builds"})[page] || "Repositories");
            if (page==="repository") { matrix($("content"),own); }
            else if (page==="release") { targets($("content"),own); }
            else if (page==="build" && build) { tries($("content"),build); }
            else if (page==="wave" && wave) { waveTree($("content"),wave,relevantWaves); }
            else if (page==="publication") { publication($("content"),pub); }
            else if (!page) { overview($("content"),own); }
            else { writeText($("content"),"Entity unavailable"); }
            $("history-section").hidden=page==="build" || (page!=="publication" && !relevantWaves.length);
            writeText($("history-title"),({repository:"Waves that touched this repository",release:"Waves that touched this version",wave:"Subwaves and retry waves",publication:"Publications and restores"})[page] || "Waves");
            if (page==="publication") {
                const entries=[...(snapshot.publication_ids || []).map(id=>({key:"publication/"+id,pub:pageHistory.publications.find(p=>p.id===id),id})),...pageHistory.waves.filter(w=>w.kind==="restore").map(w=>({key:"restore/"+w.id,wave:w}))].toReversed();
                table($("history"),["Publication or restore","State","Waves","Builds","Time"],entries,r=>r.key,r=>r.wave ? [
                    {text:"Restore wave №"+r.wave.id,href:url("wave",r.wave.id)},r.wave.running ? "Running" : "Settled",waveLabel(r.wave),plural(r.wave.items.length,"build"),timeText(r.wave.at)] : [
                    {text:"Publication №"+r.id,href:url("publication",r.id)},r.pub?.status || "Open to view",(snapshot.publication_waves?.[String(r.id)] || []).map(id=>({text:"wave №"+id,href:url("wave",id),className:"wave-link"})),r.pub?.plan ? plural(r.pub.plan.length,"build") : "Open to view",r.pub?.settled_at ? timeText(r.pub.settled_at) : "—"]);
            } else {
                table($("history"),["Wave","Cause","Time","Duration","Builds","State"],relevantWaves,w=>w.id,w=>[
                    {text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w),timeText(w.at),w.at!=null && w.last!=null ? duration((w.running ? currentTime() : w.last)-w.at) : missing,
                    plural(w.items.length,"build"),{text:w.running ? "Running" : "Settled",state:w.running ? "build_running" : "published"}]);
            }
            const ack=build?.changes.at(-1)?.acknowledgement;
            const repeated=wave?.repeated_attempt_id && pageHistory.directory.get(wave.repeated_attempt_id);
            const repeatedBuild=repeated && pageHistory.builds.find(b=>b.item_id===repeated.item_id);
            const facts=page==="wave" ? [["Cause",wave?.publication_id ? {text:waveLabel(wave),href:url("publication",wave.publication_id)} : waveLabel(wave)],["Started",timeText(wave?.at)],["Last attempt",timeText(wave?.last)],
                ...(wave?.repeated_attempt_id ? [["Repeated try",repeatedBuild ? {text:repeatedBuild.id+" · Try "+repeated.number,href:buildURL(repeatedBuild.id,repeated.number)} : "Attempt №"+wave.repeated_attempt_id]] : [])] :
                page==="build" ? [["Identity",selectedAttempt?.identity],["Current try",build?.tries.at(-1)?.number],["Acknowledgement",ack ? timeText(ack.acknowledged_at)+" · "+(ack.acknowledged_by ?? missing) : "Not acknowledged"]] :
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
                const artifacts=[...rowStore.tables.artifact_splits.values()].filter(r=>r.attempt_id===selected?.id);
                const outputs=new Set([...rowStore.tables.outputs.values()].filter(r=>r.artifact_attempt_id===selected?.id).map(r=>r.id));
                const inventory=[...rowStore.tables.inventory.values()].filter(r=>outputs.has(r.output_id));
                table(section($("dbody"),"artifacts","Build artifacts"),["Name","Version","Architecture","SHA-256"],artifacts,r=>r.id,r=>[r.name,r.version,r.arch,r.sha256]);
                table(section($("dbody"),"inventory","Published files"),["Path","Served SHA-256"],inventory,r=>r.id,r=>[r.path,r.served_sha256]);
                if (selectedAttempt?.outcome==="built" && !artifacts.length) { writeText($("dsum"),"Loading build artifacts…"); } else { writeText($("dsum"),""); }
            }
            $("lanes-section").hidden=Boolean(page && page!=="wave");
            const slots=page==="wave" ? [...pageHistory.attempts.values()].filter(a=>wave?.attempts.includes(a.id) && a.dispatched_at<=Timeline.time() && (a.completed_at==null || a.completed_at>Timeline.time())).map(a=>({...a,since:a.claimed_at ?? a.dispatched_at,build:pageHistory.builds.find(b=>b.attempts.some(t=>t.id===a.id))})) : pageHistory.slots;
            syncRows($("lanes"),slots,a=>a.id,()=>{
                const node=element("div"); node.append(element("span",undefined,"kind"),element("span"),element("span",undefined,"lb"),element("span",undefined,"rem")); return node;
            },(node,a)=>{
                node.className="lane"+(a.kind!=="build" ? " writer" : ""); writeText(node.firstChild,a.kind==="build" ? "B" : "W");
                const publication=pageHistory.publications.find(p=>p.document_id===a.document_id);
                fields(node.children[1],[a.build ? {text:a.build.id,href:buildURL(a.build.id)} : publication ? {text:"Publication №"+publication.id,href:url("publication",publication.id)} : a.kind," · "+stateAt(a,currentTime())]);
                const estimate=a.build && snapshot.last_build_seconds?.[a.build.package+"/"+a.build.target];
                const bar=node.children[2]; if (!bar.firstChild) { bar.append(element("i")); }
                bar.firstChild.style.width=estimate ? Math.min(100,(currentTime()-a.since)*100/estimate)+"%" : "0%";
                bar.title=estimate ? "Estimate from the last recorded build: "+duration(estimate) : "No recorded duration estimate"; writeText(node.lastChild,duration(currentTime()-a.since));
            });
            if (!slots.length) { writeText($("lanes"),plural(snapshot.capacity,"slot")+" free"); }
            Timeline.draw();
        }
    }); }
}
function projectRows() { pageHistory=rowStore.history(snapshot); }
function setConnection(text) { anchored(()=>writeText($("connection"),text)); }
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
$("admit-tag").oninput=render; $("restore-point").onchange=render;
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
    if (snapshot) { render(); }
},1000);
window.onpagehide=()=>events?.close();
window.onpageshow=event=>connect(event.persisted && snapshot && snapshot.run+":"+snapshot.version);
