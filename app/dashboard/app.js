"use strict";

const $=id=>document.getElementById(id);
const sortName=new Intl.Collator(undefined,{numeric:true});
const localTimestamp=new Intl.DateTimeFormat("sv-SE",{dateStyle:"short",timeStyle:"long",hourCycle:"h23"});
const browserZone=localTimestamp.resolvedOptions().timeZone;
const localStamp=t=>localTimestamp.format(t*1000);
const fullClock=t=>localStamp(t)+" ("+browserZone+")";
const localDate=t=>localStamp(t).slice(0,19).replace(" ","T");
const missing="not recorded before 2.1.0";
const stages={paused:"Paused",canceled:"Canceled",planned:"Planned",rejected:"Rejected",requeued:"Queued for retry",publishing:"Publishing",restoring:"Restoring",superseded:"Superseded",active:"Publication in progress",retry:"Retry pending",restored:"Restored",ineligible:"No longer eligible",unknown:"Unknown",build_running:"Building",queued_on_github:"Waiting for a GitHub runner",processing:"Building",enrolled:"Waiting",queued:"Queued",waiting:"Waiting",built:"To publish",published:"Published",failed:"Failed",blocked:"Blocked",unsupported:"Unsupported","publication failed":"Publication failed"};
history.scrollRestoration="manual";
let snapshot,rowStore,pageHistory,events,receivedAt,renderFrame,viewSerial=0,loading=false,pointerRow;
let route={page:"",parts:[]};
let detailsLoading=false,loadError,staleAt;
const pending=new Set();
let selectionAnchor=null,modeHistoryLoaded=false;
const pieces=new Map(),expanded=new Map(),selectedFailures=new Map();
const currentTime=()=>staleAt ?? snapshot.generated_at+Math.floor((performance.now()-receivedAt)/1000);
const url=(...parts)=>{
    if (parts[0]==="release" || parts[0]==="build") {
        const [version,number]=parts[2].split("+check.");
        if (number) { parts.splice(2,1,"check","v"+version,number); }
    }

    return "#/"+parts.map(encodeURIComponent).join("/");
};
const versionLabel=(r,prefix="")=>r.check_number ? "check/v"+r.version+" · Check №"+r.check_number : prefix+r.version;
const buildLabel=b=>b?.check_number ? b.package+"/"+versionLabel(b)+"/"+b.target : b?.id;
const itemLabel=id=>id.includes("+check.") ? buildLabel(pageHistory.builds.find(b=>b.id===id)) || id : id;
const buildURL=(id,number)=>{
    const selected=number ?? currentTry(pageHistory?.builds.find(b=>b.id===id))?.number;
    return selected==null ? url("build",...id.split("/")) : url("build",...id.split("/"),"try",selected);
};
const stateName=state=>stages[state] || state || "Unknown";
const plural=(n,one,many=one+"s")=>n+" "+(n===1 ? one : many);
const timeText=t=>t==null ? missing : fullClock(t);
const timestamp=t=>t==null ? missing : {text:localStamp(t).slice(0,19),title:fullClock(t)};
function duration(value) {
    const seconds=Math.max(0,Math.floor(value)), minutes=Math.floor(seconds/60);
    return minutes>=60 ? Math.floor(minutes/60)+" h "+minutes%60+" m" : minutes+" m "+seconds%60+" s";
}
function element(tag,text=[],className="") {
    const node=Object.assign(document.createElement(tag),{className});
    node.append(...[text].flat());
    return node;
}
function writeText(node,text) {
    const value=String(text ?? "—");
    if (node.textContent!==value) { node.textContent=value; }
}
function syncRows(parent,entries,keyOf,create,update) {
    if (parent.firstChild?.nodeType===Node.TEXT_NODE) { parent.replaceChildren(); }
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
const line=(cls,content)=>element("div",element("div",content,"line"),cls);
function fields(host,values) {
    const parent=host.firstChild?.classList?.contains("line") ? host.firstChild : host;
    const field=v=>element(v.href ? "a" : "span",v.label ? [element("span"),element("b")] : undefined);
    syncRows(parent,values,(v,i)=>(v.href ? "link/" : "")+(v.key ?? i),field,(node,v)=>{
        if (v.label) {
            writeText(node.firstChild,v.label); writeText(node.lastChild,v.value);
        } else if (typeof v==="string" && v.length>180 && parent.closest(".try-result,#writer-issue")) {
            if (!node.firstElementChild || node.title!==v) { node.replaceChildren(element("details",[element("summary",v.slice(0,160)+"…"),element("p",v)])); }
        } else {
            if (v.href) { node.href=v.href; }
            writeText(node,v.text ?? v);
        }
        node.className=v.className || (v.state ? "state "+v.state : "");
        node.title=v.title ?? (v.label ? v.label+": "+v.value : typeof v==="string" ? v : node.textContent);
        if (v.label) { node.dataset.measure=v.label; node.setAttribute("aria-label",node.title); }
    });
}
const record=(parent,entries)=>table(parent,["Fact","Value"],entries,([label])=>label,entry=>entry.map(value=>value ?? missing),"facts");
const groupBox=()=>element("details",[element("summary",[line(),element("span",[],"cnt")]),element("div")],"grouped");
const groups=(parent,rows,by,draw,unit)=>syncRows(parent,[...Map.groupBy(rows,by)],([key])=>key,groupBox,(box,[key,members])=>{
    fields(box.firstChild.firstChild,[unit ? key : releaseLink(members[0])]);
    writeText(box.firstChild.lastChild,unit ? plural(members.length,unit) : progress(members).ratio);
    if (box.open) { draw(box.lastChild,members); } else { box.lastChild.replaceChildren(); }
});
const chronology=(host,headers,rows,key,cells)=>groups(host,rows,r=>(r.at ?? r.changed_at)==null ? "Date unknown" : localStamp(r.at ?? r.changed_at).slice(0,10),
    (body,batch)=>table(body,headers,batch,key,cells),"event");
function table(parent,headers,rows,keyOf,cells,style="list") {
    let grid=parent.firstElementChild;
    if (!grid || grid.tHead.rows[0].cells.length!==headers.length) {
        const head=element("thead",element("tr",headers.map(label=>element("th",label,"col-"+label.toLowerCase()))));
        grid=element("table",[head,element("tbody")],style);
        parent.replaceChildren(grid);
    }
    syncRows(grid.tBodies[0],rows,keyOf,()=>element("tr"),(tr,row)=>{
        syncRows(tr,cells(row),(_,i)=>i,()=>element("td",line()),(td,value,i)=>{
            td.dataset.label=headers[i]; fields(td.firstChild,Array.isArray(value) && value.length ? value : [Array.isArray(value) ? "—" : value ?? "—"]);
        });
    });
}
function section(parent,name,label,fold=false) {
    if (!parent.childElementCount && parent.textContent) { parent.replaceChildren(); }
    const host=parent.querySelector(":scope > ."+name) || parent.appendChild(element(fold ? "details" : "section",[element(fold ? "summary" : "h3"),element("div")],name));
    writeText(host.firstChild,label);
    return host.lastChild;
}
// Keep the remainder after viewport scrolling, including clamping at the document edge.
function anchored(work) {
    const focus=document.activeElement, chosen=focus && !focus.matches("body,html") ? focus : pointerRow;
    const prior=chosen?.getClientRects().length ? chosen.getBoundingClientRect().top : null;
    work();
    if (prior!=null && chosen.getClientRects().length) {
        document.body.style.translate="";
        window.scrollBy(0,chosen.getBoundingClientRect().top-prior);
        document.body.style.translate="0px "+(prior-chosen.getBoundingClientRect().top)+"px";
    }
}
function waveLabel(wave) {
    let cause="unknown cause";
    if (wave) {
        if (wave.kind==="retry" || wave.kind==="automatic rebuild enabled") { cause=wave.kind+" by "+(wave.started_by ?? missing); }
        else if (wave.kind==="admission") {
            const release=pageHistory.releases.find(r=>r.release_id===wave.release_id);
            cause="tag "+(release ? versionLabel(release,"v")+" · "+release.package : missing);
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
function tryCause(meta) {
    const wave=meta?.event_id && snapshot.waves[String(meta.event_id)];
    const repeats=meta?.parents?.some(id=>pageHistory.directory.get(id)?.document_id===meta.document_id);
    const cause=wave ? waveLabel(wave) : repeats ? "automatic retry" : meta?.parents?.length ? "refresh" : "unknown cause";
    return (meta.waves.length ? meta.waves.map(id=>"wave №"+id).join(", ") : "no recorded wave")+" · "+cause;
}
const requests=new Map();
function loadRows(path) {
    const store=rowStore, key=snapshot.run+"/"+snapshot.version+"/"+path;
    if (!requests.has(key)) {
        const response=fetch("/api/"+path).then(async response=>{
            if (!response.ok) { throw new Error("Could not load "+path+" ("+response.status+")"); }
            const detail=parseWire(await response.text());
            if (store!==rowStore) { throw new Error("State was reloaded"); }
            return detail;
        });
        requests.set(key,response.finally(()=>requests.delete(key)));
    }
    return requests.get(key);
}
async function loadPiece(id) {
    const wave=snapshot.waves[id], key=snapshot.run+"/2/"+id, store=rowStore;
    if (!wave.running) {
        if (!pieces.has(key)) {
            pieces.set(key,loadRows("waves/"+id+"?representation=2").catch(error=>{ pieces.delete(key); throw error; }));
        }
        const {rows}=await pieces.get(key);
        if (rowStore===store) {
            store.apply(rows,true);
            wave.state_changes=(rows.item_state_changes || []).map(([key])=>key[0]);
        }
    }
}
const currentTry=build=>pageHistory.directory.get(build?.current?.id) ?? build?.tries.at(-1);
const selectedTry=build=>route.parts[3]==="try" ? build?.tries.find(t=>t.number===routeId(route.parts[4])) : currentTry(build);
async function loadAttempt(meta,packages=false) {
    const origin=snapshot.tries.find(t=>t.document_id===meta.document_id);
    const roots=new Set([...meta.waves,...origin.waves]);
    if (roots.size===1) { await loadPiece(roots.values().next().value); }

    if (packages || roots.size!==1 || !origin.waves.length || !rowStore.tables.attempts.has(meta.id)) {
        const store=rowStore;
        store.apply((await loadRows("tries/"+meta.id)).rows,true);
    }
}
function parseRoute() {
    const [page,...parts]=location.hash.slice(2).split("/").map(decodeURIComponent);
    if ((page==="release" || page==="build") && parts[1]==="check" && /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(parts[2]) && /^[1-9][0-9]*$/.test(parts[3])) {
        parts.splice(1,3,parts[2].slice(1)+"+check."+parts[3]);
    }
    const parsed=["repository","release","build","wave","publication"].includes(page) ? {page,parts} : {page:"",parts:[]};
    if (parsed.page==="publication" && !parts[0]) { parsed.parts=[String(snapshot?.current_publication ?? snapshot?.publication_ids.at(-1) ?? "")]; }
    if (parsed.page==="build" && parts[3]!=="try") { parsed.parts=parts.slice(0,3); }
    return parsed;
}
async function navigate(reset=true) {
    const serial=++viewSerial, previous=route;
    route=parseRoute();
    const refocus=document.activeElement?.closest(".try-tabs") && route.page==="build" && previous.parts.slice(0,3).join("/")===route.parts.slice(0,3).join("/");
    const address=new URL(location.href);
    const changed=previous.page!==route.page || previous.parts.join("/")!==route.parts.join("/");
    if (reset && changed && (route.page!=="wave" || !address.searchParams.has("t"))) { document.body.style.translate=""; window.scrollTo(0,0); }
    if (route.page!=="wave") { address.search=""; history.replaceState(null,"",address); }
    Timeline.open(route.page==="wave" ? routeId(route.parts[0]) : null);
    loadError=null;
    if (reset) {
        pointerRow=null;
        for (const panel of document.querySelectorAll("main details")) { panel.open=false; }
        $("locate").value=""; $("all-repos").checked=false;
        $("supported").checked=true; $("unsupported").lastChild.replaceChildren();
        $("admit-tag").value=""; writeText($("dsum"),"");
        $("content-section")[route.page==="wave" ? "after" : "before"]($("lanes-section"));
        $("history-section")[route.page==="wave" ? "after" : "before"]($("relations"));
        for (const id of ["acts","kpi","attRows","selection-tools","relRows","content","history","dbody","lanes"]) { $(id).replaceChildren(); }
        selectedFailures.clear(); loading=true; render();
    }
    try {
        const id=routeId(route.parts[0]);
        if (route.page==="wave" && snapshot.waves[id]) { await loadPiece(id); }
        if (route.page==="build") {
            const build=pageHistory.builds.find(b=>b.id===route.parts.slice(0,3).join("/")), meta=selectedTry(build);
            if (meta && meta.id!==build.current?.id) { await loadAttempt(meta); }
        }
        if (route.page==="publication" && id && !rowStore.tables.publications.get(id)?.status) {
            rowStore.apply((await loadRows("publications/"+id)).rows,true);
        }
        if (serial===viewSerial) { pageHistory=rowStore.history(snapshot); loading=false; render(); if ($("dd").open) { loadDetails(); } }
        if (serial===viewSerial && refocus && document.activeElement===document.body) { document.querySelector('.try-tabs select')?.focus({preventScroll:true}); }
    } catch (error) { if (serial===viewSerial) { loading=false; loadError=error.message; render(); } }
}
function feedback(message) {
    writeText($("toast").firstChild,message);
    $("toast").showPopover();
}
async function submit(e) {
    const {key:name,body}=e;
    const label=e.text+" · "+((body.item && itemLabel(body.item)) || body.repo || e.subject || (body.items ? "selected failures" : "CI system"));
    for (const scope of e.scopes) { pending.add(scope); } feedback("Submitting "+label+"…"); render();
    let sending=false;
    try {
        if (body.expected_canceled_event_id) {
            const detail=await loadRows(e.detail);
            if (detail.expected_canceled_event_id!==body.expected_canceled_event_id || !detail.actions.includes(name)) {
                throw new Error("Canceled intent changed");
            }
        }
        sending=true;
        const response=await fetch("/api/"+name,{method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},body:commandBody(body)});
        const result=parseWire(await response.text());
        feedback(label+" · "+(response.ok ? "Request accepted" : response.status>=500 ? "Outcome unknown" : "Request rejected")+" · "+result.message);
    } catch {
        feedback(label+(sending ? " · Outcome unknown. Check the current state before trying again." :
            " · Not submitted. Review the current intent."));
    }
    for (const scope of e.scopes) { pending.delete(scope); } render();
}
function actions(parent,entries) {
    syncRows(parent,entries,e=>e.body?.dispatch || e.key,()=>element("span",[element("button"),element("span")],"action"),(row,e)=>{
        const button=row.firstChild;
        e.scopes=e.body?.items?.map(b=>"acknowledge/"+b.item) || [e.key+"/"+(e.body?.item || e.body?.publication || e.body?.repo || e.body?.wave || "")];
        const reason=Timeline.playback() ? "Playback cursor is not at the present" : staleAt!=null ? "Waiting for live data" :
            e.scopes.some(s=>pending.has(s)) ? "Submitting…" : e.reason || "";
        button.className="btn"+(e.key==="restore" || e.body?.dispatch==="canceled" ? " warn" : e.key==="retry" ? " pri" : "");
        writeText(button,e.text); button.disabled=Boolean(reason); button.title=reason || e.text;
        button.onclick=e.run || (()=>submit(e)); button.setAttribute("aria-description",button.title); writeText(row.lastChild,reason);
    });
}
function repeatCondition(id,verb) {
    const wave=pageHistory.repeats.get(id);
    return wave?.dispatch==="canceled" && wave.requested_action===verb ? wave.id : undefined;
}
function buildActions(build,meta) {
    const current=!Timeline.playback() && currentTry(build)===meta;
    return current ? build.actions.toSorted((a,b)=>Number(a==="acknowledge")-Number(b==="acknowledge")).map(key=>({key,text:{acknowledge:"Acknowledge",rebuild:"Rebuild",retry:"Retry"}[key],
        detail:"builds/"+build.item_id,
        body:key==="acknowledge" ? {item:build.id,state_change:build.changes.at(-1)?.id} : {item:build.id,request:build.current?.request,attempt:build.current?.number,
            expected_canceled_event_id:repeatCondition(build.current?.id,key)}})) : [];
}
function stageAt(attempt,time,changes) {
    let stage="unknown";
    if (attempt?.dispatched_at!=null && attempt.dispatched_at<=time) {
        if (attempt.completed_at!=null && attempt.completed_at<=time) {
            const last=attempt.outcome==="built" && changes?.findLast(c=>c.attempt_id===attempt.id && c.at<=time && ["built","published","failed"].includes(c.state));
            stage=last ? last.disposition || last.state : attempt.outcome || (attempt.run_state==="superseded" ? "superseded" : "unknown");
        } else if (attempt.claimed_at!=null && attempt.claimed_at<=time) {
            stage={publish:"publishing",restore:"restoring",build:"build_running"}[attempt.kind];
        } else { stage="queued_on_github"; }
    }
    return stage;
}
const pipelineOrder=["published","build_running","built","queued_on_github","queued","waiting","failed","blocked","unsupported"];
const reviewState=b=>b.superseded_by ? "superseded" : b.acknowledged ? "acknowledged" :
    !b.attention && ["failed","publication failed","blocked"].includes(b.stage) ? "past" : "";
function progress(builds,bar) {
    const stage=b=>({processing:"build_running",enrolled:"waiting","publication failed":"failed"})[b.stage] || b.stage;
    const tally=key=>new Map([...pipelineOrder.map(s=>[s,0]),...Map.groupBy(builds,key).entries().map(([s,group])=>[s,group.length])]);
    const counts=tally(stage), segments=tally(b=>reviewState(b) || stage(b));
    const supported=builds.length-counts.get("unsupported"), done=counts.get("published"), outstanding=supported-done-(counts.get("canceled") || 0);
    const completion=counts.get("unknown") ? "Publication results incomplete" : supported ? done+" of "+supported+" published" : "No supported targets";
    const open=builds.filter(b=>b.attention).length, replaced=builds.filter(b=>b.superseded_by).length;
    const both=builds.filter(b=>b.acknowledged && b.superseded_by).length, acknowledged=segments.get("acknowledged");
    const outcomes=[...counts].filter(([s,n])=>n && s!=="published" && s!=="unsupported").map(([s,n])=>n+" "+stateName(s).toLowerCase()).join(" · ");
    const overlap=both+" acknowledged";
    const review=[replaced && replaced+" superseded"+(both ? bar ? " ("+overlap+")" : " · including "+overlap : ""),
        acknowledged && acknowledged+(replaced ? " acknowledged separately" : " acknowledged")].filter(Boolean).join(" · ");
    const alert=open ? open+(Timeline.playback() ? " without recorded acknowledgement" : open===1 ? " needs attention" : " need attention") : "";
    if (bar) {
        bar.className="pipeline"; bar.setAttribute("role","img"); bar.hidden=!supported;
        bar.title=[completion,alert,outcomes,review,counts.get("unsupported") && counts.get("unsupported")+" unsupported"].filter(Boolean).join(" · ");
        bar.setAttribute("aria-label",bar.title);
        syncRows(bar,[...segments].filter(([s,n])=>n && s!=="unsupported"),([state])=>state,()=>element("i"),(node,[state,count])=>{ node.className=state; node.style.flexGrow=count; });
    }
    return {counts,segments,supported,outstanding,completion,outcomes,review,alert,replaced,ratio:supported ? (counts.get("unknown") ? "?" : done)+"/"+supported : completion};
}
const waveLinks=ids=>[...new Set(ids)].map(id=>({key:id,text:"wave №"+id,href:url("wave",id),className:"wave-link"+(snapshot.waves[id]?.running ? " running" : "")}));
function outputs(parent,rows,unit) {
    const source=r=>pageHistory.directory.get(rowStore.tables.outputs.get(r.output_id)?.artifact_attempt_id);
    const item=r=>pageHistory.items.get(source(r)?.item_id);
    groups(parent,rows,r=>item(r) ? item(r).package+" "+versionLabel(item(r)) : missing,(body,batch)=>table(body,["Target","Try","Output","Revision"],batch,r=>r.output_id,r=>[
        item(r)?.target || missing,item(r) ? {text:"Try "+source(r).number,href:buildURL(item(r).id,source(r).number)} : missing,
        "№"+r.output_id,rowStore.tables.requests.get(rowStore.tables.outputs.get(r.output_id)?.request_id)?.revision ?? missing]),unit);
}
const targetState=b=>({text:stateName(b.stage)+(b.superseded_by ? " · superseded" : "")+(b.acknowledged ? " · acknowledged" : ""),state:b.stage+" "+reviewState(b)});
const glyph={published:"✓",failed:"×","publication failed":"×",blocked:"!",unsupported:"–",built:"↑",queued:"…",build_running:"▶",queued_on_github:"…",waiting:"○",planned:"◇",rejected:"×"};
function targetCell(link,b) {
    const {state,text}=targetState(b), meta="meta" in b ? b.meta : currentTry(b);
    link.className="cell "+state;
    if (b.id) { link.href=meta?.pending ? url("build",...b.id.split("/")) : buildURL(b.id,meta?.number); }
    link.dataset.attempt=meta?.pending ? "" : meta?.id || "";
    link.title=[buildLabel(b),targetLabel(b),text,reviewState(b)==="past" && "Historical outcome",meta?.number && "Try "+meta.number,...waveLinks(meta?.waves || []).map(w=>w.text),b.reason].filter(Boolean).join(" · ");
    link.setAttribute("aria-label",link.title);
    writeText(link,glyph[b.stage] || "?");
}
function matrix(parent,builds,mode) {
    const axis=b=>repo ? b.target_id : b.architecture || b.target || missing;
    const repo=mode==="repository", availability=mode==="release";
    const row=b=>repo ? b.release : availability ? b.platform || b.distribution : [b.distribution,b.platform].filter(Boolean).join(" ");
    const rows=Map.groupBy(builds,row);
    const visible=b=>b.stage!=="unsupported" || (!availability && (!repo || !$("supported").checked || $("supported").parentNode.hidden));
    const targets=[...Map.groupBy(builds.filter(visible),axis).values()].map(g=>g[0]);
    const touch=matchMedia("(max-width: 900px), (pointer: coarse)").matches;
    const pitch=touch ? 54 : repo ? 24 : 76;
    const columns=Math.max(1,Math.floor((parent.clientWidth-92)/pitch));
    const chunks=[];
    for (let i=0;i<targets.length;i+=columns) { chunks.push(targets.slice(i,i+columns)); }
    syncRows(parent,chunks,chunk=>axis(chunk[0]),()=>element("table",[element("thead",element("tr")),element("tbody")],repo ? "matrix" : "matrix availability"),(grid,chunk)=>{
        grid.style.width=(92+chunk.length*pitch)+"px";
        const platform=repo && chunk.every(t=>t.platform===chunk[0].platform) && chunk[0].platform;
        const labels=[platform || (repo ? "Version" : "Release"),...chunk.map(b=>repo ? platform ? b.architecture : [b.platform,b.architecture].join(" · ") : axis(b))];
        syncRows(grid.tHead.firstChild,labels,(_,i)=>i,()=>element("th"),(th,label)=>writeText(th,label));
        syncRows(grid.tBodies[0],[...rows].filter(([,items])=>repo || items.some(b=>visible(b) && chunk.some(t=>axis(b)===axis(t)))),([key])=>key,()=>element("tr"),(tr,[key,items])=>{
            syncRows(tr,[null,...chunk],t=>t ? axis(t) : "label",()=>element("td"),(td,t)=>{
                const matches=t && items.filter(b=>axis(b)===axis(t));
                if (!t) { fields(td.firstChild || td.appendChild(line()),[repo ? releaseLink(items[0],versionLabel(items[0])) : key]); }
                else if (matches.length) { td.ariaLabel=null; td.title=""; syncRows(td,matches,b=>b.meta?.id ?? b.id,()=>element("a"),targetCell); }
                else { writeText(td,"·"); td.ariaLabel=td.title=availability || repo ? "No target configured" : "No entry in this group"; }
            });
        });
    });
}
const releaseLink=(b,text=b.package+" "+versionLabel(b))=>({text,href:url("release",...b.release.split("/"))});
const summaryRow=kind=>element(kind==="version" ? "div" : "summary",[line("name"),line("size"),element("div"),
    element("span",undefined,"cnt"),line("results"),line("refs")],"coverage-row "+kind+"-summary");
function summarize(row,label,builds,waves=[],fold=false) {
    let size="";
    if (fold && builds.length) {
        if (row.parentNode.open) {
            size=plural(new Set(builds.map(b=>b.version)).size,"version");
        } else {
            const active=builds.filter(b=>["build_running","queued_on_github","built","queued","waiting","enrolled"].includes(b.stage));
            const latest=(active.length ? active : builds).reduce((a,b)=>(b.state_change ?? 0)>(a.state_change ?? 0) ? b : a);
            builds=builds.filter(b=>b.release===latest.release);
            size=versionLabel(latest,"v");
            if (row.classList.contains("repository-summary")) {
                const wave=latest.pending_event_id || latest.changes.at(-1)?.event_id || currentTry(latest)?.waves.at(-1);
                waves=wave ? [wave] : [];
            }
        }
    }
    row.classList.toggle("scoped",Boolean(size));
    const [name,total,bar,count,results,refs]=row.children, stats=progress(builds,bar);
    fields(name,[label]);
    fields(total,[size || plural(stats.supported,"target")]);
    writeText(count,stats.supported ? stats.ratio : "—");
    fields(results,[stats.alert && {text:stats.alert,className:"act"},[stats.outcomes || (stats.supported ? "All published" : stats.ratio),stats.review].filter(Boolean).join(" · ")].filter(Boolean));
    fields(refs,waveLinks(waves));
    return stats;
}
const versions=(parent,builds)=>syncRows(parent,[...Map.groupBy(builds,b=>b.release)],([id])=>id,()=>summaryRow("version"),(row,[id,items])=>
    summarize(row,releaseLink(items[0],versionLabel(items[0])),items,items.flatMap(b=>currentTry(b)?.waves || [])));
const outstanding=b=>!reviewState(b) && !["published","unsupported","unknown","planned"].includes(b.stage);
function overview(parent,builds) {
    const byRepo=Map.groupBy(builds,b=>b.repo), repos=pageHistory.repositories, query=$("locate").value.trim().toLowerCase();
    const listed=repos.map(r=>({r,items:byRepo.get(r.name) || [],title:r.declaration?.title || r.name,
        waves:pageHistory.waves.filter(w=>w.running && w.dispatch!=="canceled" && w.repositories.includes(r.id)).map(w=>w.id)}));
    const quiet=new Set(listed.filter(({items,waves})=>!waves.length && !items.some(outstanding))), small=$("finder").hidden;
    writeText($("settled-count"),"Show "+quiet.size+" settled");
    const inspecting=new Set([...parent.querySelectorAll(".repository[open],.repository:focus-within")].map(n=>n.dataset.key));
    const visible=x=>small || !quiet.has(x) || inspecting.has(String(x.r.id)) || $("all-repos").checked || query && (x.title+" "+x.r.name).toLowerCase().includes(query);
    syncRows(parent,listed.filter(visible),x=>x.r.id,()=>element("details",[summaryRow("repository"),element("div",[],"versions")],"repository"),(host,{r,items,title,waves})=>{
        summarize(host.firstChild,{text:title,href:url("repository",r.name)},items,waves,true);
        versions(host.lastChild,host.open ? items : []);
    });
}
const acknowledgement=(at,by)=>at==null && by==null ? "Acknowledged · date and operator "+missing : "Acknowledged "+(at==null ? missing : localStamp(at))+" by "+(by ?? missing);
const supersession=b=>({text:"Superseded by "+itemLabel(b.superseded_by),href:buildURL(b.superseded_by)});
function tries(parent,build,meta,attempt) {
    const historical=meta!==currentTry(build), now=currentTime();
    const outcome=t=>pageHistory.attempts.has(t.id) ? stageAt(pageHistory.attempts.get(t.id),now) : undefined;
    const label=t=>outcome(t)==="built" ? "Built" : outcome(t) ? stateName(outcome(t)) : "Result not loaded";
    const result=section(parent,"try-result",meta ? (historical ? "Historical" : "Current")+" try "+meta.number : "No try recorded");
    const ack=build.changes.findLast(c=>historical ? c.attempt_id===meta.id : c.id===build.state_change)?.acknowledgement;
    const legacy=rowStore.tables.attempt_actions.get(JSON.stringify([meta?.id,"acknowledge"]));
    const info=meta ? [{text:label(meta),state:outcome(meta)+" "+(historical && outcome(meta)==="failed" ? "past" : historical ? "" : reviewState(build))},attempt?.reason || ""] : [];
    const output=rowStore.tables.outputs.values().find(o=>o.artifact_attempt_id===meta?.id);
    if (output) { info.push("Published "+localStamp(output.published_at)+(output.effective ? " · Available now" : " · No longer served")); }
    if (!historical) { info.push(nextStep(build,attempt)); }
    if (!historical && build.superseded_by) { info.push(supersession(build)); }
    if (ack) { info.push(acknowledgement(ack.acknowledged_at,ack.acknowledged_by)); }
    else if (legacy) { info.push(acknowledgement(legacy.acted_at,legacy.acted_by)); }
    if (historical) { info.push({text:"Return to current try",href:buildURL(build.id)}); }
    if (!historical && build.blocker) { info.push({text:"Blocked by "+itemLabel(build.blocker),href:buildURL(build.blocker)}); }
    if (attempt?.run) { info.push({text:"GitHub run "+attempt.run_id,href:attempt.run}); }
    fields(result,meta ? info.concat(waveLinks(meta.waves)) : info);
    const tabs=section(parent,"try-tabs","Tries");
    tabs.parentNode.hidden=build.tries.length<2;
    const picker=tabs.firstChild || tabs.appendChild(element("select"));
    picker.setAttribute("aria-label","Select a try");
    picker.onchange=()=>{ location.hash=picker.value; };
    syncRows(picker,build.tries,t=>t.id,()=>element("option"),(node,t)=>{
        node.value=buildURL(build.id,t.number); node.selected=t===meta;
        writeText(node,"Try "+t.number+" · "+label(t)+" · "+tryCause(t));
    });
    const phase=section(parent,"try-phase","Recorded time"); phase.className="phase";
    const end=attempt?.completed_at ?? now;
    const parts=attempt ? [["Runner wait",(attempt.claimed_at ?? end)-attempt.dispatched_at,"queued"]] : [];
    if (attempt?.claimed_at!=null) { parts.push(["Execution",end-attempt.claimed_at,"build_running"]); }
    syncRows(phase,parts.filter(([,seconds])=>seconds>0),([label])=>label,()=>element("i"),(node,[label,seconds,state])=>{
        node.className=state; node.style.flexGrow=seconds; node.title=label+" · "+duration(seconds);
    });
    phase.parentNode.hidden=!phase.childElementCount;
    const facts=section(parent,"try-content","Recorded timing and cause",true);
    facts.parentNode.hidden=!meta;
    const tables=rowStore.tables;
    if (meta) {
        const timings=[...tables.attempt_timings.values()].filter(r=>r.attempt_id===meta.id).map(r=>[r.name,r.seconds]);
        record(facts,[["Cause",tryCause(meta)],["Wave",meta.waves.length ? waveLinks(meta.waves) : "No recorded wave"],
            ...[...parts,...timings].map(([name,value])=>[name,duration(value)]),
            ["Dispatched",timestamp(attempt.dispatched_at)],["Claimed",attempt.claimed_at==null ? "Not claimed" : timestamp(attempt.claimed_at)],
            ["Completed",attempt.completed_at==null ? "Not completed" : timestamp(attempt.completed_at)]]);
    }
    const frozen=section(parent,"frozen-inputs","Frozen inputs for this try");
    const inputs=[...tables.frozen_bindings.values()].filter(r=>r.request_id===meta?.document_id).sort((a,b)=>a.position-b.position);
    outputs(frozen,inputs,"input");
    if (!inputs.length) { writeText(frozen,"None recorded"); }
    const files=section(parent,"package-files","Packages");
    files.parentNode.hidden=attempt?.outcome!=="built";
    const button=files.firstChild || files.appendChild(element("button","View recorded package details"));
    button.onclick=()=>{ $("dd").open=true; $("dd").querySelector("summary").focus(); $("dd").scrollIntoView(); };
}
function childWaves(wave) {
    const attempts=new Set(wave.attempts);
    return pageHistory.waves.toSorted(byId).filter(w=>{
        const linked=attempts.has(w.repeated_attempt_id);
        if (linked) { w.attempts.forEach(id=>attempts.add(id)); }
        return linked;
    });
}
function waveTree(parent,wave,retries,builds,time,members,marks) {
    const states=Map.groupBy(builds.flatMap(b=>b.changes),c=>c.attempt_id);
    for (const b of builds.filter(b=>!b.displayTry && b.stage!=="unsupported")) {
        const last=b.changes.at(-1), pending=!Timeline.playback() && wave.running;
        const edges=pending ? rowStore.tables.item_pending_parents : rowStore.tables.item_state_change_parents;
        const parents=[...edges.values()].filter(p=>pending ? p.item_id===b.item_id : p.state_change_id===last?.id).map(p=>p.parent_attempt_id);
        members.push({id:"pending/"+b.item_id,item_id:b.item_id,kind:"build",parents,event_id:pending ? b.pending_event_id : last?.event_id,pending:b});
    }
    const ids=new Set(members.map(t=>t.id)), groups=new Map(), owners=new Map(), publishedBy=new Map();
    for (const change of rowStore.tables.availability_changes.values()) {
        const producer=rowStore.tables.outputs.get(change.output_id)?.artifact_attempt_id;
        if (change.available && change.publication_id && ids.has(producer) && ids.has(change.attempt_id)) {
            marks.push(change.at);
            if (change.at<=time && (!publishedBy.has(producer) || byId(publishedBy.get(producer),change)>0)) { publishedBy.set(producer,change); }
        }
    }
    for (const meta of members) {
        const build=pageHistory.items.get(meta.item_id);
        const parents=[...new Set((meta.kind==="publish" ? [...meta.parents,...(meta.publishes || [])] : meta.parents.map(id=>{
            return publishedBy.get(id)?.attempt_id ?? id;
        })).filter(id=>ids.has(id)))];
        const key=build ? "build/"+build.release+"/"+parents.join(",") : "writer/"+meta.id;
        if (!groups.has(key)) { groups.set(key,{key,build,parents,members:[],kind:meta.kind}); }
        groups.get(key).members.push(meta); owners.set(meta.id,key);
    }
    for (const w of retries) {
        const key="wave/"+w.id; groups.set(key,{key,parents:[w.repeated_attempt_id],members:[],kind:"retry",wave:w});
        for (const id of w.attempts) { if (!owners.has(id)) { owners.set(id,key); } }
    }
    const children=Map.groupBy([...groups.values()].flatMap(group=>{
        group.parentKeys=[...new Set(group.parents.map(id=>owners.get(id)).filter(key=>key && key!==group.key))];
        return (group.parentKeys.length ? group.parentKeys : ["root"]).map(key=>({key,group}));
    }),edge=>edge.key);
    function draw(host,key) {
        syncRows(host,children.get(key) || [],edge=>edge.group.key,()=>{
            const row=element("summary",[line("who"),element("span",[],"cnt"),element("span",[],"branches")]);
            return element("li",element("details",[row,element("div",[],"cells"),element("ul")]));
        },(li,{group:g})=>{
            const box=li.firstChild, row=box.firstChild, meta=g.members[0], a=meta && pageHistory.attempts.get(meta.id);
            const pub=meta?.publication_id, state=stageAt(a,time), primary=(g.parentKeys[0] || "root")===key;
            const shared=g.parentKeys.length>1 ? [{text:primary ? "Shared · "+g.parentKeys.length+" parents" : "Same shared work",className:"kind"}] : [];
            const via=groups.get(key)?.members[0]?.publication_id;
            row.className="node "+(pub ? "pub" : g.kind); row.dataset.writer=meta && !g.build ? meta.id : "";
            const identity=g.wave ? [{text:"↻ wave №"+g.wave.id,href:url("wave",g.wave.id)},{text:waveLabel(g.wave),className:"kind"}] : g.build ?
                [releaseLink(g.build),{text:meta.event_id ? "Build" : via ? "Refresh via №"+via+" · subwave" : g.parents.length ? "Refresh · subwave" : "Build · cause unknown",className:"kind"}] :
                [pub ? publicationLink(pub) : "Restore",{text:stateName(state)+" · Try "+meta.number,state:state==="failed" && !Timeline.playback() ? "past" : state}];
            const cells=g.build ? g.members.map(m=>{
                const b=builds.find(b=>b.item_id===m.item_id), current=m.pending || b.changes.at(-1)?.attempt_id===m.id;
                const attempt=pageHistory.attempts.get(m.id);
                return {...b,meta:m,stage:m.pending?.stage || stageAt(attempt,time,states.get(m.id)),
                    reason:current ? b.reason : attempt?.completed_at!=null && attempt.completed_at<=time && attempt.reason,
                    attention:current && b.attention,superseded_by:current && b.superseded_by,acknowledged:current ? b.acknowledged : states.get(m.id)?.at(-1)?.acknowledgement};
            }) : [];
            const {ratio,outcomes,review,alert}=progress(cells);
            const branches=primary ? children.get(g.key)?.length : 0, id=wave.id+"/"+key+"/"+g.key;
            draw(box.lastChild,branches ? g.key : null);
            fields(row.firstChild,identity.concat(shared,[alert && {text:alert,className:"act"},outcomes,review].filter(Boolean)));
            writeText(row.children[1],cells.length ? ratio : "");
            writeText(row.lastChild,branches ? "↳ "+branches : "");
            row.title=[outcomes,branches && plural(branches,"branch","branches")].filter(Boolean).join(" · ");
            const leaf=!cells.length && !branches;
            row.tabIndex=leaf ? -1 : 0;
            row.onclick=e=>{
                const toggle=!e.target.closest("a,button");
                if (toggle && leaf) { e.preventDefault(); }
                else if (toggle) { expanded.set(id,!box.open); }
            };
            li.classList.toggle("path",!!(cells.some(outstanding) || a && !g.build && (a.completed_at==null || a.completed_at>time) || li.querySelector("li.path")));
            box.open=!leaf && (expanded.get(id) ?? li.matches(".path"));
            if (box.open) { matrix(row.nextSibling,cells); } else { row.nextSibling.replaceChildren(); }
        });
    }
    if (!parent.firstElementChild) { parent.replaceChildren(element("ul",undefined,"cause-tree")); }
    draw(parent.firstChild,"root");
}
function publication(pub,active,plan) {
    const attempts=Map.groupBy(snapshot.tries.filter(t=>t.publication_id),t=>t.publication_id);
    const entries=snapshot.publication_ids.map(id=>{
        const tries=attempts.get(id) || [], latest=tries.at(-1), loaded=rowStore.tables.publications.get(id);
        return {id,key:"pub/"+id,link:publicationLink(id),at:tries[0]?.dispatched_at,status:loaded?.status ?? "unknown",
            count:latest?.publishes.length,waves:waveLinks(tries.flatMap(t=>t.waves))};
    });
    for (const w of pageHistory.waves.filter(w=>w.kind==="restore")) {
        entries.push({key:"restore/"+w.id,link:{text:"Restore №"+w.id,href:url("wave",w.id)},at:w.at,status:w.restore_status,waves:waveLabel(w)});
    }
    entries.sort((a,b)=>(b.at ?? -Infinity)-(a.at ?? -Infinity));
    chronology($("history"),["Operation","State","Waves or restore point","Plan","Started"],entries,r=>r.key,r=>[
        r.link,{text:r.status==="active" && !r.id ? "Restoring" : stateName(r.status),state:r.status==="failed" ? "past" : r.status},r.waves,
        r.id ? r.count==null ? "Not loaded" : plural(r.count,"build") : "—",timestamp(r.at)]);
    const dated=entries.filter(e=>e.id && e.at!=null), index=dated.findIndex(e=>e.id===pub.id);
    for (const [label,step] of [["Earlier publication",1],["Later publication",-1]]) {
        const host=section($("relRows"),step>0 ? "earlier" : "later",label);
        host.parentNode.hidden=index<0 || !dated[index+step];
        fields(host,host.parentNode.hidden ? [] : [dated[index+step].link]);
    }
    const published=pub.status==="published";
    const retired=[...rowStore.tables.publication_retirements.values()].filter(r=>r.publication_id===pub.id);
    const feed=[...rowStore.tables.outputs.values()].filter(o=>o.effective).length;
    writeText($("content-title"),published ? "Publication results" : plan.length ? "Planned builds" : "Publication plan");
    const content=section($("content"),"operation","This operation only · Current feed contains "+plural(feed,"output"));
    targets(content,plan,"operation");
    const removed=section($("content"),"retired",plural(retired.length,published ? "output retired" : "planned retirement",published ? "outputs retired" : "planned retirements"),true);
    removed.parentNode.hidden=!retired.length;
    outputs(removed,retired,"output");
    const points=snapshot.retained_points.toReversed().map(id=>rowStore.tables.rollback_points.get(id)).filter(Boolean);
    syncRows($("restore-point"),points,p=>p.id,()=>element("option"),(option,p)=>{
        const entry=entries.find(r=>r.id===p.publication_id);
        const size=[...rowStore.tables.rollback_members.values()].filter(r=>r.point_id===p.id).length;
        option.value=p.id; option.title=entry?.at ? "Started "+fullClock(entry.at) : p.name;
        option.disabled=active.some(pub=>pub.rotate_point===p.id);
        writeText(option,[entry?.link.text || p.name,entry?.at && "started "+localStamp(entry.at).slice(0,16),
            plural(size,"output"),option.disabled && "rotating"].filter(Boolean).join(" · "));
    });
    const point=points.find(p=>String(p.id)===$("restore-point").value);
    const reason=!points.length ? "No retained publication" : !point || active.some(p=>p.rotate_point===point.id) ? "Rotation in progress" : "";
    const restore={key:"restore",text:"Restore…",reason,subject:$("restore-point").selectedOptions[0]?.text,body:{target:point?.name},run:()=>{
        const dialog=$("confirm");
        writeText($("scope"),restore.subject+" will replace the entire package feed for all consumers. Dispatch stays paused until you resume it.");
        dialog.returnValue="cancel";
        dialog.onclose=()=>{
            if (dialog.returnValue==="restore") {
                if (staleAt!=null || !snapshot.retained_points.includes(point.id) || rowStore.tables.rollback_points.get(point.id)?.name!==restore.body.target) { feedback("Restore not submitted · check live data and retained points"); }
                else { submit(restore); }
            }
        };
        dialog.showModal();
    }};
    actions($("restore-actions"),[restore]);
    const busy=pageHistory.slots.some(s=>s.kind!=="build") || active.some(p=>p.status==="active") || pageHistory.waves.some(w=>w.restore_status==="active");
    return pub.status==="failed" ? [{key:"retry",text:"Retry publication",subject:"Publication №"+pub.id,reason:busy ? "A publication or restore is in progress" : "",
        detail:"publications/"+pub.id,body:{publication:rowStore.tables.documents.get(pub.document_id)?.operation,
            expected_canceled_event_id:repeatCondition(snapshot.tries.findLast(t=>t.publication_id===pub.id)?.id,"retry")}}] : [];
}
function attention(builds) {
    const scope=route.page==="wave" ? builds : pageHistory.builds;
    const failures=builds.filter(b=>b.attention).sort((a,b)=>Number(b.actions.includes("retry"))-Number(a.actions.includes("retry")) || sortName.compare(a.id,b.id));
    const groups=new Map();
    for (const [id,state] of selectedFailures) {
        if (!failures.some(b=>b.item_id===id && b.changes.at(-1)?.id===state)) { selectedFailures.delete(id); }
    }
    for (const b of failures) {
        let root=b;
        const seen=new Set();
        while (root?.stage==="blocked" && root.blocker && !seen.has(root)) {
            seen.add(root);
            root=scope.find(p=>p.id===root.blocker && ["failed","blocked","publication failed"].includes(p.stage));
        }
        root ||= [...seen].at(-1);
        const key=root.stage==="blocked" ? root.reason+"/"+JSON.stringify(root.changes.at(-1)?.blocking_subject) : root.item_id;
        if (!groups.has(key)) { groups.set(key,{key,root,members:[]}); }
        groups.get(key).members.push(b);
    }
    const entries=[...groups.values()], ordered=entries.flatMap(g=>g.members);
    const select=(members,on=true)=>{
        members.forEach(b=>on ? selectedFailures.set(b.item_id,b.changes.at(-1).id) : selectedFailures.delete(b.item_id));
        render();
    };
    const choose=(b,event)=>{
        const toggle=event.ctrlKey || event.metaKey, had=selectedFailures.has(b.item_id);
        const first=ordered.findIndex(b=>b.item_id===selectionAnchor), last=ordered.indexOf(b);
        if (!toggle) { selectedFailures.clear(); }
        if (event.shiftKey && first>=0) { select(ordered.slice(Math.min(first,last),Math.max(first,last)+1)); }
        else { selectionAnchor=b.item_id; select([b],!toggle || !had); }
    };
    const check=()=>Object.assign(element("input"),{type:"checkbox",title:"Select group"});
    syncRows($("attRows"),entries,g=>g.key,()=>element("section",[element("div"),element("div"),groupBox(),element("label",["Select group ",check()])],"failure-group"),(group,g)=>{
        const input=group.lastChild.lastChild, selected=g.members.filter(b=>selectedFailures.has(b.item_id)).length;
        group.lastChild.hidden=g.members.length<2 || Timeline.playback();
        input.checked=selected===g.members.length; input.indeterminate=selected>0 && selected<g.members.length;
        input.onchange=()=>select(g.members,input.checked);
        const external=!g.members.includes(g.root);
        fields(group.firstChild,external ? [{text:"Blocked by "+buildLabel(g.root),href:url("build",...g.root.id.split("/"))},g.root.reason] : []);
        const reasons=new Set(external ? [g.root.reason] : []);
        const affected=group.children[2], blocked=g.members.filter(b=>b!==g.root);
        affected.hidden=!blocked.length;
        fields(affected.firstChild.firstChild,[plural(blocked.length,"blocked target"),plural(new Set(blocked.map(b=>b.release)).size,"release"),selected+" selected in group"]);
        const show=(host,rows)=>syncRows(host,rows,b=>b.item_id,()=>element("div",[line(),element("div",undefined,"acts"),element("label",check())],"failure"),(row,b)=>{
            const box=row.lastChild.firstChild, reason=b.reason && !reasons.has(b.reason) ? b.reason : "";
            reasons.add(reason);
            box.checked=selectedFailures.has(b.item_id); box.parentNode.hidden=Timeline.playback() || !b.actions.includes("acknowledge");
            box.title="Select "+buildLabel(b); box.setAttribute("aria-label",box.title);
            box.onchange=()=>{ selectionAnchor=b.item_id; select([b],box.checked); };
            row.onclick=event=>{ if (!box.parentNode.hidden && !event.target.closest("a,button,label,summary")) { choose(b,event); } };
            row.classList.toggle("consequence",b.stage==="blocked" && b!==g.root);
            fields(row.firstChild,[{text:stateName(b.stage),state:b.stage},{text:buildLabel(b),href:b.displayTry ? buildURL(b.id,b.displayTry.number) : url("build",...b.id.split("/"))},reason]);
            actions(row.children[1],buildActions(b,b.displayTry || currentTry(b)).filter(a=>a.key==="acknowledge" || a.key==="retry" && b.stage==="failed"));
        });
        show(group.children[1],external ? [] : [g.root]);
        show(affected.lastChild,affected.open ? blocked : []);
    });
    $("selection-tools").hidden=failures.length<2 || Timeline.playback();
    writeText($("attention").firstElementChild,Timeline.playback() ? "Recorded problems" : "Needs attention");
    $("attention").hidden=!entries.length && !$("writer-issue").textContent;
    const items=[...selectedFailures].map(([id,state_change])=>({item:pageHistory.items.get(id).id,state_change}));
    const review=section($("attention").lastChild,"selection","Review selection · "+plural(items.length,"state"),true);
    review.parentNode.hidden=!items.length;
    fields(review,items.map(r=>({text:r.item+" · state №"+r.state_change,href:buildURL(r.item)})));
    actions($("selection-tools"),entries.length ? [
        {key:"select",text:"Select all",run:()=>select(failures)},
        {key:"none",text:"None",run:()=>select(failures,false)},
        {key:"acknowledge",text:"Acknowledge selected ("+selectedFailures.size+")",reason:selectedFailures.size ? "" : "No failure selected",
            body:{items}}
    ] : []);
}
function nextStep(build,attempt) {
    const now=currentTime(), previous=snapshot.last_build_seconds?.[build.package+"/"+build.target];
    let next=build.reason || stateName(build.stage);
    if (build.stage==="waiting") { next=build.blocker ? "" : "Waits for a dependency"; }
    else if (build.stage==="queued") {
        const queued=pageHistory.builds.filter(b=>b.stage==="queued").sort((a,b)=>a.release_id-b.release_id || a.item_id-b.item_id);
        const finish=Math.min(...pageHistory.slots.filter(a=>a.claimed_at && a.build).map(a=>a.claimed_at+snapshot.last_build_seconds?.[a.build.package+"/"+a.build.target]).filter(t=>t>now));
        next="Queue position "+(queued.indexOf(build)+1)+(snapshot.paused ? " · dispatch paused" : Number.isFinite(finish) ? " · next estimated finish in "+duration(finish-now) : "");
    } else if (build.stage==="built") { next="Awaiting publication"; }
    else if (build.stage==="build_running") {
        const remaining=build.current.claimed_at+previous-now;
        next=previous==null ? "No recorded estimate" : remaining>0 ? "Estimated remaining "+duration(remaining) : "Past the last build duration";
    }
    return next===stateName(build.stage) || next===attempt?.reason || next===build.stage ? "" : next;
}
const targetLabel=b=>[b.distribution,b.platform,b.architecture].filter(Boolean).join(" · ");

function targets(parent,builds,mode,consumer) {
    const repo=mode==="repository", links=mode==="links", operation=mode==="operation";
    if (repo) {
        const [highest=[],...rest]=Map.groupBy(builds.toSorted((a,b)=>sortName.compare(b.version,a.version)),b=>b.version).values();
        versions(section(parent,"highest","Highest version"),highest);
        const previous=section(parent,"previous","Previous versions ("+rest.length+")",true);
        previous.parentNode.hidden=!rest.length;
        versions(previous,previous.parentNode.open ? rest.flat() : []);
        parent=section(parent,"comparison","Compare versions by distribution");
    }
    const by=operation ? b=>b.release || missing : consumer ? b=>b.repo : links ? b=>b.package : b=>b.distribution;
    const grouped=Map.groupBy(builds,by);
    const rows=consumer ? snapshot.dependencies.filter(([id])=>id===consumer.id).map(([,id])=>{
        const {name,propagation_paused}=rowStore.tables.repositories.get(id);
        return [name,grouped.get(name) || [],JSON.stringify([consumer.id,id]),propagation_paused];
    }) : [...grouped];
    syncRows(parent,rows,([name,,pair])=>pair || name,()=>element("details",[summaryRow("distribution"),element("div")],"distribution"),(box,[name,members,pair,paused])=>{
        const fresh=!box.firstChild.textContent, body=box.lastChild, issues=members.filter(outstanding);
        const stats=summarize(box.firstChild,operation && members[0].release ? releaseLink(members[0]) : name,members,[],repo || links);
        if (pair) {
            const label=box.querySelector("label") || box.firstChild.appendChild(element("label",[element("input")," Automatic rebuild",element("small")]));
            writeText(label.lastChild,paused ? "Paused by provider" : "");
            label.title="Let changes from this provider trigger a rebuild. All builds still use every required dependency.";
            const input=label.firstChild;
            input.type="checkbox"; input.ariaLabel="Automatic rebuild on changes to "+name;
            input.checked=!rowStore.tables.disabled_rebuilds.has(pair);
            input.disabled=staleAt!=null || pending.has(pair);
            input.onchange=()=>submit({key:"automatic-rebuild",text:input.ariaLabel,scopes:[pair],body:{repo:consumer.name,provider:name,enabled:input.checked}});
        }
        box.hidden=mode==="release" && !stats.supported || repo && $("supported").checked && !$("supported").parentNode.hidden && members.every(b=>b.stage==="unsupported");
        if (fresh && !repo && !links && issues.length) { box.open=true; }
        if (!box.open || box.hidden) { if (!links && body.childElementCount) { body.replaceChildren(); } }
        else if (repo) { matrix(body,members,mode); }
        else if (links) {
            groups(body,members,b=>b.release,(host,rows)=>table(host,["Target","State"],rows,b=>b.id,b=>[{text:b.target,href:buildURL(b.id)},targetState(b)]));
        } else {
            const work=section(body,"exceptions",issues.length ? "Outstanding" : "");
            fields(section(body,"replaced",""),operation ? [...new Set(members.map(b=>b.reason).filter(Boolean))] : members.filter(b=>b.superseded_by).map(supersession));
            syncRows(work,[...Map.groupBy(issues,b=>b.stage)].sort(([s],[t])=>pipelineOrder.indexOf(s)-pipelineOrder.indexOf(t)),([s])=>s,()=>line(),(node,[stage,items])=>{
                const platforms=Map.groupBy(items,b=>operation ? [b.distribution,b.platform].join(" ") : b.platform);
                fields(node,[{text:stateName(stage),state:stage},...[...platforms].map(([p,g])=>[p,g.map(b=>b.architecture || b.target).join(", ")].filter(Boolean).join(" · "))]);
            });
            matrix(section(body,"coverage",""),members,mode);
        }
    });
}

const publicationLink=(id,label="Publication")=>({text:label+" №"+id,href:url("publication",id)});
function activity(slots,blocked) {
    const active=slots.filter(a=>a.claimed_at!=null && a.claimed_at<=Timeline.time()).length;
    const writer=slots.find(a=>a.kind!=="build");
    const state=active ? active+" executing" : slots.length ? "Awaiting runner" : blocked ? blocked+" blocked" : "No active job";
    return writer ? state+(writer.kind==="publish" ? " · publication" : " · restore") : state;
}
function failedTries(tries) {
    const attempts=tries.map(t=>pageHistory.attempts.get(t.id));
    return attempts.some(a=>!a || !("outcome" in a)) ? null : attempts.filter(a=>a.outcome==="failed").length;
}
function waveDispatchLabel(state,slots,held) {
    const parts=[state==="paused" ? "Paused" : "Canceled"];
    if (state==="paused" && held) { parts.push(held+" held"); }
    if (slots) { parts.push(plural(slots,"job")+" finishing"); }
    return parts.join(" · ");
}
function waveList(host,waves) {
    const list=host===$("history") ? chronology : table;
    if (Timeline.playback()) {
        list(host,["Wave","Cause","Started"],waves,w=>w.id,w=>[{text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w),timestamp(w.at)]);
    } else {
        list(host,["Wave","Cause","State","Build tries","Started","Duration"],waves,w=>w.id,w=>{
            const tries=w.attempts.map(id=>pageHistory.directory.get(id)).filter(t=>t?.kind==="build");
            const failed=failedTries(tries);
            const blocks=w.running ? w.items.map(id=>pageHistory.items.get(id)).filter(b=>b.stage==="blocked" && w.state_changes.includes(b.state_change)) : [];
            const blocked=blocks.length, tone=blocks.some(b=>b.attention) ? "blocked" : "past";
            const slots=w.running && pageHistory.slots.filter(a=>a.waves.includes(w.id));
            return [
                {text:"Wave №"+w.id,href:url("wave",w.id)},waveLabel(w),
                w.dispatch==="canceled" || w.running && w.dispatch==="paused" ? {text:waveDispatchLabel(w.dispatch,slots?.length,w.held),state:"past"} :
                w.running ? {text:(host===$("running") ? "" : "Running · ")+activity(slots,blocked),state:!slots.length && blocked ? tone : "running"} : {text:"Settled",state:"settled"},
                [plural(tries.length,"try","tries"),...failed===null ? ["Failures unknown"] : failed ? [{text:failed+" failed",state:"past"}] : [],
                    ...blocked && slots.length ? [{text:blocked+" blocked",state:tone}] : []],
                timestamp(w.at),w.at!=null && (w.running || w.settled_at!=null) ? duration((w.running ? currentTime() : w.settled_at)-w.at) : missing];
        });
    }
}
function render() {
    if (snapshot) { anchored(()=>{
        const page=route.page, parts=route.parts, build=pageHistory.builds.find(b=>b.id===parts.slice(0,3).join("/"));
        const release=page==="release" && pageHistory.releases.find(r=>r.id===parts.slice(0,2).join("/")), wave=page==="wave" && snapshot.waves[parts[0]];
        const pub=page==="publication" && pageHistory.publications.find(p=>String(p.id)===parts[0]);
        const writer=pub && [...pageHistory.attempts.values()].filter(a=>a.document_id===pub.document_id).sort((a,b)=>b.number-a.number)[0];
        $("finder").hidden=!!page || pageHistory.repositories.length<=10;
        $("admission").hidden=page!=="repository"; $("restore").hidden=page!=="publication"; $("legend").hidden=!["repository","release"].includes(page) || loading;
        const selected=selectedTry(build), selectedAttempt=pageHistory.attempts.get(selected?.id);
        const playback=page==="wave" && Timeline.playback();
        const time=Timeline.time(), clock=localStamp(time);
        writeText($("uptime"),duration(currentTime()-snapshot.daemon_started_at));
        writeText($("hclock"),staleAt!=null ? "" : " · "+(playback ? clock.slice(11) : clock.slice(11,16)+" "+clock.slice(20))); $("hclock").title=fullClock(time);
        document.querySelector(".live").classList.toggle("play",playback);
        if (staleAt==null) { writeText($("connection"),playback ? "Playback" : "Live"); }
        const title=page==="repository" ? parts[0] : page==="release" ? release ? release.package+"/"+versionLabel(release) : "Release unavailable" : page==="build" ? build ? build.package+" "+versionLabel(build)+" · "+targetLabel(build) : "Build unavailable" :
            page==="wave" ? "Wave №"+parts[0] : page==="publication" ? "Publication №"+parts[0] : "Overview";
        document.title=title+" · core-ci";
        fields($("crumb"),[{text:"Overview",href:url()},...(build || release ? [{text:build?.repo || release.repository,href:url("repository",build?.repo || release.repository)}] : []),
            ...(build ? [releaseLink(build)] : []),...(page ? [{text:build ? build.target : title}] : [])]);
        const repository=page==="repository" && pageHistory.repositories.find(r=>r.name===parts[0]);
        $("downstream").parentNode.hidden=!repository || loading || Boolean(loadError);
        const absent=(page==="build" && (!build || parts[3] && !selectedAttempt)) || (page==="wave" && !wave) || (page==="publication" && !pub) ||
            (page==="release" && !release) || (page==="repository" && !repository);
        if (loading || loadError || absent) {
            if (absent && !loading) { loadError ||= "No record for this address"; }
            writeText($("hlText"),title); writeText($("hlRest"),loadError || "Loading");
            $("hl").className="hl wait";
            for (const id of ["kpi","attRows","relRows","content","history","dbody"]) { writeText($(id),loadError || "Loading "+title+"…"); }
            for (const id of ["attention","activity","restore","lanes-section","relations","history-section","unsupported","timeline","dd","content-section"]) { $(id).hidden=true; }

        } else {
            $("dd").hidden=$("content-section").hidden=false;
            let own=pageHistory.builds.filter(b=>!page || (page==="repository" && b.repo===parts[0]) ||
                (page==="release" && b.release===parts.slice(0,2).join("/")) || (page==="build" && b===build) ||
                (page==="wave" && wave?.items.includes(b.item_id)));
            if (pub) {
                own=pub.plan.map(r=>({...r.build,meta:pageHistory.directory.get(r.attempt_id),reason:r.reason,
                    stage:r.result || (pub.status==="published" ? "unknown" : "planned"),
                    attention:false,acknowledged:false,superseded_by:null}));
            }
            const attempts=wave ? wave.attempts.map(id=>pageHistory.attempts.get(id)).filter(a=>a?.dispatched_at<=time) : [];
            const retries=wave ? childWaves(wave) : [], marks=retries.map(w=>w.at);
            const visibleRetries=retries.filter(w=>!playback || w.at!=null && w.at<=time);
            const controls=wave ? [...rowStore.tables.wave_changes.values()].filter(c=>c.event_id===wave.id).sort((a,b)=>byId({id:a.sequence},{id:b.sequence})) : [];
            const control=controls.findLast(c=>c.changed_at<=time);
            marks.push(...controls.map(c=>c.changed_at));
            const writers=wave ? [...rowStore.tables.writer_state_changes.values()].filter(c=>c.event_id===wave.id || wave.attempts.includes(c.attempt_id)) : [];
            const writerChange=writers.sort(byId).findLast(c=>c.at<=time);
            if (wave) {
                marks.push(...writers.map(c=>c.at));
                own=own.map(b=>{
                    const a=attempts.findLast(a=>pageHistory.directory.get(a.id).item_id===b.item_id);
                    const history=b.changes.filter(c=>wave.state_changes?.includes(c.id));
                    for (const c of history) { marks.push(c.at,c.acknowledgement?.acknowledged_at); }
                    const changes=history.filter(c=>c.at<=time)
                        .map(c=>({...c,acknowledgement:!playback || c.acknowledgement?.acknowledged_at!=null && c.acknowledgement.acknowledged_at<=time ? c.acknowledgement : null}));
                    const last=changes.at(-1), current=last && last.id===b.state_change;
                    const retry=last?.disposition==="queued" && last.attempt_id===a?.id && visibleRetries.find(w=>w.id===last.event_id);
                    const stage=retry ? "requeued" : last && last.state!=="processing" ? last.disposition || last.state : stageAt(a,time,changes);
                    return {...b,stage:!playback && current && ["paused","canceled"].includes(b.stage) ? b.stage : stage,retry,changes,reason:last?.reason || "",blocker:pageHistory.items.get(last?.blocker_id)?.id,
                        superseded_by:!playback && current && b.superseded_by,actions:current ? b.actions : [],displayTry:pageHistory.directory.get(a?.id),acknowledged:Boolean(last?.acknowledgement),
                        attention:playback ? ["failed","blocked","publication failed"].includes(stage) && !last?.acknowledgement : current && b.attention};
                }).filter(b=>b.displayTry || b.changes.length || !playback && wave.running && b.pending_event_id===wave.id);
            }
            const relevantWaves=(wave ? visibleRetries : pageHistory.waves.filter(w=>!page || (page==="repository" ?
                w.repositories.includes(repository.id) : (page==="release" && w.release_id===release?.release_id) || w.items.some(id=>own.some(b=>b.item_id===id)))))
                .sort((a,b)=>(!playback && Number(b.running)-Number(a.running)) || (b.at || 0)-(a.at || 0) || byId(b,a));
            const {counts,segments,completion,supported,outstanding,review,alert,replaced}=progress(own);
            const current=relevantWaves.filter(w=>w.running && w.dispatch!=="canceled"), running=current.filter(w=>w.dispatch!=="paused"), dispatch=pageHistory.dispatch;
            const active=pageHistory.publications.filter(p=>["active","retry"].includes(p.status));
            const issues=pageHistory.publications.filter(p=>p.status==="failed" && !p.canceled && (!page || p===pub));
            const restore=pageHistory.waves.findLast(w=>w.kind==="restore");
            const failedRestore=(!page || pub || wave===restore) && !playback && restore?.restore_status==="failed" && restore.dispatch!=="canceled";
            const slots=wave ? attempts.filter(a=>a.completed_at==null || a.completed_at>time) : pageHistory.slots;
            const lastWriter=attempts.findLast(a=>a.kind!=="build");
            const settled=wave && !wave.running && (!playback || wave.settled_at!=null && wave.settled_at<=time);
            const summary=build ? "Current build · "+stateName(build.stage)+(build.current ? " · Try "+build.current.try : "") :
                pub ? (pub.status==="active" && writer && !writer.completed_at ? stateName(stageAt(writer,time)) : stateName(pub.status))+(pub.settled_at ? " · "+timeText(pub.settled_at) : "") :
                wave && !own.length ? "No build activity" : completion;
            const resultKnown=writerChange && (!lastWriter || writerChange.at>=(lastWriter.completed_at ?? Infinity));
            const writerStage=resultKnown ? writerChange.state : playback && lastWriter?.completed_at!=null && lastWriter.completed_at<=time ?
                "unknown" : stageAt(lastWriter,time);
            const failedWriter=writerStage==="failed" && (playback || wave?.dispatch!=="canceled") && (playback || failedRestore || pageHistory.publications.some(p=>p.status==="failed" && !p.canceled && p.document_id===lastWriter?.document_id));
            const risk=failedRestore || issues.length || alert || failedWriter;
            const moving=running.length || active.length || pageHistory.waves.some(w=>w.restore_status==="active");
            const remaining=outstanding-replaced, unresolved=segments.get("acknowledged");
            const health=risk ? "Needs attention" : staleAt!=null ? "Stale data" : unresolved ? "Acknowledged problems" :
                !supported ? "No supported targets" : moving ? "Work in progress" : remaining ? "Work pending" : "Healthy";
            writeText($("hlText"),wave ? title+" · "+waveLabel(wave) : page ? title : health);
            $("hl").className="hl "+(risk ? "act" : staleAt!=null || unresolved || (build || release) && replaced ? "wait" : wave ? settled ? "settled" : "run" :
                pub ? pub.status==="published" ? "ok" : "run" : remaining || running.length || !page && moving ? "run" : supported ? "ok" : "wait");
            const status=!page && health===summary ? [] : [summary];
            if (wave) {
                status.unshift(control?.dispatch==="canceled" || control?.dispatch==="paused" && !settled
                    ? waveDispatchLabel(control.dispatch,slots.length,playback ? 0 : wave.held) : settled ? "Settled · final target states" : (playback ? "" : "Running · ")+activity(slots,counts.get("blocked")));
                const failed=failedTries(attempts.filter(a=>a.kind==="build" && a.completed_at!=null && a.completed_at<=time));
                if (failed!==0) { status.push(failed===null ? "Failures unknown" : plural(failed,"failed try","failed tries")); }
                for (const b of own.filter(b=>b.retry)) { status.push({text:"Retry wave №"+b.retry.id,href:url("wave",b.retry.id)}); }
                if (playback) { status.unshift("Playback · "+clock); }
            }
            if (release) {
                const tries=own.filter(b=>b.stage!=="unsupported").map(currentTry);
                if (tries[0] && tries.every(t=>t?.number===tries[0].number)) { status.push("Try "+tries[0].number); }
                status.push(...waveLinks([...running.map(w=>w.id),...tries[0]?.waves.filter(id=>tries.every(t=>t?.waves.includes(id))) || []]));
            }
            if (alert) { status.push({text:alert,className:"act"}); }
            if (!risk && !wave && !build && !unresolved && replaced && staleAt==null) { status.push("No intervention needed · newer versions published"); }
            if (review) { status.push((wave && !playback ? "Now · " : "")+review); }
            if (lastWriter || writerChange) {
                const id=lastWriter ? pageHistory.directory.get(lastWriter.id).publication_id : pageHistory.publications.find(p=>p.document_id===writerChange.document_id)?.id;
                status.push(id ? publicationLink(id,stateName(writerStage)+" · publication") : "Restore · "+stateName(writerStage));
            }
            if (running.length && !wave && !pub && !build && !release) { status.push(plural(running.length,"wave")+" running"); }
            if (!playback && snapshot.paused) { status.push({text:"Dispatch paused since "+timeText(dispatch.changed_at)+" by "+(pageHistory.operator(dispatch) ?? missing),className:"paused"}); }
            if (!page && !snapshot.paused) { status.push("Dispatch enabled"); }
            if (!page || pub) {
                if (pub && pub.id===snapshot.current_publication) {
                    const restored=pageHistory.waves.findLast(w=>w.restored_to_publication_id===pub.id && w.restore_status==="restored");
                    status.push(restored ? {text:"Currently available · restored by wave №"+restored.id,href:url("wave",restored.id)} : "Currently available");
                }
                else if (snapshot.current_publication) { status.push(publicationLink(snapshot.current_publication,"Current publication")); }
                if (pub?.status==="published" && pub.id!==snapshot.current_publication) { status.push("Historical publication"); }
                for (const p of active) { if (p!==pub) { status.push(publicationLink(p.id,p.status==="retry" ? "Publication retry pending" : pageHistory.slots.some(a=>a.document_id===p.document_id && a.claimed_at) ? "Publishing" : "Pending publication")); } }
                for (const w of pageHistory.waves.filter(w=>["waiting","active"].includes(w.restore_status))) {
                    status.push({text:(w.restore_status==="waiting" ? "Restore pending" : "Restoring")+" · wave №"+w.id,href:url("wave",w.id)});
                }
            }
            fields($("hlRest"),snapshot.load_error ? [...status,"Repository discovery failed · "+snapshot.load_error] : status);
            const warnings=issues.flatMap(p=>[publicationLink(p.id,"Publication failed")," · "+[...new Set(p.reason.trim().split("\n"))].join(" ")]);
            if (failedWriter) { warnings.push(writerChange?.reason || lastWriter?.reason || (lastWriter?.kind==="restore" ? "Restore failed" : "Publication failed")); }
            if (failedRestore) { warnings.push({text:"Last restore failed · wave №"+restore.id,href:url("wave",restore.id)}); }
            fields($("writer-issue"),warnings);

            let commands=[];
            if (!page) {
                const restoring=pageHistory.waves.some(w=>["waiting","active"].includes(w.restore_status));
                commands=[{key:"dispatch-paused",text:snapshot.paused ? "Resume" : "Pause",reason:snapshot.paused && restoring ? "A restore is pending" : "",body:{paused:!snapshot.paused}},
                    {key:"reconcile",text:"Reconcile",body:{}}];
            } else if (page==="repository") {
                const tag=$("admit-tag").value, input=$("downstream");
                input.checked=!repository.propagation_paused;
                input.disabled=staleAt!=null || pending.has(repository.id);
                input.onchange=()=>submit({key:"downstream-rebuilds",text:"Trigger downstream rebuilds",subject:repository.name,
                    scopes:[repository.id],body:{provider:repository.name,enabled:input.checked}});
                commands=[{key:"admit-tag",text:"Admit tag",reason:/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag) ? "" : "Enter a stable vA.B.C tag",body:{repo:parts[0],tag}}];
            } else if (wave && !playback && wave.running && wave.dispatch!=="canceled") {
                const choices=wave.dispatch==="paused" ? [["active","Continue"],["canceled","Cancel"]] : [["paused","Pause"],["canceled","Cancel"]];
                commands=choices.map(([dispatch,text])=>({key:"wave-dispatch",text,subject:title,body:{wave:wave.id,dispatch,expected_sequence:wave.sequence ?? 0}}));
            } else if (build) { commands=buildActions(build,selected); }
            if (pub) { commands=publication(pub,active,own); }
            actions($("acts"),commands);
            fields($("kpi"),build ? [] :
                pub ? [["Builds",pub.plan.length],["Published",counts.get("unknown") ? "Unknown" : counts.get("published")],["Elapsed",writer ? duration((writer.completed_at ?? currentTime())-writer.dispatched_at) : "—"]].map(([label,value])=>({key:label,label,value,className:"tl"})) :
                [...counts].filter(([,n])=>n).map(([state,value])=>({key:state,label:settled && state==="queued" ? "Last seen queued" : stateName(state),value,className:"k "+(segments.get(state) ? state : "past")})));
            $("kpi").title=build || pub || !own.length ? "" : own.length+" configured · "+supported+" supported · "+outstanding+" unpublished";
            attention(build || pub ? [] : own);
            const ownIds=new Set(own.map(b=>b.item_id));
            const waveReleases=new Set(wave ? own.map(b=>b.release) : []);
            writeText($("relations").firstChild,playback || build ? "Relations · present day" : "Relations");
            writeText($("online").previousSibling,playback ? "Current daemon online since " : "Online since ");
            for (const [label,name,from,to] of pub ? [] : [["dependencies","↑ Depends on","consumer_id","producer_id"],["dependents","↓ Used by","producer_id","consumer_id"]]) {
                const host=section($("relRows"),label,name);
                const ids=new Set(rowStore.tables.edges.values().filter(e=>ownIds.has(e[from]) && !ownIds.has(e[to])).map(e=>e[to]));
                const related=pageHistory.builds.filter(b=>ids.has(b.item_id) && !waveReleases.has(b.release));
                const consumer=label==="dependencies" && repository;
                targets(host,related,"links",consumer);
                host.parentNode.hidden=!host.childElementCount;
            }
            $("relations").hidden=!$("relRows").querySelector("section:not([hidden])");
            if (!pub) { writeText($("content-title"),({repository:"Versions × targets",release:"Supported targets",build:"Build result",wave:"Cause tree"})[page] || "Repositories · published / supported"); }
            $("supported").parentNode.hidden=page!=="repository" || !supported || !counts.get("unsupported");
            if (!$("legend").hidden) { fields($("legend").lastChild,[...segments].filter(([,n])=>n).map(([state])=>({text:(glyph[state] || "")+" "+stateName(state),className:state}))); }
            if (release || page==="repository") { targets($("content"),own,page); }
            if (release) {
                $("content-section").hidden=!supported;
                writeText($("unsupported").firstChild,"Unsupported targets ("+counts.get("unsupported")+")");
                matrix($("unsupported").lastChild,$("unsupported").open ? own.filter(b=>b.stage==="unsupported") : []);
            } else if (build) { tries($("content"),build,selected,selectedAttempt); }
            else if (wave) { waveTree($("content"),wave,relevantWaves,own,time,attempts.map(a=>pageHistory.directory.get(a.id)),marks); }
            else if (!page) { overview($("content"),own); }
            $("unsupported").hidden=page!=="release" || !counts.get("unsupported");
            $("activity").hidden=Boolean(page || !current.length);
            if (!page) {
                writeText($("activity").querySelector("h2"),current.length===running.length ? "Running waves" : "Current waves");
                waveList($("running"),current);
            }
            const historyRows=page ? relevantWaves : relevantWaves.filter(w=>!w.running || w.dispatch==="canceled");
            const historyCount=pub ? snapshot.publication_ids.length+pageHistory.waves.filter(w=>w.kind==="restore").length : historyRows.length;
            $("history-section").hidden=page==="build" || (!pub && !historyRows.length);
            writeText($("history-title"),(({repository:"Waves that touched this repository",release:"Waves that touched this version",wave:"Subwaves and retry waves",publication:"Publications and restores"})[page] || (historyRows.some(w=>w.dispatch==="canceled") ? "Wave history" : "Settled waves"))+" ("+historyCount+")");
            if (!pub) { waveList($("history"),historyRows); }
            const ack=build?.changes.at(-1)?.acknowledgement;
            const repeated=pageHistory.directory.get(wave?.repeated_attempt_id), repeatedBuild=pageHistory.items.get(repeated?.item_id);
            const facts=page==="wave" ? [["Cause",wave?.publication_id ? {text:waveLabel(wave),href:url("publication",wave.publication_id)} : waveLabel(wave)],["Started",timeText(wave?.at)],...(playback ? [["Playback",timeText(time)]] : [["Last activity",timeText(wave.last)]]),
                ...(control ? [["Dispatch change",stateName(control.dispatch==="active" ? "Continued" : control.dispatch)+" · "+control.changed_by+" · "+timeText(control.changed_at)]] : []),
                ...(wave?.repeated_attempt_id ? [["Repeated try",repeatedBuild ? {text:buildLabel(repeatedBuild)+" · Try "+repeated.number,href:buildURL(repeatedBuild.id,repeated.number)} : "Attempt №"+wave.repeated_attempt_id]] : [])] :
                page==="build" ? [["Identity",selectedAttempt?.identity],["Current try",currentTry(build)?.number],["Current acknowledgement",ack ? acknowledgement(ack.acknowledged_at,ack.acknowledged_by) : "No acknowledgement"]] :
                page==="release" ? [["Source commit",release?.source_commit],["Admitted",timeText(release?.admitted_at)],["Admitted by",release?.admitted_by]] :
                page==="repository" ? [["Repository",parts[0]],["Branch",repository.branch],["Pinned declaration",repository.ci_commit]] :
                pub ? [["State",stateName(pub.status)],["Commit",pub.resulting_commit || "No resulting commit"],["Settled",pub.settled_at ? timeText(pub.settled_at) : "Not settled"]] :
                [["Dispatch",snapshot.paused ? "Paused" : "Enabled"],["Changed",timeText(pageHistory.dispatch?.changed_at)],["Operator",pageHistory.operator(pageHistory.dispatch)]];
            if ($("kpi").title) { facts.push(["Target coverage",$("kpi").title]); }
            record(section($("dbody"),"entity-record","Recorded facts"),facts);
            if (!page && modeHistoryLoaded) {
                chronology(section($("dbody"),"dispatch-history","Dispatch history"),["Changed","Operator","State"],
                    [...rowStore.tables.dispatch_changes.values()].sort((a,b)=>byId(b,a)),r=>r.id,r=>[timeText(r.changed_at),pageHistory.operator(r) ?? missing,r.paused ? "Paused" : "Enabled"]);
            }
            if (page==="build" && build && $("dd").open) {
                const artifacts=[...rowStore.tables.artifact_splits.values()].filter(r=>r.attempt_id===selected?.id);
                const served=Map.groupBy(rowStore.tables.inventory.values(),r=>r.split_id);
                const files=section($("dbody"),"artifacts","Packages · "+plural(artifacts.length,"file"));
                groups(files,artifacts,r=>r.version+" · "+r.arch,(body,rows)=>table(body,
                    ["Package","File","SHA-256","Published path and checksum"],rows,r=>r.id,r=>[
                        r.name,r.file,r.sha256,(served.get(r.id) || []).map(s=>s.path+" · "+s.served_sha256)]),"package");
            }
            syncRows($("lanes"),slots,a=>a.id,()=>element("div",[
                element("span",undefined,"kind"),line(),element("span",element("i"),"lb"),element("span",undefined,"rem")]),(node,a)=>{
                node.className="lane"+(a.kind!=="build" ? " writer" : ""); writeText(node.firstChild,a.kind==="build" ? "B" : "W");
                const meta=pageHistory.directory.get(a.id), item=pageHistory.items.get(meta.item_id);
                const claimed=a.claimed_at!=null && a.claimed_at<=time, elapsed=time-(claimed ? a.claimed_at : a.dispatched_at);
                const job=item ? {text:buildLabel(item)+" · Try "+meta.number,href:buildURL(item.id,meta.number)} : meta.publication_id ? publicationLink(meta.publication_id) : "Restore";
                fields(node.children[1],[job," · "+(!claimed && innerWidth<=600 ? "Awaiting runner" : stateName(stageAt(a,time)))]);
                const estimate=staleAt==null && !playback && claimed && item && snapshot.last_build_seconds?.[item.package+"/"+item.target];
                const bar=node.children[2]; bar.hidden=!estimate;
                bar.firstChild.style.width=estimate ? Math.min(100,elapsed*100/estimate)+"%" : "0%";
                bar.title=estimate ? "Estimate from the last recorded build: "+duration(estimate) : "";
                writeText(node.lastChild,duration(elapsed));
            });
            $("lanes-section").hidden=page ? !wave || !slots.length : false;
            writeText($("capacity"),wave ? "Runners in this wave" : "Runner lanes · "+slots.length+" of "+snapshot.capacity+" occupied · "+(snapshot.capacity-slots.length)+" available");
            Timeline.draw(marks);
            const folded=[...document.querySelectorAll(".line")].map(node=>[node,node.scrollWidth>node.parentNode.clientWidth]);
            for (const [node,overflow] of folded) {
                if (overflow && !node.nextSibling) {
                    const button=Object.assign(element("button","▾","more"),{title:"Expand or collapse full text",ariaLabel:"Full text",ariaExpanded:"false"});
                    button.onclick=()=>{ button.ariaExpanded=String(button.ariaExpanded!=="true"); };
                    node.after(button);
                } else if (!overflow && node.nextSibling?.ariaExpanded==="false") { node.nextSibling.remove(); }
            }
        }
    }); }
}
function setConnection(text=snapshot.discovery_ready ? "Live" : "Recovering") {
    staleAt=text==="Live" ? null : snapshot && currentTime();
    anchored(()=>{
        document.querySelector(".live").classList.toggle("stale",text!=="Live");
        if (staleAt!=null) { writeText($("hclock"),""); }
        writeText($("connection"),staleAt==null ? text : text+" · Stale · last sync "+localStamp(snapshot.generated_at).slice(11));
    });
}
function schedule() { renderFrame ||= requestAnimationFrame(()=>{ renderFrame=0; render(); }); }
function receive(event) {
    const data=parseWire(event.data), initial=event.type==="snapshot", first=!snapshot;
    if (!initial && (!snapshot || event.lastEventId!==snapshot.run+":"+data.version || BigInt(data.version)!==BigInt(snapshot.version)+1n)) { connect(); }
    else {
        receivedAt=performance.now();
        const {rows,keys,actions,...metadata}=data;
        if (initial) {
            if (first || metadata.run!==snapshot.run || rows.control?.[0]?.[1].epoch!==rowStore.tables.control?.get("scheduler")?.epoch) {
                pieces.clear();
            }
            rowStore=new DashboardRows(data); snapshot={failures:{},...metadata,actions:actions || {}};
            modeHistoryLoaded=false;
            writeText($("daemon-version"),snapshot.daemon_version); writeText($("session"),snapshot.email);
            writeText($("online"),timeText(snapshot.daemon_started_at));
        } else {
            rowStore.apply(rows);
            const {waves,tries,publication_ids,last_build_seconds,output_waves,failures,...rest}=metadata;
            Object.assign(snapshot,rest); Object.assign(snapshot.actions,actions);
            for (const [id,failure] of Object.entries(failures || {})) {
                if (failure===null) { delete snapshot.failures[id]; } else { snapshot.failures[id]=failure; }
            }
            Object.assign(snapshot.waves,waves);
            Object.assign(snapshot.output_waves,output_waves);
            Object.assign(snapshot.last_build_seconds,last_build_seconds);
            for (const attempt of tries || []) {
                if (!pageHistory.directory.has(attempt.id)) {
                    snapshot.tries.push(attempt);
                    pageHistory.directory.set(attempt.id,attempt);
                }
            }
            if (publication_ids) { snapshot.publication_ids=[...new Set([...snapshot.publication_ids,...publication_ids])]; }
        }
        setConnection();
        pageHistory=rowStore.history(snapshot);
        if (initial) { navigate(first); }
        else if (route.page==="wave" && metadata.waves?.[route.parts[0]]?.running===false) { navigate(false); }
        else { schedule(); }
    }
}
function connect(resume) {
    setConnection(events ? "Reconnecting…" : "Connecting"); events?.close();
    events=new EventSource("/events"+(resume ? "?resume="+encodeURIComponent(resume) : ""));
    events.onopen=()=>setConnection(snapshot ? "Synchronizing" : "Loading");
    events.addEventListener("snapshot",receive); events.addEventListener("patch",receive);
    events.addEventListener("caught-up",event=>{ if (JSON.parse(event.data)===snapshot?.run+":"+snapshot?.version) { setConnection(); render(); } });
    events.onerror=()=>{ setConnection(events.readyState===EventSource.CLOSED ? "Disconnected · reload to reconnect" : "Reconnecting…"); render(); };
}
async function loadDetails() {
    if ($("dd").open && !detailsLoading) {
        detailsLoading=true; writeText($("dsum"),"Loading…");
        try {
            if (!route.page && !modeHistoryLoaded) {
                rowStore.apply((await loadRows("dispatch-changes")).rows,true); modeHistoryLoaded=true;
            } else if (route.page==="build") {
                const meta=selectedTry(pageHistory.builds.find(b=>b.id===route.parts.slice(0,3).join("/")));
                if (meta) { await loadAttempt(meta,true); }
            }
            writeText($("dsum"),""); pageHistory=rowStore.history(snapshot); render();
        } catch (error) { writeText($("dsum"),error.message); }
        detailsLoading=false;
    }
}
// The reader has its own document. Only the dashboard starts playback and the event stream.
if (!new URLSearchParams(location.search).has("guide")) {
    Timeline.bind();
    $("help").onclick=()=>{
        const reader=window.open("/?guide#topic="+(parseRoute().page || "overview"),"core-ci-user-guide","popup,width=1100,height=800");
        if (reader) { reader.focus(); }
        else { feedback("The browser blocked Help. Allow a new window or tab for this site."); }
    };
    document.querySelector("main").addEventListener("toggle",e=>{ if (e.target.matches(".grouped,.repository,.distribution,.previous,.cause-tree details,#unsupported")) { schedule(); } },true);
    document.addEventListener("pointermove",event=>{ pointerRow=event.target.closest("[data-key]"); },{passive:true});
    $("admit-tag").oninput=$("locate").oninput=$("all-repos").onchange=$("restore-point").onchange=$("supported").onchange=render;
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
    setInterval(render,1000);
    window.onpagehide=()=>events?.close();
    window.onpageshow=event=>connect(event.persisted && snapshot && snapshot.run+":"+snapshot.version);
} else {
    document.title="User Guide · core-ci";
    document.body.replaceChildren($("manual").content);
    const panel=$("guide"), reading=$("reading"), topics=$("topics"), find=$("find-topic");
    const chapters=[...reading.querySelectorAll("article")], visits=[];
    let index=-1;
    const entries=chapters.map(chapter=>{
        if (chapter.dataset.part) { topics.append(element("h3",chapter.dataset.part)); }
        const entry=element("button",chapter.firstElementChild.textContent);
        entry.dataset.to=chapter.id;
        if (chapter.querySelector("figure[id],#example-grid")) { entry.append(element("small","Lab")); }
        topics.append(entry);
        return entry;
    });
    for (const link of reading.querySelectorAll("a")) { Object.assign(link,{role:"link",tabIndex:0}); }
    function contents(open) {
        panel.classList.toggle("browsing",open);
        $("contents").textContent=open ? "Reading" : "Contents";
        if (open) {
            stopClock();
            find.value="";
            find.oninput();
            find.focus({preventScroll:true});
            topics.scrollTop=0;
        }
    }
    function visit(id,position=index+1) {
        stopClock();
        contents(false);
        if (index>=0) { visits[index].scroll=reading.scrollTop; }
        if (id && visits[index]?.id===id && !reading.scrollTop) { position=index; }
        else if (id) { visits.splice(position,visits.length,{id}); }
        index=position;
        const item=visits[index], target=$(item.id), chapter=target.closest("article"), n=chapters.indexOf(chapter);
        chapters.forEach((c,i)=>{
            c.hidden=i!==n;
            entries[i].ariaCurrent=i===n ? "page" : null;
        });
        $("back-guide").disabled=index===0;
        $("forward-guide").disabled=index===visits.length-1;
        $("previous").disabled=n===0;
        $("following").disabled=n===chapters.length-1;
        $("previous").nextElementSibling.textContent=(n+1)+" / "+chapters.length;
        if (target.matches("details")) { target.open=true; }
        if (entries[n].hidden) { find.value=""; find.oninput(); }
        if (topics.clientWidth) { entries[n].scrollIntoView({block:"nearest"}); }
        reading.ariaLabel=chapter.firstElementChild.textContent;
        reading.focus({preventScroll:true});
        reading.scrollTop=item.scroll ?? (chapter===target ? 0 : target.offsetTop-12);
    }
    find.oninput=()=>{
        const phrase=find.value.toLowerCase().trim();
        entries.forEach((e,i)=>{ e.hidden=phrase==="lab" ? !e.querySelector("small") : !chapters[i].textContent.toLowerCase().includes(phrase); });
        for (const h of topics.querySelectorAll("h3")) { h.hidden=!!find.value; }
        topics.querySelector("p").hidden=entries.some(e=>!e.hidden);
    };
    $("contents").onclick=()=>contents(!panel.classList.contains("browsing"));
    $("back-guide").onclick=()=>visit(null,index-1);
    $("forward-guide").onclick=()=>visit(null,index+1);
    $("previous").onclick=()=>visit(reading.querySelector("article:not([hidden])").previousElementSibling.id);
    $("following").onclick=()=>visit(reading.querySelector("article:not([hidden])").nextElementSibling.id);
    $("close-guide").onclick=()=>window.close();
    panel.onclick=e=>{
        const link=e.target.closest("[data-to]");
        if (link) { visit(link.dataset.to); }
    };
    panel.onkeydown=e=>{
        e.stopPropagation();
        if (e.key==="Escape") { $("close-guide").click(); }
        if (e.key==="Enter" && e.target.matches("a")) { e.target.click(); }
    };
    const grid=$("example-grid"), sample=$("example-time");
    for (const b of grid.querySelectorAll("button")) {
        const [stage,review]=b.classList, cell=b.parentElement;
        const absent=stage==="absent";
        b.textContent=absent ? "·" : glyph[stage];
        b.title=[cell.parentElement.cells[0].textContent,grid.rows[0].cells[cell.cellIndex].textContent,
            absent ? "Missing" : stateName(stage),review,b.title].filter(Boolean).join(" · ");
        b.ariaLabel=b.title;
        const segment=absent || stage==="unsupported" ? null : element("i",[],b.className);
        if (segment) { $("example-bar").append(segment); }
        b.onclick=()=>{
            for (const other of grid.querySelectorAll("button")) { other.ariaPressed=String(other===b); }
            for (const part of $("example-bar").children) { part.classList.toggle("picked",part===segment); }
            $("example-state").value=b.title;
        };
    }
    grid.querySelector("button").click();
    // Each experiment owns only its figure. No routes, dashboard rows or operational actions.
    for (const [state,n] of [["published",20],["built",4],["build_running",1]]) {
        for (let i=0;i<n;i++) { $("coverage-example").append(element("i",[],state)); }
    }
    function unavailable(control,reason) {
        control.disabled=Boolean(reason);
        control.title=reason || "";
        control.ariaDescription=reason || null;
    }
    const marker=(stage,label=stateName(stage))=>element("strong",[(glyph[stage] || "")+" ",label],stage);
    function ledger(figure,rows) {
        figure.querySelector(".ledger").replaceChildren(...rows.map(([name,detail,value])=>
            element("div",[element("b",name),element("span",detail),element("span",value)])));
    }
    function choose(buttons,selected) {
        buttons.forEach((button,i)=>{ button.ariaPressed=String(i===selected); });
    }
    {
        const lab=$("try-lab"), buttons=lab.querySelectorAll("button"), path=lab.querySelector(".trail");
        buttons.forEach((button,i)=>{
            button.onclick=()=>{
                choose(buttons,i);
                path.firstChild.textContent=i ? "Wave №8" : "Wave №7";
                path.lastChild.replaceChildren(i ? marker("built","Built") : element("strong","× Failed","past"));
                lab.querySelector("output").value=i
                    ? "The retry reused the same inputs and revision. Try 2 built the artifact. A later publication put it in the feed."
                    : "Try 1 failed. The retry didn’t erase that result or turn Wave №7 into a success.";
            };
        });
        buttons[1].click();
    }
    {
        const lab=$("binding-lab"), nodes=lab.querySelectorAll(".trail button"), advance=lab.querySelector(".advance");
        let step=0, selected=0;
        function trace() {
            choose(nodes,selected);
            lab.querySelector(".bypass").classList.toggle("linked",selected===0);
            nodes.forEach((node,i)=>{ node.classList.toggle("downstream",i>selected); });
            const revision=step>=2 ? "2" : "1";
            ledger(lab,[
                ["Feed","Ink r"+(step ? 2 : 1),"Library r"+revision],
                ["Editor r1","Ink r1","Library r1"],
                [step===3 ? "Editor r2" : "Next Try",step===1 ? "Conflict" : "Ink r"+revision,step===1 ? "Wait" : "Library r"+revision]
            ]);
            unavailable(advance,step===3 && "Editor r2 is frozen. Reset to compare the inputs again.");
            advance.textContent=["Publish Ink r2","Refresh Library","Freeze Editor r2","Inputs frozen"][step];
            const reach=["Ink reaches Editor through Library.","Only Editor consumes Library here.","Editor has no consumers here."];
            lab.querySelector("output").value=reach[selected]+" "+[
                "Editor r1 captured both inputs. What happens when Ink changes?",
                "Library r1 still needs Ink r1. The two paths disagree, so Editor waits for the pending refresh.",
                "Library r2 now uses Ink r2. Both paths agree, so Editor can prepare a new revision.",
                "Compare the rows. The new Try captured r2 of both inputs. Editor r1 still records the original pair."
            ][step];
        }
        nodes.forEach((node,i)=>{ node.onclick=()=>{ selected=i; trace(); }; });
        advance.onclick=()=>{ step++; trace(); };
        lab.querySelector(".reset").onclick=()=>{ step=selected=0; trace(); };
        trace();
    }
    {
        const lab=$("feed-lab"), [add,retire]=lab.querySelectorAll("input"), advance=lab.querySelector(".advance");
        let step=0;
        function feed() {
            const restored=step===2, changed=step===1;
            for (const change of [add,retire]) { unavailable(change,step>0 && "The batch has already been published. Reset to change the plan."); }
            unavailable(advance,restored ? "The feed is back at №12." : !(add.checked || retire.checked) && "Choose a change to publish.");
            advance.textContent=["Publish №13","Restore №12","Restored"][step];
            const served=yes=>yes ? marker("published","Served") : "—";
            ledger(lab,[
                ["Output",step ? "Batch №13" : "Plan №13",changed ? "Live №13" : "Live №12"],
                ["Library","Unchanged",served(true)],
                ["Tools",retire.checked ? "− Retire" : "Unchanged",served(!changed || !retire.checked)],
                ["Editor",add.checked ? "+ Add" : "—",served(changed && add.checked)]
            ]);
            lab.querySelector("output").value=[
                advance.disabled ? "Choose at least one change." : "A plan can include a built artifact while the old feed stays live.",
                "№13 serves "+(2+Number(add.checked)-Number(retire.checked))+" outputs. Library stayed in the feed without appearing in the batch.",
                "The restore Wave put the whole feed back at №12. №13 remains in history. Dispatch stays paused until you resume."
            ][step];
        }
        add.onchange=retire.onchange=feed;
        advance.onclick=()=>{ step++; feed(); };
        lab.querySelector(".reset").onclick=()=>{ step=0; add.checked=retire.checked=true; feed(); };
        feed();
    }
    {
        const lab=$("overlap-lab"), uses=lab.querySelector("input"), run=lab.querySelector(".advance");
        const [a,b]=lab.querySelectorAll(".pair button"), paths=lab.querySelectorAll("path");
        let built=false;
        function merge() {
            const ready=a.disabled && (!uses.checked || b.disabled);
            unavailable(uses,(a.disabled || b.disabled) && "Publication has started. Reset to change the binding.");
            for (const [i,button] of [a,b].entries()) {
                const name=i ? "B" : "A";
                button.textContent=button.disabled ? name+" published" : "Publish "+name;
                paths[i].classList.toggle("linked",button.disabled && (!i || uses.checked));
            }
            paths[1].style.visibility=uses.checked ? "visible" : "hidden";
            paths[2].classList.toggle("linked",ready);
            run.textContent=built ? "Editor built" : "Run Editor";
            unavailable(run,built ? "This Try has already run." : !ready && "Publish the required inputs first.");
            const label=built ? "Try 1" : ready ? "Ready" : "Waiting";
            lab.querySelector(".result").replaceChildren(marker(built ? "built" : ready ? "queued" : "waiting","Editor · "+label));
            lab.querySelector("output").value=!ready ? "Editor still needs "+[!a.disabled && "A",uses.checked && !b.disabled && "B"].filter(Boolean).join(" and ")+"."
                : (built ? "One execution recorded" : "One refresh ready")+
                    (uses.checked ? " in both Waves. Count it once across them." : " in Wave №4. B cannot cause work for this Editor.");
        }
        a.onclick=b.onclick=e=>{ unavailable(e.currentTarget,"This output is already published."); merge(); };
        uses.onchange=merge;
        run.onclick=()=>{ built=true; merge(); };
        lab.querySelector(".reset").onclick=()=>{
            for (const control of [a,b]) { unavailable(control); }
            uses.checked=true;
            built=false;
            for (const branch of lab.querySelectorAll("details")) { branch.open=false; }
            merge();
        };
        merge();
    }
    {
        const lab=$("failure-lab"), [advance,review,newer,reset]=lab.querySelectorAll("button");
        // Each choice changes the producer. Consumer eligibility follows the available version.
        const outcomes={
            initial:["build_running","Fail Library","failed","Wave №7 · Try 1. Both consumers need a published Library."],
            failed:["failed","Retry","retry","Three alerts share one cause. Fix Library before working on either consumer."],
            retry:["build_running","Finish build","built","Retry Wave №8 · Try 2 reuses revision 1. Try 1 still failed."],
            built:["built","Publish","published","Try 2 built an artifact. Both consumers still need publication."],
            published:["published","Rebuild","rebuild","Revision 1 is in the feed. What changes if you rebuild?"],
            rebuild:["build_running","Finish rebuild","rebuilt","Wave №9 · Try 3 builds revision 2. Revision 1 remains available in this example."],
            rebuilt:["built","Publish r2","done","The rebuild succeeded. Revision 2 is still waiting for the writer."],
            done:["published","Published",null,"Revision 2 is published. The failed Try and successful retry remain in history."],
            newer:["failed","Superseded",null,"Editor accepts 2.4.1. Viewer still needs exactly 2.4.0, so one alert remains."]
        };
        let stage="initial", acknowledged=false;
        function consequences() {
            const [state,action,next,reason]=outcomes[stage], superseded=stage==="newer";
            unavailable(advance,!next && "This path ends here. Reset to compare another outcome.");
            advance.textContent=action;
            const needFailure=stage!=="failed" && "Fail Library first. Reset to start the scenario again.";
            unavailable(review,needFailure || (acknowledged && "This failure was already acknowledged."));
            unavailable(newer,needFailure);
            const result=marker(state), failed=state==="failed";
            if (failed && (acknowledged || superseded)) { result.classList.add("past"); }
            const origin=[element("span",["Library 2.4.0 · ",result])];
            if (failed && (acknowledged || superseded)) {
                origin.push(element("small",[acknowledged && "Acknowledged",superseded && "Superseded"].filter(Boolean).join(" · ")));
            }
            lab.querySelector(".original").replaceChildren(...origin);
            lab.querySelector(".sources .published").hidden=!superseded;
            const available=state==="published" || stage==="rebuild" || stage==="rebuilt";
            const consumer=(name,ready)=>element("div",[element("b",name),marker(ready ? "queued" : failed ? "blocked" : "waiting")]);
            lab.querySelector(".pair").replaceChildren(consumer("Editor · 2.x",available || superseded),consumer("Viewer · 2.4.0",available));
            lab.querySelector("output").value=stage==="failed" && acknowledged
                ? "Two alerts remain. You reviewed the failure, but neither consumer has a usable package." : reason;
        }
        advance.onclick=()=>{ stage=outcomes[stage][2]; consequences(); };
        review.onclick=()=>{ acknowledged=true; consequences(); };
        newer.onclick=()=>{ stage="newer"; consequences(); };
        reset.onclick=()=>{ stage="initial"; acknowledged=false; consequences(); };
        consequences();
    }
    // Time advances only on a reader's command. Leaving a lesson pauses its clock.
    let stopClock=()=>{};
    function transport(lab,move,draw,back=false) {
        const previous=element("button","Back 1"), next=element("button","Step");
        previous.ariaLabel="Back 1 recorded event";
        const play=element("button","Play"), reset=element("button","Reset");
        let timer;
        function stop() {
            clearInterval(timer);
            timer=null;
            play.textContent="Play";
        }
        function refresh() {
            const {start,end}=draw();
            unavailable(previous,!back ? "This experiment runs forward." : start && "Already at the first event.");
            const reason=end && (back ? "At the last event. Step back or reset." : lab.querySelector("output").value);
            unavailable(play,reason);
            unavailable(next,reason);
            if (end) { stop(); }
        }
        function manual(delta) {
            stop();
            move(delta);
            refresh();
        }
        previous.hidden=!back;
        previous.onclick=()=>manual(-1);
        next.onclick=()=>manual(1);
        reset.onclick=()=>manual(0);
        play.onclick=()=>{
            if (timer) { stop(); }
            else {
                stopClock=stop;
                play.textContent="Pause";
                timer=setInterval(()=>{ move(1); refresh(); },2000);
            }
        };
        lab.querySelector(".transport").append(previous,next,play,reset);
        refresh();
        return refresh;
    }
    {
        const lab=$("capacity-lab"), runners=lab.querySelector("select"), hold=lab.querySelector(".hold");
        const names=["Library","Icons","Editor","Writer"];
        const lanes=names.map(()=>element("span",[],"occupancy"));
        let jobs, batch, paused;
        function start() {
            for (const lane of lanes) { lane.replaceChildren(); }
            jobs=["queued","queued","waiting","idle"];
            batch=[];
            paused=false;
            runners.selectedIndex=0;
        }
        function step(delta) {
            if (!delta) { start(); }
            else {
                if (jobs[3]==="publishing") {
                    for (const i of batch) { jobs[i]="published"; }
                    jobs[3]="idle";
                }
                jobs=jobs.map(job=>job==="build_running" ? "built" : job);
                if (jobs[2]==="waiting" && jobs[0]==="published" && jobs[1]==="published") { jobs[2]="queued"; }
                if (!paused) {
                    if (jobs[3]==="idle" && jobs.includes("built")) {
                        batch=[0,1,2].filter(i=>jobs[i]==="built");
                        jobs[3]="queued_on_github";
                    }
                    jobs=jobs.map(job=>job==="queued" ? "queued_on_github" : job);
                }
                let free=Number(runners.value);
                jobs.forEach((state,i)=>{
                    if (free && state==="queued_on_github") {
                        jobs[i]=i===3 ? "publishing" : "build_running";
                        free--;
                    }
                    const active=jobs[i]==="publishing" || jobs[i]==="build_running";
                    const tile=element("i",active ? "▶" : "·",active ? jobs[i] : "");
                    tile.title="Step "+(lanes[i].childElementCount+1)+" · "+(active ? stateName(jobs[i]) : "No runner used");
                    tile.role="img";
                    tile.ariaLabel=tile.title;
                    lanes[i].append(tile);
                });
            }
        }
        start();
        const refresh=transport(lab,step,()=>{
            const slots=[];
            let running=0;
            jobs.forEach((state,i)=>{
                const waiting=state==="queued_on_github";
                if (waiting || state==="publishing" || state==="build_running") {
                    if (!waiting) { running++; }
                    slots.push(element("b",(waiting ? "… " : "▶ ")+names[i],state));
                }
            });
            const occupied=slots.length;
            while (slots.length<3) { slots.push(element("b","Free")); }
            lab.querySelector(".slots").replaceChildren(...slots);
            const finished=jobs[2]==="published", waiting=paused && !occupied;
            hold.ariaPressed=String(paused);
            hold.textContent=paused ? "Resume dispatch" : "Pause dispatch";
            const tick=lanes[0].childElementCount;
            const rows=jobs.map((j,i)=>[names[i],j==="idle" ? "Idle" : marker(j,j==="queued_on_github" ? "Runner wait" : stateName(j)),lanes[i]]);
            ledger(lab,[["Step "+tick,occupied+"/3 slots",running+" busy"],...rows]);
            const reason=finished ? "Editor reached the feed. Only Library and Icons can run together here. A third runner can’t remove the wait for publication."
                : waiting ? "No dispatched jobs remain. Resume to send more work."
                : occupied>running ? "A job has a slot but no runner. More runners can claim waiting jobs at the next step."
                : jobs[3]==="publishing" ? "The writer is publishing "+plural(batch.length,"output")+" ("+batch.map(i=>names[i]).join(" and ")+")."
                : jobs[2]==="waiting" ? "Library and Icons can build independently. Editor needs both outputs."
                : jobs[2]==="built" ? "Editor has an artifact. Its output still needs publication."
                : "Both inputs are available. Editor can build, then wait for its own publication.";
            lab.querySelector("output").value=(paused && occupied ? "Already dispatched jobs continue. " : "")+reason;
            return {end:finished || waiting};
        });
        hold.onclick=()=>{ paused=!paused; refresh(); };
        runners.onchange=refresh;
    }
    {
        const lab=$("time-lab"), cursor=lab.querySelector(".timeplot i");
        const minutes=[0,2,5,6,8], states=["queued_on_github","build_running","built","publishing","published"];
        for (const [i,start] of minutes.slice(0,-1).entries()) {
            const span=element("i",[],i ? states[i] : "queued");
            span.style.flexGrow=minutes[i+1]-start;
            span.title=sample.options[i].text;
            lab.querySelector(".phase").append(span);
        }
        const refresh=transport(lab,d=>{ sample.selectedIndex=d ? sample.selectedIndex+d : 0; },()=>{
            const i=sample.selectedIndex;
            cursor.style.left=minutes[i]*100/8+"%";
            ledger(lab,[["+"+minutes[i]+" min",marker(states[i],i ? stateName(states[i]) : "Runner wait"),i===4 ? "Served" : "No output"]]);
            $("example-event").value=sample.value;
            return {start:i===0,end:i===4};
        },true);
        sample.onchange=()=>{ stopClock(); refresh(); };
    }
    function context() {
        const id="g-"+new URLSearchParams(location.hash.slice(1)).get("topic");
        history.replaceState(null,"",location.pathname+location.search);
        visit(chapters.some(c=>c.id===id) ? id : "g-intro");
    }
    window.onhashchange=context;
    context();
}
