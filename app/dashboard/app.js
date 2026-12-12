"use strict";

const $=id=>document.getElementById(id);
const sortName=new Intl.Collator(undefined,{numeric:true});
const localTimestamp=new Intl.DateTimeFormat("sv-SE",{dateStyle:"short",timeStyle:"long",hourCycle:"h23"});
const browserZone=localTimestamp.resolvedOptions().timeZone;
const localStamp=t=>localTimestamp.format(t*1000);
const fullClock=t=>localStamp(t)+" ("+browserZone+")";
const localDate=t=>localStamp(t).slice(0,19).replace(" ","T");
const missing="not recorded before 2.1.0";
const stages={publishing:"Publishing",restoring:"Restoring",superseded:"Superseded",active:"Publishing",retry:"Retry pending",restored:"Restored",ineligible:"No longer eligible",unknown:"Unknown",build_running:"Building",queued_on_github:"Waiting for a GitHub runner",processing:"Building",enrolled:"Waiting",queued:"Queued",waiting:"Waiting",built:"To publish",published:"Published",failed:"Failed",blocked:"Blocked",unsupported:"Unsupported","publication failed":"Publication failed"};
history.scrollRestoration="manual";
let snapshot,rowStore,pageHistory,events,receivedAt,renderFrame,viewSerial=0,loading=false,pointerRow;
let route={page:"",parts:[]};
let detailsLoading=false,loadError,staleAt;
const pending=new Set();
let selectionAnchor=null,modeHistoryLoaded=false;
const pieces=new Map(),expanded=new Set(),selectedFailures=new Map();
const currentTime=()=>staleAt ?? snapshot.generated_at+Math.floor((performance.now()-receivedAt)/1000);
const url=(...parts)=>"#/"+parts.map(encodeURIComponent).join("/");
const buildURL=(id,number)=>{
    const selected=number ?? currentTry(pageHistory?.builds.find(b=>b.id===id))?.number;
    return selected==null ? url("build",...id.split("/")) : url("build",...id.split("/"),"try",selected);
};
const stateName=state=>stages[state] || state || "Unknown";
const plural=(n,one,many=one+"s")=>n+" "+(n===1 ? one : many);
const timeText=t=>t==null ? missing : fullClock(t);
const timestamp=t=>t==null ? missing : {text:localStamp(t).slice(0,route.page==="build" ? 19 : 16),title:fullClock(t)};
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
            if (link?.tagName!=="A") { link=element("a"); node.replaceChildren(link); }
            writeText(link,v.text); link.href=v.href;
        } else {
            if (node.childElementCount) { node.replaceChildren(); }
            writeText(node,v.text ?? v);
        }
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
    if (!grid || grid.tHead.rows[0].cells.length!==headers.length) {
        parent.replaceChildren(); grid=element("table",undefined,"list");
        const head=grid.createTHead().insertRow();
        for (const label of headers) { head.append(element("th",label)); }
        grid.createTBody(); parent.append(grid);
    }
    syncRows(grid.tBodies[0],rows,keyOf,()=>element("tr"),(tr,row)=>{
        syncRows(tr,cells(row),(_,i)=>i,()=>element("td"),(td,value,i)=>{
            td.dataset.label=headers[i]; fields(td,Array.isArray(value) && value.length ? value : [Array.isArray(value) ? "—" : value ?? "—"]);
        });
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
    const prior=chosen?.getClientRects().length ? chosen.getBoundingClientRect().top : null;
    work();
    if (prior!=null && chosen.getClientRects().length) {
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
async function loadRows(path) {
    const response=await fetch("/api/"+path);
    if (!response.ok) { throw new Error("Could not load "+path+" ("+response.status+")"); }
    const data=await response.json();
    return data.rows;
}
async function loadPiece(id) {
    const wave=snapshot.waves[id];
    if (!wave.running) {
        if (!pieces.has(id)) { pieces.set(id,loadRows("waves/"+id).catch(error=>{ pieces.delete(id); throw error; })); }
        const rows=await pieces.get(id);
        rowStore.apply(rows,true);
        wave.state_changes=(rows.item_state_changes || []).map(([key])=>key[0]);
    }
}
const currentTry=build=>pageHistory.directory.get(build?.current?.id) ?? build?.tries.at(-1);
function selectedTry(build) {
    return route.parts[3]==="try" ? build?.tries.find(t=>t.number===Number(route.parts[4])) : currentTry(build);
}
async function loadAttempt(meta,packages=false) {
    const origin=snapshot.tries.find(t=>t.document_id===meta.document_id);
    await Promise.all([...new Set([...meta.waves,...origin.waves])].map(loadPiece));
    const outputs=packages ? [...rowStore.tables.outputs.values()].filter(o=>o.artifact_attempt_id===meta.id) : [];
    const waves=outputs.map(o=>snapshot.output_waves[o.id] || []);
    await Promise.all([...new Set(waves.flat())].map(loadPiece));
    if (!origin.waves.length || !rowStore.tables.attempts.has(meta.id) || waves.some(ids=>!ids.length)) {
        rowStore.apply(await loadRows("tries/"+meta.id),true);
    }
}
function parseRoute() {
    const [page,...parts]=location.hash.slice(2).split("/").map(decodeURIComponent);
    const known=["repository","release","build","wave","publication"].includes(page);
    let parsed={page:known ? page : "",parts:known ? parts : []};
    if (parsed.page==="publication" && !parts[0]) { parsed.parts=[String(snapshot.current_publication ?? snapshot.publication_ids.at(-1) ?? "")]; }
    if (parsed.page==="build" && parts[3]!=="try") { parsed.parts=parts.slice(0,3); }
    return parsed;
}
async function navigate(reset=true) {
    const serial=++viewSerial;
    const previous=route;
    route=parseRoute();
    const refocus=document.activeElement?.closest(".try-tabs") && route.page==="build" && previous.parts.slice(0,3).join("/")===route.parts.slice(0,3).join("/");
    const address=new URL(location.href);
    if (reset && (previous.page!==route.page || previous.parts.join("/")!==route.parts.join("/")) && (route.page!=="wave" || !address.searchParams.has("t"))) { document.body.style.translate=""; window.scrollTo(0,0); }
    if (route.page!=="wave") { address.search=""; history.replaceState(null,"",address); }
    Timeline.open(route.page==="wave" ? Number(route.parts[0]) : null);
    loadError=null;
    if (reset) {
        pointerRow=null;
        document.activeElement?.blur();
        for (const panel of document.querySelectorAll("details")) { panel.open=panel.id==="history-section" && innerWidth>600; }
        $("admit-tag").value=""; writeText($("dsum"),"");
        $("content-section")[route.page==="wave" ? "after" : "before"]($("lanes-section"));
        $("history-section")[route.page==="wave" ? "after" : "before"]($("relations"));
        for (const id of ["acts","kpi","attRows","selection-tools","relRows","content","history","dbody","lanes"]) { $(id).replaceChildren(); }
        selectedFailures.clear(); loading=true; render();
    }
    try {
        const id=Number(route.parts[0]);
        if (route.page==="wave" && snapshot.waves[id]) { await loadPiece(id); }
        if (route.page==="build") {
            const build=pageHistory.builds.find(b=>b.id===route.parts.slice(0,3).join("/")), meta=selectedTry(build);
            if (meta && meta.id!==build.current?.id) { await loadAttempt(meta); }
        }
        if (route.page==="publication" && id && !rowStore.tables.publications.get(id)?.status) {
            rowStore.apply(await loadRows("publications/"+id),true);
        }
        if (serial===viewSerial) { projectRows(); loading=false; render(); if ($("dd").open) { loadDetails(); } }
        if (serial===viewSerial && refocus) { document.querySelector('.try-tabs select,[role="tab"][aria-selected="true"]')?.focus({preventScroll:true}); }
    } catch (error) { if (serial===viewSerial) { loading=false; loadError=error.message; render(); } }
}
function feedback(message) {
    writeText($("toast").firstChild,message);
    $("toast").showPopover();
}
async function submit(e) {
    const name=e.key, body=e.body;
    const label=e.text+" · "+(body.item || body.repo || e.subject || (body.items ? "selected failures" : "CI system"));
    pending.add(e.scope); feedback("Submitting "+label+"…"); render();
    try {
        const response=await fetch("/api/"+name,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        const result=await response.json();
        feedback(label+" · "+(response.ok ? "Request accepted" : "Request failed")+" · "+result.message);
    } catch { feedback(label+" · Outcome unknown. Check the current state before trying again."); }
    pending.delete(e.scope); render();
}
function actions(parent,entries) {
    syncRows(parent,entries,e=>e.key,()=>{
        const row=element("span",undefined,"action"); row.append(element("button"),element("span")); return row;
    },(row,e)=>{
        const button=row.firstChild;
        e.scope=e.key+"/"+(e.body?.item || e.body?.publication || e.body?.repo || "");
        const reason=Timeline.playback() ? "Playback cursor is not at the present" : staleAt!=null ? "Waiting for live data" :
            pending.has(e.scope) ? "Submitting…" : e.reason || "";
        button.className="btn"+(e.key==="restore" ? " warn" : e.key==="retry" ? " pri" : "");
        writeText(button,e.text); button.disabled=Boolean(reason); button.title=reason || e.text;
        button.onclick=e.run || (()=>submit(e)); button.setAttribute("aria-description",button.title); writeText(row.lastChild,reason);
    });
}
function buildActions(build,meta) {
    const current=currentTry(build)===meta;
    return current ? build.actions.map(key=>({key,text:{acknowledge:"Acknowledge",rebuild:"Rebuild",retry:"Retry"}[key],
        body:key==="acknowledge" ? {item:build.id,state_change:build.changes.at(-1)?.id} : {item:build.id,request:build.current?.request,attempt:build.current?.number}})) : [];
}
function stageAt(attempt,time,changes) {
    let stage="unknown";
    if (attempt && attempt.dispatched_at<=time) {
        if (attempt.completed_at!=null && attempt.completed_at<=time) {
            stage=attempt.outcome || (attempt.run_state==="superseded" ? "superseded" : "unknown");
            if (stage==="built" && changes) {
                const last=changes.findLast(c=>c.attempt_id===attempt.id && c.at<=time && ["built","published","failed"].includes(c.state));
                if (last) { stage=last.disposition || last.state; }
            }
        } else if (attempt.claimed_at!=null && attempt.claimed_at<=time) {
            stage={publish:"publishing",restore:"restoring",build:"build_running"}[attempt.kind];
        } else { stage="queued_on_github"; }
    }
    return stage;
}
const pipelineOrder=["published","built","build_running","queued","waiting","blocked","failed","unsupported"];
function progress(builds,bar) {
    const counts=new Map(pipelineOrder.map(s=>[s,0]));
    for (const b of builds) {
        const state=({processing:"build_running",queued_on_github:"build_running",enrolled:"waiting","publication failed":"failed"})[b.stage] || b.stage;
        counts.set(state,(counts.get(state) || 0)+1);
    }
    const supported=builds.length-counts.get("unsupported"), done=counts.get("published"), outstanding=supported-done;
    const completion=supported ? done+" of "+supported+" published" : "No supported targets";
    const problems=counts.get("failed")+counts.get("blocked");
    if (bar) {
        bar.className="pipeline"; bar.setAttribute("role","img"); bar.hidden=!supported;
        bar.title=[completion,...[...counts].filter(([,n])=>n).map(([s,n])=>n+" "+stateName(s).toLowerCase())].join(" · ");
        bar.setAttribute("aria-label",bar.title);
        syncRows(bar,[...counts].filter(([s,n])=>n && s!=="unsupported"),([state])=>state,()=>element("i"),(node,[state,count])=>{ node.className=state; node.style.flexGrow=count; });
    }
    return {counts,supported,outstanding,completion,problems,ratio:supported ? done+"/"+supported : completion};
}
function waveRefs(parent,ids) {
    fields(parent,ids.map(id=>({key:id,text:"wave №"+id,href:url("wave",id),className:"wave-link"+(snapshot.waves[String(id)]?.running ? " running" : "")})));
}
function links(parent,builds) {
    const grouped=Map.groupBy(builds,b=>route.page==="build" ? b.id : b.release);
    syncRows(parent,[...grouped],([key])=>key,()=>{
        const row=element("div",undefined,"relation"); row.append(element("div"),element("div"),element("span",undefined,"cnt")); return row;
    },(row,[key,members])=>{
        fields(row.firstChild,[{text:key.replace("/"," "),href:route.page==="build" ? buildURL(key) : url("release",...key.split("/"))}]);
        if (route.page==="build") { fields(row.children[1],[{text:stateName(members[0].stage),state:members[0].stage}]); }
        else {
            const release=pageHistory.builds.filter(b=>b.release===key);
            writeText(row.lastChild,progress(release,row.children[1]).ratio);
        }
    });
}
function cellState(cell,stage,title,ack=false) {
    cell.className="cell "+stage+(ack ? " acknowledged" : "");
    cell.title=title+" · "+stateName(stage)+(ack ? " · acknowledged" : "");
    cell.setAttribute("aria-label",cell.title);
    writeText(cell,({published:"✓",failed:"×","publication failed":"×",blocked:"!",unsupported:"–",built:"↑",queued:"…",build_running:"▶",queued_on_github:"…"})[stage] || "");
}
function matrix(parent,builds) {
    const targets=pageHistory.targets.filter(t=>builds.some(b=>b.target_id===t.id)).toSorted((a,b)=>sortName.compare([a.environment?.distribution,a.environment?.release,a.environment?.arch,a.name].join("/"),[b.environment?.distribution,b.environment?.release,b.environment?.arch,b.name].join("/")));
    const versions=[...new Set(builds.map(b=>b.release))].sort((a,b)=>sortName.compare(b,a));
    const columns=Math.max(1,Math.floor((parent.clientWidth-92)/(matchMedia("(max-width: 900px), (pointer: coarse)").matches ? 38 : 24)));
    const chunks=[];
    for (const group of Map.groupBy(targets,t=>t.environment?.distribution).values()) {
        if (chunks.length && chunks.at(-1).length+group.length<=columns) { chunks.at(-1).push(...group); }
        else { for (let i=0;i<group.length;i+=columns) { chunks.push(group.slice(i,i+columns)); } }
    }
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
                        link.href=buildURL(b.id); cellState(link,b.stage,b.id,b.acknowledged);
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
        writeText(row.children[2],plural(versions.length,"version"));
        const summary=progress(own,row.children[3]), openCount=own.filter(b=>b.attention).length;
        const issues=["failed","blocked"].filter(s=>summary.counts.get(s)).map(s=>({text:summary.counts.get(s)+" "+s,state:s}));
        fields(row.children[4],[summary.ratio,...issues,...openCount ? [openCount+(openCount===1 ? " needs attention" : " need attention")] : []]);
        waveRefs(row.children[5],pageHistory.waves.filter(w=>w.running && w.repositories.includes(repo.id)).map(w=>w.id));
        host.lastChild.hidden=!open;
        syncRows(host.lastChild,open ? versions : [],v=>v,()=>{
            const row=element("div",undefined,"version-summary"); row.append(element("span"),element("a"),element("span"),element("div"),element("div",undefined,"cnt"),element("div")); return row;
        },(node,release)=>{
            const members=own.filter(b=>b.release===release);
            writeText(node.children[1],release.replace("/"," ")); node.children[1].href=url("release",...release.split("/"));
            const summary=progress(members,node.children[3]);
            writeText(node.children[2],summary.supported+" supported"); writeText(node.children[4],summary.ratio);
            waveRefs(node.children[5],[...new Set(members.flatMap(b=>b.tries.at(-1)?.waves || []))]);
        });
    });
}
function tries(parent,build,meta,attempt) {
    const historical=meta!==currentTry(build), now=currentTime();
    const outcome=t=>pageHistory.attempts.has(t.id) ? stageAt(pageHistory.attempts.get(t.id),now) : t.outcome;
    const label=t=>outcome(t)==="built" ? "Built" : outcome(t) ? stateName(outcome(t)) : "Result not loaded";
    const result=section(parent,"try-result",meta ? (historical ? "Historical" : "Current")+" try "+meta.number : "No try recorded");
    const ack=build.changes.findLast(c=>c.attempt_id===meta?.id && c.acknowledgement)?.acknowledgement;
    const legacy=rowStore.tables.attempt_actions.get(JSON.stringify([meta?.id,"acknowledge"]));
    const info=meta ? [{text:label(meta),state:outcome(meta)},attempt?.reason || ""] : [build.reason || stateName(build.stage)];
    if (ack) { info.push("Acknowledged "+(ack.acknowledged_at ? localStamp(ack.acknowledged_at) : missing)+" by "+(ack.acknowledged_by ?? missing)); }
    else if (legacy) { info.push("Acknowledged "+timeText(legacy.acted_at)+" by "+(legacy.acted_by ?? missing)); }
    if (historical) { info.push({text:"Return to current try",href:buildURL(build.id)}); }
    if (!historical && build.blocker) { info.push({text:"Blocked by "+build.blocker,href:buildURL(build.blocker)}); }
    if (attempt?.run) { info.push({text:"GitHub run "+attempt.run_id,href:attempt.run}); }
    fields(result,info);
    const tabs=section(parent,"try-tabs","Tries"), compact=build.tries.length>6 || matchMedia("(max-width: 600px)").matches;
    tabs.parentNode.hidden=build.tries.length<2;
    const tag=compact ? "select" : "div";
    if (tabs.firstChild?.localName!==tag) { tabs.replaceChildren(element(tag)); }
    const picker=tabs.firstChild;
    picker.setAttribute("aria-label","Select a try");
    if (compact) { picker.onchange=()=>{ location.hash=picker.value; }; }
    else { picker.setAttribute("role","tablist"); }
    syncRows(picker,build.tries,t=>t.id,t=>compact ? element("option") : anchor("",buildURL(build.id,t.number)),(node,t)=>{
        const title=tryLabel(t), selected=t===meta;
        if (compact) {
            node.value=buildURL(build.id,t.number); node.selected=selected; writeText(node,title+" · "+label(t));
        } else {
            if (!node.firstChild) { node.append(element("b"),element("span")); }
            writeText(node.firstChild,"Try "+t.number+" · "+label(t)); writeText(node.lastChild,title.slice(("Try "+t.number+" · ").length));
            node.setAttribute("role","tab"); node.setAttribute("aria-selected",String(selected)); node.tabIndex=selected ? 0 : -1;
        }
    });
    picker.onkeydown=compact ? null : event=>{
        const index=build.tries.indexOf(meta), keys={ArrowRight:Math.min(build.tries.length-1,index+1),ArrowLeft:Math.max(0,index-1),Home:0,End:build.tries.length-1};
        if (keys[event.key]!=null) { event.preventDefault(); picker.children[keys[event.key]]?.click(); }
    };
    const phase=section(parent,"try-phase","Recorded time"); phase.className="phase";
    const end=attempt?.completed_at ?? now, parts=attempt ? [["Runner wait",(attempt.claimed_at ?? end)-attempt.dispatched_at,"queued"],...(attempt.claimed_at ? [["Execution",end-attempt.claimed_at,"build_running"]] : [])] : [];
    syncRows(phase,parts.filter(([,seconds])=>seconds>0),([label])=>label,()=>element("i"),(node,[label,seconds,state])=>{
        node.className=state; node.style.flexGrow=seconds; node.title=label+" · "+duration(seconds);
    });
    phase.parentNode.hidden=!phase.childElementCount;
    const facts=section(parent,"try-content","Recorded try");
    facts.parentNode.hidden=!meta;
    if (meta) {
        record(facts,[["Cause",tryLabel(meta)],["Wave",meta.waves.length ? meta.waves.map(id=>({text:"Wave №"+id,href:url("wave",id)})) : "No recorded wave"],
            ["Dispatched",timestamp(attempt.dispatched_at)],["Claimed",attempt.claimed_at==null ? "Not claimed" : timestamp(attempt.claimed_at)],
            ["Completed",attempt.completed_at==null ? "Not completed" : timestamp(attempt.completed_at)]]);
    }
    const frozen=section(parent,"frozen-inputs","Built with");
    syncRows(frozen,attempt?.bound || [],b=>b.output_id,()=>element("div"),(node,b)=>fields(node,[
        {text:b.producer || missing,href:b.producer && b.number ? buildURL(b.producer,b.number) : null}," · revision "+(b.revision ?? missing)]));
    if (!attempt?.bound.length) { writeText(frozen,"None recorded"); }
    const files=section(parent,"package-files","Packages");
    files.parentNode.hidden=attempt?.outcome!=="built";
    if (!files.firstChild) {
        const button=element("button","View recorded package details");
        button.onclick=()=>{ $("dd").open=true; $("dd").querySelector("summary").focus(); $("dd").scrollIntoView(); };
        files.append(button);
    }
}
function childWaves(wave) {
    const attempts=new Set(wave.attempts), children=[];
    for (const w of pageHistory.waves.toSorted((a,b)=>a.id-b.id)) {
        if (attempts.has(w.repeated_attempt_id) && (!Timeline.playback() || w.at!=null && w.at<=Timeline.time())) {
            children.push(w); for (const id of w.attempts) { attempts.add(id); }
        }
    }
    return children;
}
function waveTree(parent,wave,retries,builds,time) {
    const members=snapshot.tries.filter(t=>t.waves.includes(wave.id) && pageHistory.attempts.get(t.id)?.dispatched_at<=time);
    const states=builds.flatMap(b=>b.changes);
    for (const b of builds.filter(b=>!b.displayTry && b.stage!=="unsupported")) {
        const last=b.changes.at(-1), pending=!Timeline.playback() && wave.running;
        const edges=pending ? rowStore.tables.item_pending_parents : rowStore.tables.item_state_change_parents;
        const parents=[...edges.values()].filter(p=>pending ? p.item_id===b.item_id : p.state_change_id===last?.id).map(p=>p.parent_attempt_id);
        members.push({id:"pending/"+b.item_id,item_id:b.item_id,kind:"build",parents,event_id:pending ? b.pending_event_id : last?.event_id,pending:b});
    }
    const ids=new Set(members.map(t=>t.id)), groups=new Map(), owners=new Map(), publishedBy=new Map();
    for (const change of rowStore.tables.availability_changes.values()) {
        const producer=rowStore.tables.outputs.get(change.output_id)?.artifact_attempt_id;
        if (change.at<=time && producer && change.available && change.publication_id && change.attempt_id && (!publishedBy.has(producer) || publishedBy.get(producer).id>change.id)) { publishedBy.set(producer,change); }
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
            const pub=meta?.publication_id;
            row.className="node "+(pub ? "pub" : g.kind); row.dataset.writer=meta && !g.build ? meta.id : "";
            fields(row.firstChild,g.wave ? [{text:"↻ wave №"+g.wave.id,href:url("wave",g.wave.id)},{text:waveLabel(g.wave),className:"kind"}] : g.build ?
                [{text:g.build.release.replace("/"," "),href:url("release",...g.build.release.split("/"))},{text:meta.event_id ? "Build" : "↳ Refresh · subwave",className:"kind"}] :
                [pub ? publicationLink(pub) : "Restore",{text:"Try "+meta.number+" · "+stateName(stageAt(a,time)),state:stageAt(a,time)}]);
            const cells=g.build ? g.members.map(m=>({...m,stage:m.pending?.stage || stageAt(pageHistory.attempts.get(m.id),time,states)})) : [];
            syncRows(row.children[1],cells,m=>m.id,()=>element("a"),(cell,m)=>{
                const id=pageHistory.items.get(m.item_id).id;
                cell.href=m.pending ? url("build",...id.split("/")) : buildURL(id,m.number);
                cell.dataset.attempt=m.pending ? "" : m.id;
                const ack=states.findLast(c=>c.attempt_id===m.id)?.acknowledgement;
                cellState(cell,m.stage,id+(m.pending ? " · Next try" : " · Try "+m.number),ack);
            });
            writeText(row.lastChild,g.build ? progress(cells).ratio : "");
            if (g.parentKeys.length>1) { row.firstChild.append(element("span","Shared · "+g.parentKeys.length+" parents","kind")); }
            if ((g.parentKeys[0] || "root")===key) { draw(li.lastChild,g.key); } else { li.lastChild.replaceChildren(); }
        });
    }
    if (!parent.querySelector(".cause-tree")) { parent.replaceChildren(element("ul",undefined,"cause-tree")); }
    draw(parent.firstChild,"root");
}
function publication(pub,active) {
    const attempts=Map.groupBy(snapshot.tries.filter(t=>t.publication_id),t=>t.publication_id);
    const entries=snapshot.publication_ids.map(id=>{
        const tries=attempts.get(id) || [], latest=tries.at(-1), loaded=rowStore.tables.publications.get(id);
        const status=loaded?.status || latest?.publication_status;
        return {id,key:"pub/"+id,link:publicationLink(id),at:tries[0]?.dispatched_at,status,
            count:latest?.publishes.length,waves:[...new Set(tries.flatMap(t=>t.waves))].map(id=>({text:"Wave №"+id,href:url("wave",id),className:"wave-link"}))};
    });
    for (const w of pageHistory.waves.filter(w=>w.kind==="restore")) {
        entries.push({key:"restore/"+w.id,link:{text:"Restore №"+w.id,href:url("wave",w.id)},at:w.at,status:w.restore_status,waves:waveLabel(w)});
    }
    entries.sort((a,b)=>(b.at ?? -Infinity)-(a.at ?? -Infinity));
    table($("history"),["Operation","State","Waves or restore point","Plan","Started"],entries,r=>r.key,r=>[
        r.link,{text:r.status==="active" && !r.id ? "Restoring" : stateName(r.status),state:r.status},r.waves,
        r.id ? r.count==null ? "Not loaded" : plural(r.count,"build") : "—",timestamp(r.at)]);
    const published=pub.status==="published";
    writeText($("content-title"),published ? "Publication results" : "Planned builds");
    table($("content"),["Build","Target","Try","Result"],pub.plan,r=>r.position,r=>{
        const meta=pageHistory.directory.get(r.attempt_id), item=r.build;
        const status=r.result==="rejected" || pub.status==="failed" ? "failed" : r.result==="published" ? "published" : "built";
        return [item ? {text:item.release.replace("/"," "),href:url("release",...item.release.split("/"))} : missing,
            item ? targetLabel(item) : missing,meta && item ? {text:"Try "+meta.number,href:buildURL(item.id,meta.number)} : missing,
            {text:(r.result || (status==="failed" ? "Publication failed" : "Planned"))+(r.reason ? " · "+r.reason : ""),state:status}];
    });
    const points=snapshot.retained_points.toReversed().map(id=>rowStore.tables.rollback_points.get(id)).filter(Boolean);
    syncRows($("restore-point"),points,p=>p.id,()=>element("option"),(option,p)=>{
        const entry=entries.find(r=>r.id===p.publication_id);
        const size=[...rowStore.tables.rollback_members.values()].filter(r=>r.point_id===p.id).length;
        option.value=p.id; option.title=entry?.at ? fullClock(entry.at) : p.name;
        writeText(option,[entry?.link.text || p.name,entry?.at && localStamp(entry.at).slice(0,16),plural(size,"output")].filter(Boolean).join(" · "));
        option.disabled=active.some(pub=>pub.rotate_point===p.id);
        if (option.disabled) { option.textContent+=" · rotating"; }
    });
    const point=points.find(p=>String(p.id)===$("restore-point").value);
    const reason=!points.length ? "No retained publication" : !point || active.some(p=>p.rotate_point===point.id) ? "Rotation in progress" : "";
    const restore={key:"restore",text:"Restore…",reason,subject:$("restore-point").selectedOptions[0]?.text,body:{target:point?.name},run:()=>{
        const dialog=$("confirm");
        writeText($("scope"),$("restore-point").selectedOptions[0].textContent+" will replace the entire package feed for all consumers. Dispatch will pause.");
        dialog.returnValue="cancel";
        dialog.onclose=()=>{
            if (dialog.returnValue==="restore") {
                if (staleAt!=null) { feedback("Restore not submitted · waiting for live data"); }
                else { submit(restore); }
            }
        };
        dialog.showModal();
    }};
    actions($("restore-actions"),[restore]);
    const busy=active.some(p=>p.status==="active") || pageHistory.slots.some(s=>s.kind!=="build") || pageHistory.waves.some(w=>w.restore_status==="active");
    return pub.status==="failed" ? [{key:"retry",text:"Retry publication",subject:"Publication №"+pub.id,reason:busy ? "A publication or restore is in progress" : "",
        body:{publication:rowStore.tables.documents.get(pub.document_id)?.operation}}] : [];
}
function attention(builds) {
    const failures=builds.filter(b=>b.attention).sort((a,b)=>Number(a.stage==="blocked")-Number(b.stage==="blocked")), groups=new Map();
    for (const [id,state] of selectedFailures) {
        if (!failures.some(b=>b.item_id===id && b.changes.at(-1)?.id===state)) { selectedFailures.delete(id); }
    }
    for (const b of failures) {
        let root=b;
        const seen=new Set();
        while (root.stage==="blocked" && root.blocker && !seen.has(root.item_id)) {
            seen.add(root.item_id);
            const parent=(route.page==="wave" ? builds : pageHistory.builds).find(p=>p.id===root.blocker);
            if (parent && ["failed","blocked","publication failed"].includes(parent.stage) && !seen.has(parent.item_id)) { root=parent; }
        }
        const subject=root.changes.at(-1)?.blocking_subject;
        const key=root.stage==="failed" ? "build/"+root.item_id : root.reason+"/"+JSON.stringify(subject);
        if (!groups.has(key)) { groups.set(key,{key,root,members:[]}); }
        groups.get(key).members.push(b);
    }
    const entries=[...groups.values()], ordered=entries.flatMap(g=>g.members);
    const choose=(b,event,checkbox=false)=>{
        const toggle=event.ctrlKey || event.metaKey || checkbox;
        if (event.shiftKey && ordered.some(b=>b.item_id===selectionAnchor)) {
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
        const external=!g.members.includes(g.root), blocked=g.members.filter(b=>b.stage==="blocked").length;
        group.firstChild.hidden=g.members.length===1 && !external;
        fields(group.firstChild.lastChild,[external ? {text:g.root.id,href:buildURL(g.root.id,g.root.displayTry?.number)} : "Root cause",
            " · "+(g.root.reason || stateName(g.root.stage))+(blocked ? " · "+blocked+" blocked" : "")]);
        syncRows(group.lastChild,g.members,b=>b.item_id,()=>{
            const row=element("div",undefined,"failure"); const input=element("input"); input.type="checkbox";
            row.append(input,element("div"),element("div",undefined,"acts")); return row;
        },(row,b)=>{
            const input=row.firstChild; input.checked=selectedFailures.has(b.item_id); input.disabled=Timeline.playback() || !b.actions.includes("acknowledge");
            input.title=input.disabled ? Timeline.playback() ? "Playback cursor is not at the present" : "Failure is no longer current" : "Select "+b.id; input.setAttribute("aria-label",input.title);
            input.onclick=event=>{ event.stopPropagation(); choose(b,event,true); };
            row.onclick=event=>{ if (!input.disabled && !event.target.closest("a,button,input")) { choose(b,event); } };
            row.classList.toggle("consequence",b.stage==="blocked");
            fields(row.children[1],[{text:b.id,href:buildURL(b.id,b.displayTry?.number)},{text:stateName(b.stage),state:b.stage},
                group.firstChild.hidden && b.reason ? " · "+b.reason : ""]);
            actions(row.lastChild,buildActions(b,b.displayTry || currentTry(b)).filter(a=>a.key!=="rebuild" && (b.stage==="failed" || a.key==="acknowledge")));
        });
    });
    $("selection-tools").hidden=failures.length<2;
    $("attention").hidden=!entries.length && !$("writer-issue").textContent;
    actions($("selection-tools"),entries.length ? [
        {key:"select",text:"Select all",run:()=>{ for (const b of failures) { selectedFailures.set(b.item_id,b.changes.at(-1).id); } render(); }},
        {key:"none",text:"None",run:()=>{ selectedFailures.clear(); render(); }},
        {key:"acknowledge",text:"Acknowledge selected ("+selectedFailures.size+")",reason:selectedFailures.size ? "" : "No failure selected",
            body:{items:[...selectedFailures].map(([id,state_change])=>({item:pageHistory.items.get(id).id,state_change}))}}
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
    else if (build.stage==="build_running") { next=previous==null ? "Running · no recorded estimate" : "Running · estimated remaining "+duration(Math.max(0,build.current?.claimed_at+previous-now)); }
    const facts=next!==stateName(build.stage) && next!==attempt?.reason && next!==build.stage ? [[build.reason ? "Current reason" : "Next for this build",next]] : [];
    if (attempt) {
        const end=attempt.completed_at ?? now;
        facts.push(["Try "+attempt.try+" · runner wait",attempt.claimed_at!=null ? duration(attempt.claimed_at-attempt.dispatched_at) : attempt.completed_at ? "No accepted claim" : "Waiting · "+duration(now-attempt.dispatched_at)]);
        if (attempt.claimed_at!=null) { facts.push(["Execution",duration(end-attempt.claimed_at)]); }
        for (const [name,value] of Object.entries(attempt.timings)) { facts.push([name,duration(value)]); }
    }
    return facts;
}
function targetLabel(build) { return [build.distribution,pageHistory.targets.find(t=>t.id===build.target_id)?.environment?.release,build.architecture].filter(Boolean).join(" · "); }
function targets(parent,builds) {
    table(parent,["Target","State","Try","Wave","Duration"],builds,b=>b.item_id,b=>[
        {text:targetLabel(b),href:buildURL(b.id)},
        {text:stateName(b.stage)+(b.acknowledged ? " · acknowledged" : ""),state:b.stage},
        b.tries.at(-1) ? {text:"Try "+b.tries.at(-1).number,href:buildURL(b.id)} : "No try",
        (b.tries.at(-1)?.waves || []).map(id=>({text:"wave №"+id,href:url("wave",id),className:"wave-link"})),
        b.current ? duration((b.current.completed_at ?? currentTime())-b.current.dispatched_at) : "—"]);
}
const publicationLink=(id,label="Publication")=>({text:label+" №"+id,href:url("publication",id)});
function waveList(host,waves) {
    if (Timeline.playback()) {
        table(host,["Wave","Cause","Started"],waves,w=>w.id,w=>[{text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w),timestamp(w.at)]);
    } else {
        table(host,["Wave","Cause","Started","Duration","Build tries","State"],waves,w=>w.id,w=>{
            const tries=w.attempts.map(id=>pageHistory.directory.get(id)).filter(t=>t?.kind==="build");
            const failed=tries.filter(t=>(pageHistory.attempts.get(t.id) || t).outcome==="failed").length;
            const blocked=w.running && w.items.map(id=>pageHistory.items.get(id))
                .filter(b=>b.stage==="blocked" && w.state_changes.includes(b.state_change)).length;
            return [
                {text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w),timestamp(w.at),
                w.at!=null && (w.running || w.last!=null) ? duration((w.running ? currentTime() : w.last)-w.at) : missing,
                [plural(tries.length,"try","tries"),...failed ? [{text:failed+" failed",state:"failed"}] : [],
                    ...blocked ? [{text:blocked+" blocked",state:"blocked"}] : []],
                {text:w.running ? "Running" : "Settled",state:w.running ? "build_running" : "settled"}];
        });
    }
}
function render() {
    if (snapshot) { anchored(()=>{
        const page=route.page, parts=route.parts, build=pageHistory.builds.find(b=>b.id===parts.slice(0,3).join("/"));
        const release=pageHistory.releases.find(r=>r.id===parts.slice(0,2).join("/")), wave=page==="wave" && snapshot.waves[parts[0]];
        const pub=page==="publication" && pageHistory.publications.find(p=>String(p.id)===parts[0]);
        const writer=pub && [...pageHistory.attempts.values()].findLast(a=>a.document_id===pub.document_id);
        $("admission").hidden=page!=="repository"; $("restore").hidden=page!=="publication"; $("legend").hidden=page!=="repository" || loading;
        if (page==="repository") { fields($("legend"),pipelineOrder.map(state=>({text:stateName(state),className:state}))); }
        const selected=selectedTry(build);
        const selectedAttempt=selected && pageHistory.attempts.get(selected.id);
        const playback=page==="wave" && Timeline.playback();
        const time=playback ? Timeline.time() : currentTime(), clock=localStamp(time);
        writeText($("uptime"),duration(currentTime()-snapshot.daemon_started_at));
        writeText($("hclock"),staleAt!=null ? "" : " · "+(playback ? clock.slice(11) : clock.slice(11,16)+" "+clock.slice(20))); $("hclock").title=fullClock(playback ? Timeline.time() : currentTime());
        document.querySelector(".live").classList.toggle("play",playback);
        if (staleAt==null) { writeText($("connection"),playback ? "Playback" : "Live"); }
        const title=page==="repository" ? parts[0] : page==="release" ? parts.slice(0,2).join("/") : page==="build" ? build ? build.package+" "+build.version+" · "+targetLabel(build) : "Build unavailable" :
            page==="wave" ? "Wave №"+parts[0] : page==="publication" ? "Publication №"+parts[0] : "Overview";
        fields($("crumb"),[{text:"Overview",href:url()},...(build || release ? [{text:build?.repo || release.repository,href:url("repository",build?.repo || release.repository)}] : []),
            ...(build ? [{text:build.release.replace("/"," "),href:url("release",...build.release.split("/"))}] : []),...(page ? [{text:title}] : [])]);
        const absent=(page==="build" && (!build || parts[3] && !selectedAttempt)) || (page==="wave" && !wave) || (page==="publication" && !pub) ||
            (page==="release" && !release) || (page==="repository" && !pageHistory.repositories.some(r=>r.name===parts[0]));
        if (loading || loadError || absent) {
            if (absent && !loading) { loadError ||= "No record for this address"; }
            writeText($("hlText"),title); writeText($("hlRest"),loadError || "Loading"); document.title=title+" · core-ci";
            $("hl").className="hl wait";
            for (const id of ["kpi","attRows","relRows","content","history","dbody"]) { writeText($(id),loadError || "Loading "+title+"…"); }
            for (const id of ["attention","activity","restore","lanes-section","relations","history-section","unsupported","timeline","dd","content-section"]) { $(id).hidden=true; }

        } else {
            $("dd").hidden=$("content-section").hidden=false;
            let own=pageHistory.builds.filter(b=>!page || (page==="repository" && b.repo===parts[0]) ||
                (page==="release" && b.release===parts.slice(0,2).join("/")) || (page==="build" && b===build) ||
                (page==="wave" && wave?.items.includes(b.item_id)));
            if (pub) { own=pub.plan.map(r=>({stage:r.result==="published" ? "published" : r.result==="rejected" ? "failed" : "built"})); }
            if (page==="wave" && wave) {
                own=own.map(b=>{
                    const a=b.attempts.findLast(a=>wave.attempts.includes(a.id) && a.dispatched_at<=time);
                    const changes=b.changes.filter(c=>wave.state_changes?.includes(c.id) && c.at<=time)
                        .map(c=>({...c,acknowledgement:!playback || c.acknowledgement?.acknowledged_at<=time ? c.acknowledgement : null}));
                    const last=changes.at(-1), current=last && last.id===b.state_change;
                    const stage=last && last.state!=="processing" ? last.disposition || last.state : stageAt(a,time,changes);
                    return {...b,stage,changes,reason:last?.reason || "",blocker:pageHistory.items.get(last?.blocker_id)?.id,
                        actions:current ? b.actions : [],displayTry:pageHistory.directory.get(a?.id),acknowledged:Boolean(last?.acknowledgement),
                        attention:playback ? ["failed","blocked","publication failed"].includes(stage) && !last?.acknowledgement : current && b.attention};
                }).filter(b=>b.displayTry || b.changes.length || !playback && wave.running && b.pending_event_id===wave.id);
            }
            const relevantWaves=(wave ? childWaves(wave) : pageHistory.waves.filter(w=>!page || (page==="repository" ?
                w.repositories.includes(pageHistory.repositories.find(r=>r.name===parts[0])?.id) : (page==="release" && w.release_id===release?.release_id) || w.items.some(id=>own.some(b=>b.item_id===id)))))
                .sort((a,b)=>(!playback && Number(b.running)-Number(a.running)) || (b.at || 0)-(a.at || 0) || b.id-a.id);
            const failures=own.filter(b=>b.attention), {counts,completion,problems,supported,outstanding}=progress(own);
            const running=relevantWaves.filter(w=>w.running), dispatch=pageHistory.dispatch;
            const active=pageHistory.publications.filter(p=>["active","retry"].includes(p.status));
            const issues=pageHistory.publications.filter(p=>p.status==="failed" && (!page || p===pub));
            const restore=pageHistory.waves.findLast(w=>w.kind==="restore");
            const failedRestore=(!page || pub || wave===restore) && !playback && restore?.restore_status==="failed";
            const summary=build ? "Current build · "+stateName(build.stage)+(build.current ? " · Try "+build.current.try : "") :
                pub ? stateName(pub.status)+(pub.settled_at ? " · "+timeText(pub.settled_at) : "") :
                (wave ? (playback ? "Playback · "+localStamp(Timeline.time())+" · " : "")+(playback || wave.running ? "Running" : "Settled")+" · " : "")+(wave && !own.length ? "No build activity" : completion);
            const writers=wave ? wave.attempts.map(id=>pageHistory.attempts.get(id)).filter(a=>a?.kind!=="build" && a?.dispatched_at<=time) : [];
            const lastWriter=writers.at(-1);
            const risk=failedRestore || issues.length || pub?.status==="ineligible" || problems || (lastWriter && stageAt(lastWriter,time)==="failed");
            const moving=wave ? playback || wave.running : running.length || active.includes(pub) || !page && active.length;
            const headline=failedRestore || issues.length || failures.length ? "Needs attention" : risk ? "No unacknowledged failure" : "Overview";
            writeText($("hlText"),wave ? title+" · "+waveLabel(wave) : page ? title : headline); document.title=title+" · core-ci";
            $("hl").className="hl "+(risk ? "act" : staleAt!=null ? "wait" : moving ? "run" : outstanding || !supported ? "wait" : "ok");
            const status=[summary];
            const acknowledged=own.filter(b=>b.acknowledged).length;
            if (acknowledged && !build) { status.push(acknowledged+" acknowledged"); }
            if (lastWriter) {
                const id=pageHistory.directory.get(lastWriter.id).publication_id;
                status.push(id ? publicationLink(id,stateName(stageAt(lastWriter,time))+" · publication") : "Restore · "+stateName(stageAt(lastWriter,time)));
            }
            if (!page || running.length && !wave && !pub && !build) { status.push(plural(running.length,"wave")+" running"); }
            if (!playback && snapshot.paused) { status.push("Dispatch paused since "+(dispatch.changed_at ? localStamp(dispatch.changed_at) : missing)+" by "+(dispatch.changed_by ?? missing)); }
            if (!page || pub) {
                if (snapshot.current_publication) { status.push(pub?.id===snapshot.current_publication ? "Currently available" : publicationLink(snapshot.current_publication,"Current publication")); }
                for (const p of active) { if (p!==pub) { status.push(publicationLink(p.id,stateName(p.status))); } }
                for (const w of pageHistory.waves.filter(w=>["waiting","active"].includes(w.restore_status))) {
                    status.push({text:(w.restore_status==="waiting" ? "Restore pending" : "Restoring")+" · wave №"+w.id,href:url("wave",w.id)});
                }
            }
            fields($("hlRest"),status);
            const warnings=issues.flatMap(p=>[publicationLink(p.id,"Publication failed")," · "+(p.reason || "Review publication")]);
            if (failedRestore) { warnings.push({text:"Last restore failed · wave №"+restore.id,href:url("wave",restore.id)}); }
            fields($("writer-issue"),warnings);

            let commands=[];
            if (!page) {
                const restoring=pageHistory.waves.some(w=>["waiting","active"].includes(w.restore_status));
                commands=[{key:"dispatch-paused",text:snapshot.paused ? "Resume" : "Pause",reason:snapshot.paused && restoring ? "A restore is pending" : "",body:{paused:!snapshot.paused}},
                    {key:"reconcile",text:"Reconcile",body:{}}];
            } else if (page==="repository") {
                const tag=$("admit-tag").value;
                commands=[{key:"admit-tag",text:"Admit tag",reason:/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag) ? "" : "Enter a stable vA.B.C tag",body:{repo:parts[0],tag}}];
            } else if (page==="build" && build) { commands=buildActions(build,selected); }
            if (pub) { commands=publication(pub,active); }
            actions($("acts"),commands);
            fields($("kpi"),page==="build" && build ? timingFacts(build,selectedAttempt).map(([label,value])=>({key:label,label,value,className:"tl"})) :
                pub ? [["Builds",pub.plan.length],["Published",counts.get("published")],["Elapsed",writer ? duration((writer.completed_at ?? currentTime())-writer.dispatched_at) : "—"]].map(([label,value])=>({key:label,label,value,className:"tl"})) :
                [...counts].filter(([,n])=>n).map(([state,value])=>({key:state,label:stateName(state),value,className:"k "+state})));
            $("kpi").title=build || pub || !own.length ? "" : own.length+" configured · "+supported+" supported · "+outstanding+" outstanding";
            attention(build || pub ? [] : own);
            const ownIds=new Set(own.map(b=>b.item_id)), upstream=new Set(), downstream=new Set();
            const waveReleases=new Set(wave ? own.map(b=>b.release) : []);
            for (const edge of rowStore.tables.edges.values()) {
                if (ownIds.has(edge.consumer_id) && !ownIds.has(edge.producer_id)) { upstream.add(edge.producer_id); }
                if (ownIds.has(edge.producer_id) && !ownIds.has(edge.consumer_id)) { downstream.add(edge.consumer_id); }
            }
            writeText($("relations").firstChild,playback ? "Relations · present day" : "Relations");
            writeText($("online").previousSibling,playback ? "Current daemon online since " : "Online since ");
            for (const [label,ids,before] of [["dependencies",upstream,true],["dependents",downstream,false]]) {
                const host=section($("relRows"),label,page==="publication" ? before ? "Predecessor" : "Successor" : before ? "↑ Depends on" : "↓ Used by");
                if (page==="publication") {
                    const id=before ? snapshot.publication_ids.findLast(id=>id<pub?.id) : snapshot.publication_ids.find(id=>id>pub?.id);
                    host.className="relation"; fields(host,id ? [publicationLink(id)] : ["None"]);
                } else {
                    const related=pageHistory.builds.filter(b=>ids.has(b.item_id) && !waveReleases.has(b.release));
                    host.parentNode.hidden=!related.length;
                    links(host,related);
                }
            }
            $("relations").hidden=pub ? snapshot.publication_ids.length<2 : !$("relRows").querySelector("section:not([hidden])");
            if (!pub) { writeText($("content-title"),({repository:"Versions × targets",release:"Supported targets",build:"Build result",wave:"Cause tree"})[page] || "Repositories"); }
            if (page==="repository") { matrix($("content"),own); }
            else if (page==="release") {
                targets($("content"),own.filter(b=>b.stage!=="unsupported")); $("content-section").hidden=!supported;
                writeText($("unsupported").firstChild,"Unsupported targets ("+counts.get("unsupported")+")");
                targets($("unsupported").lastChild,own.filter(b=>b.stage==="unsupported"));
            }
            else if (build) { tries($("content"),build,selected,selectedAttempt); }
            else if (page==="wave" && wave) { waveTree($("content"),wave,relevantWaves,own,time); }
            else if (!page) { overview($("content"),own); }
            $("unsupported").hidden=page!=="release" || !counts.get("unsupported");
            $("activity").hidden=Boolean(page || !running.length);
            if (!page) { waveList($("running"),running); }
            const historyRows=page ? relevantWaves : relevantWaves.filter(w=>!w.running);
            const historyCount=pub ? $("history").querySelector("tbody").rows.length : historyRows.length;
            $("history-section").hidden=page==="build" || (!pub && !historyRows.length);
            writeText($("history-title"),(({repository:"Waves that touched this repository",release:"Waves that touched this version",wave:"Subwaves and retry waves",publication:"Publications and restores"})[page] || "Settled waves")+" ("+historyCount+")");
            if (!pub) { waveList($("history"),historyRows); }
            const ack=build?.changes.at(-1)?.acknowledgement;
            const repeated=wave?.repeated_attempt_id && pageHistory.directory.get(wave.repeated_attempt_id);
            const repeatedBuild=repeated && pageHistory.builds.find(b=>b.item_id===repeated.item_id);
            const facts=page==="wave" ? [["Cause",wave?.publication_id ? {text:waveLabel(wave),href:url("publication",wave.publication_id)} : waveLabel(wave)],["Started",timeText(wave?.at)],...(playback ? [["Playback",timeText(time)]] : [["Last activity",timeText(wave.last)]]),
                ...(wave?.repeated_attempt_id ? [["Repeated try",repeatedBuild ? {text:repeatedBuild.id+" · Try "+repeated.number,href:buildURL(repeatedBuild.id,repeated.number)} : "Attempt №"+wave.repeated_attempt_id]] : [])] :
                page==="build" ? [["Identity",selectedAttempt?.identity],["Current try",currentTry(build)?.number],["Current acknowledgement",ack ? (ack.acknowledged_at ? localStamp(ack.acknowledged_at) : missing)+" · "+(ack.acknowledged_by ?? missing) : "No acknowledgement"]] :
                page==="release" ? [["Source commit",release?.source_commit],["Admitted",timeText(release?.admitted_at)],["Admitted by",release?.admitted_by]] :
                page==="repository" ? [["Repository",parts[0]],["Branch",pageHistory.repositories.find(r=>r.name===parts[0])?.branch],["Pinned declaration",pageHistory.repositories.find(r=>r.name===parts[0])?.ci_commit]] :
                pub ? [["State",stateName(pub.status)],["Commit",pub.resulting_commit || "No resulting commit"],["Settled",pub.settled_at ? timeText(pub.settled_at) : "Not settled"]] :
                [["Dispatch",snapshot.paused ? "Paused" : "Enabled"],["Changed",timeText(pageHistory.dispatch?.changed_at)],["Operator",pageHistory.dispatch?.changed_by]];
            if ($("kpi").title) { facts.push(["Target coverage",$("kpi").title]); }
            record(section($("dbody"),"entity-record","Recorded facts"),facts);
            if (!page && modeHistoryLoaded) {
                table(section($("dbody"),"dispatch-history","Dispatch history"),["Changed","Operator","State"],
                    [...rowStore.tables.dispatch_changes.values()].sort((a,b)=>b.id-a.id),r=>r.id,r=>[timeText(r.changed_at),r.changed_by ?? missing,r.paused ? "Paused" : "Enabled"]);
            }
            if (page==="build" && build && $("dd").open) {
                const artifacts=[...rowStore.tables.artifact_splits.values()].filter(r=>r.attempt_id===selected?.id);
                const outputs=new Set([...rowStore.tables.outputs.values()].filter(r=>r.artifact_attempt_id===selected?.id).map(r=>r.id));
                const inventory=[...rowStore.tables.inventory.values()].filter(r=>outputs.has(r.output_id));
                table(section($("dbody"),"artifacts","Build artifacts"),["File","Name","Version","Architecture","SHA-256"],artifacts,r=>r.id,r=>[r.file,r.name,r.version,r.arch,r.sha256]);
                table(section($("dbody"),"inventory","Published files"),["Path","Served SHA-256"],inventory,r=>r.id,r=>[r.path,r.served_sha256]);
                $("dbody").querySelector(".inventory").hidden=!inventory.length;
                $("dbody").querySelector(".artifacts").hidden=!artifacts.length;
            }
            const slots=wave ? wave.attempts.map(id=>pageHistory.attempts.get(id)).filter(a=>a?.dispatched_at<=time && (a.completed_at==null || a.completed_at>time)) : pageHistory.slots;
            syncRows($("lanes"),slots,a=>a.id,()=>{
                const node=element("div"); node.append(element("span",undefined,"kind"),element("span"),element("span",undefined,"lb"),element("span",undefined,"rem")); return node;
            },(node,a)=>{
                node.className="lane"+(a.kind!=="build" ? " writer" : ""); writeText(node.firstChild,a.kind==="build" ? "B" : "W");
                const meta=pageHistory.directory.get(a.id), item=pageHistory.items.get(meta.item_id);
                const claimed=a.claimed_at!=null && a.claimed_at<=time, elapsed=time-(claimed ? a.claimed_at : a.dispatched_at);
                const job=item ? {text:item.id+" · Try "+meta.number,href:buildURL(item.id,meta.number)} : meta.publication_id ? publicationLink(meta.publication_id) : "Restore";
                fields(node.children[1],[job," · "+stateName(stageAt(a,time))]);
                const estimate=!playback && claimed && item && snapshot.last_build_seconds?.[item.package+"/"+item.target];
                const bar=node.children[2]; bar.hidden=!estimate;
                if (!bar.firstChild) { bar.append(element("i")); }
                bar.firstChild.style.width=estimate ? Math.min(100,elapsed*100/estimate)+"%" : "0%";
                bar.title=estimate ? "Estimate from the last recorded build: "+duration(estimate) : "";
                writeText(node.lastChild,duration(elapsed));
            });
            $("lanes-section").hidden=page ? !wave || !slots.length : false;
            writeText($("capacity"),wave ? "Runners in this wave" : "Runner lanes · "+slots.length+" of "+snapshot.capacity+" occupied · "+(snapshot.capacity-slots.length)+" available");
            Timeline.draw();
        }
    }); }
}
function projectRows() { pageHistory=rowStore.history(snapshot); }
function setConnection(text) {
    staleAt=text==="Live" ? null : snapshot && currentTime();
    anchored(()=>{
        document.querySelector(".live").classList.toggle("stale",text!=="Live");
        if (staleAt!=null) { writeText($("hclock"),""); }
        writeText($("connection"),staleAt==null ? text : text+" · Stale · last sync "+localStamp(snapshot.generated_at).slice(11));
    });
}
function receive(event) {
    const data=JSON.parse(event.data), initial=event.type==="snapshot", first=!snapshot;
    if (!initial && (!snapshot || event.lastEventId!==snapshot.run+":"+data.version || data.version!==snapshot.version+1)) { connect(); }
    else {
        receivedAt=performance.now();
        const {rows,keys,actions,...metadata}=data;
        if (initial) {
            if (first || metadata.run!==snapshot.run) { pieces.clear(); }
            rowStore=new DashboardRows(data); snapshot={...metadata,actions:actions || {}};
            modeHistoryLoaded=false;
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
        else if (route.page==="wave" && metadata.waves?.[route.parts[0]]?.running===false) { navigate(false); }
        else if (!renderFrame) { renderFrame=requestAnimationFrame(()=>{ renderFrame=0; render(); }); }
    }
}
function connect(resume) {
    setConnection(events ? "Reconnecting…" : "Connecting"); events?.close();
    events=new EventSource("/events"+(resume ? "?resume="+encodeURIComponent(resume) : ""));
    events.onopen=()=>setConnection(snapshot ? "Synchronizing" : "Loading");
    events.addEventListener("snapshot",receive); events.addEventListener("patch",receive);
    events.addEventListener("caught-up",event=>{ if (JSON.parse(event.data)===snapshot?.run+":"+snapshot?.version) { setConnection("Live"); render(); } });
    events.onerror=()=>{ setConnection(events.readyState===EventSource.CLOSED ? "Disconnected · reload to reconnect" : "Reconnecting…"); render(); };
}
async function loadDetails() {
    if ($("dd").open && !detailsLoading) {
        detailsLoading=true; writeText($("dsum"),"Loading…");
        try {
            if (!route.page && !modeHistoryLoaded) {
                rowStore.apply(await loadRows("dispatch-changes"),true); modeHistoryLoaded=true;
            } else if (route.page==="build") {
                const meta=selectedTry(pageHistory.builds.find(b=>b.id===route.parts.slice(0,3).join("/")));
                if (meta) { await loadAttempt(meta,true); }
            }
            writeText($("dsum"),""); projectRows(); render();
        } catch (error) { writeText($("dsum"),error.message); }
        detailsLoading=false;
    }
}
$("admit-tag").oninput=render; $("restore-point").onchange=render;
$("dd").ontoggle=loadDetails;
$("toast").onclick=()=>$("toast").hidePopover();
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
