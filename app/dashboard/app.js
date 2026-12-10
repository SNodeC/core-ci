"use strict";

const $ = id => document.getElementById(id);
const stages = {
    build_running: "Building", queued_on_github: "Building",
    processing: "Building", enrolled: "Waiting",
    queued: "Queued", waiting: "Waiting", built: "To publish",
    published: "Published", failed: "Failed", blocked: "Blocked", unsupported: "Unsupported",
    "publication failed": "Publication failed"
};

const sortName = new Intl.Collator(undefined, {numeric:true});
const localTimestamp = new Intl.DateTimeFormat("sv-SE", {dateStyle:"short", timeStyle:"long", hourCycle:"h23"});
const browserZone = localTimestamp.resolvedOptions().timeZone;
const localStamp = t => localTimestamp.format(t * 1000);
const fullClock = t => localStamp(t)+" ("+browserZone+")";
const localDate = t => localStamp(t).slice(0, 19).replace(" ", "T");
const clock = t => {
    const stamp = localStamp(t), today = localDate(currentTime()).slice(0, 10);
    return stamp.slice(stamp.startsWith(today) ? 11 : 0, 16) + stamp.slice(19);
};
const timeFact = t => ({text:clock(t),title:fullClock(t)});
const repositoryName = repo => repo.split("/").at(-1);
let snapshot, events, receivedAt, rowStore, pageHistory, byId, renderFrame;
let slotsByItem, publishing, queuePositions;
const currentTime = () => snapshot.generated_at + Math.floor((performance.now() - receivedAt) / 1000);
const url = (...parts) => "#/" + parts.map(encodeURIComponent).join("/");
const buildURL = id => url("build",...id.split("/"));
const splitRoute = () => location.hash.slice(2).split("/").map(decodeURIComponent);
function element(tag, text, cls) {
    const el = document.createElement(tag);
    if (text !== undefined) { el.textContent = text; }
    if (cls) { el.className = cls; }
    return el;
}
function container(tag, ...children) {
    const el = element(tag);
    el.append(...children);
    return el;
}
function anchor(text, href, cls) {
    const el = element("a", text, cls);
    el.href = href;
    return el;
}
function button(text, fn, cls) {
    const el = element("button", text, cls);
    el.type = "button";
    el.addEventListener("click", fn);
    return el;
}
// A row belongs to its fact for as long as that fact is present, including across patches.
function syncRows(parent, entries, keyOf, create, update, keepOrder=false, viewport=null) {
    const existing = new Map(Array.from(parent.children, child => [child.dataset.key,child]));
    if (viewport?.style.maxHeight && existing.size !== entries.length) {
        viewport.style.maxHeight = viewport.offsetHeight + "px";
    }
    let next = parent.firstElementChild;
    for (const [index,entry] of entries.entries()) {
        const key = String(keyOf(entry,index)), child = existing.get(key) || create(entry);
        existing.delete(key);
        if (!child.parentNode) {
            child.dataset.key = key;
            parent.insertBefore(child,keepOrder ? null : next);
        } else if (!keepOrder && child !== next) {
            parent.moveBefore(child,next);
        }
        update(child,entry,index);
        next = child.nextElementSibling;
    }
    for (const child of existing.values()) { child.remove(); }
    if (viewport && !viewport.style.maxHeight && viewport.offsetHeight) {
        viewport.style.maxHeight = viewport.offsetHeight + "px";
    }
}
function writeText(node, value) {
    const text = String(value ?? "—");
    if (node.textContent !== text) { node.textContent = text; }
}
const position = (_,i) => i;
const identity = x => x;
const createTag = tag => () => element(tag);
const linkFact = (text,href) => ({text,href});
const buildFact = (id,text=id) => linkFact(text,buildURL(id));
function attribute(node,name,value) {
    if (node.getAttribute(name) !== String(value)) { node.setAttribute(name,value); }
}
function fields(parent, facts) {
    syncRows(parent,facts,(f,i)=>f.key ?? f.href ?? i,
        f=>element(f.href ? "a" : f.action ? "button" : "span"),(node,f)=>{
            writeText(node,f.text ?? f);
            if (f.href) { attribute(node,"href",f.href); }
            if (f.label) { attribute(node,"aria-label",f.label); }
            if (f.action) { node.onclick = f.action; }
            attribute(node,"class",f.state ? "indicator " + f.state : "");
            attribute(node,"title",f.title ?? node.textContent);
        });
}
function readable(stage) {
    return stages[stage] || String(stage).replaceAll("_", " ");
}
function table(parent, headers, rows, keyOf, cells, keepOrder=true) {
    let grid = parent.querySelector(":scope > table");
    if (!grid) {
        grid = element("table");
        const header = grid.createTHead().insertRow();
        for (const label of headers) { header.append(element("th",label)); }
        grid.createTBody();
        parent.append(grid);
    }
    syncRows(grid.tBodies[0],rows,keyOf,createTag("tr"),(tr,row)=>{
        syncRows(tr,cells(row),position,createTag("td"),(td,value)=>{
            if (typeof value === "function") { value(td); }
            else { fields(td,Array.isArray(value) ? value : [value ?? "—"]); }
        });
    },keepOrder);
}
function duration(seconds) {
    const s=Math.max(0,Math.round(seconds)), minutes=Math.floor(s/60);
    return minutes>=60 ? Math.floor(minutes/60)+" h "+String(minutes%60).padStart(2,"0")+" m" : minutes+" m "+String(s%60).padStart(2,"0")+" s";
}
function buildLabel(id) {
    const [pkg,version,target]=id.split("/"), p=snapshot.platforms[target];
    const label=p && p.distribution!==target ? (p.distribution_label || p.distribution)+" "+p.release+" · "+p.arch : target;
    return pkg+" "+version+" · "+label;
}
const elapsed = since => duration(currentTime()-since);
function slotEstimate() {
    const running = snapshot.slots.filter(job => job.kind === "build" && job.stage === "running");
    const now = currentTime(), finish = Math.min(...running.map(job => job.previous_seconds == null ? 0 : job.since + job.previous_seconds).filter(t => t > now));
    return !snapshot.paused && snapshot.slots.length >= snapshot.capacity && running.length
        ? (Number.isFinite(finish) ? "next slot in ~" + duration(finish-now) : running.every(job => job.previous_seconds != null) ? "next slot any moment" : "") : "";
}
function explain(item) {
    const key = item.stage, dep = byId.get(item.blocker), job = slotsByItem.get(item.id);
    let text = item.reason || readable(item.stage);
    if ((key === "waiting" || key === "blocked") && dep) {
        const reason = key === "blocked" ? text + " · failed dependency " : "waits for ";
        text = reason + buildLabel(dep.id) + " (" + readable(dep.stage) + ")";
    } else if ((key === "waiting" || key === "blocked") && item.blocker) {
        text += " · " + item.blocker;
    } else if (key === "queued") {
        text = ["#" + queuePositions.get(item.id) + " for next slot", snapshot.paused ? "dispatch paused" : slotEstimate()].filter(Boolean).join(" · ");
    } else if (job) {
        text = job.stage === "queued_on_github" ? "Waiting for a GitHub runner · " + elapsed(job.since)
            : "Running for " + elapsed(job.since) + " · awaiting final report";
    } else if (key === "built") {
        text = publishing.has(item.id) ? "publishing · " + publishing.get(item.id) : "next publication";
    }
    return text;
}
async function action(name, body) {
    try {
        const response = await fetch("/api/" + name, {
            method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
        });
        $("toast").textContent = (await response.json()).message;
    } catch {
        $("toast").textContent = "Connection lost while submitting the action";
    }
}

function operations(delta) {
    if ("paused" in delta) { $("pause").textContent = snapshot.paused ? "Resume" : "Pause"; }
    if (delta.rollback_points) {
        const point = $("point"), selected = point.value;
        syncRows(point,delta.rollback_points,p=>p.name,createTag("option"),(opt,p)=>{
            opt.value = p.name;
            writeText(opt,p.publication ? "Publication "+p.publication : p.name);
        });
        if (delta.rollback_points.some(p => p.name === selected)) { point.value = selected; }
        $("restore").disabled = !point.value;
    }
}
function setConnection(label, reason = "") {
    const status = $("connection");
    if (status.textContent !== label) { status.textContent = label; }
    status.toggleAttribute("data-live",label==="Live");
    document.body.classList.toggle("stale",label === "Reconnecting…");
    status.title = reason || label;
}
function timelineScope() {
    const [page, ...parts] = splitRoute();
    const length = {repository:1, release:2, build:3, publication:0}[page];
    return !page ? "overview" : length == null ? "" : [page, ...parts.slice(0, length)].join("/");
}
function appliedToken() {
    return snapshot && snapshot.run+":"+snapshot.version;
}
function connect(resume) {
    setConnection(events ? "Reconnecting…" : "Connecting");
    events?.close();
    const query=new URLSearchParams({window:new URL(location.href).searchParams.get("window") || "active",scope:timelineScope()});
    if (resume) { query.set("resume",resume); }
    events = new EventSource("/events?"+query);
    events.addEventListener("snapshot",receive);
    events.addEventListener("patch",receive);
    events.addEventListener("caught-up", event => {
        if (JSON.parse(event.data) === appliedToken()) { showAppliedStatus(); }
        else { connect(); }
    });
    events.onerror = event => {
        if (event.target.readyState === EventSource.CLOSED) {
            setConnection("Disconnected · ");
            const link=anchor("Reconnect",location.href);
            link.onclick = event => {
                if (location.hash && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                    event.preventDefault();
                    location.reload();
                }
            };
            $("connection").append(link);
        } else { setConnection("Reconnecting…"); }
    };
}
function reserveHeight(body) {
    body.style.height = "";
    const height = body.getBoundingClientRect().height;
    if (height) { body.style.height = height+"px"; }
}
function section(parent, name, label) {
    let node = parent.querySelector(":scope > ."+name);
    if (!node) {
        node = element("section",undefined,name);
        if (label) { node.append(element("h3",label)); }
        node.append(element("div",undefined,"section-body"));
        parent.append(node);
    }
    return node.lastElementChild;
}
function record(parent,entries) {
    parent.classList.add("kv");
    const cells=entries.flatMap(([label,value])=>[
        {key:label+"/label",text:label},{key:label+"/value",value,mono:["Target","Request","Identity","Source commit","CI commit"].includes(label)}]);
    syncRows(parent,cells,cell=>cell.key,createTag("span"),(node,cell)=>{
        if (cell.text) { writeText(node,cell.text); }
        else {
            node.className=cell.mono ? "mono" : "";
            if (cell.value?.href) { fields(node,[cell.value]); } else { writeText(node,cell.value?.text ?? cell.value); }
            node.title=cell.value?.title ?? node.textContent;
        }
    });
}
function buildView(parent,item,revision) {
    const entries=item.attempts.filter(e=>!revision || String(e.revision)===revision).toReversed();
    const selected=Number(revision || item.revision), historical=selected!==item.revision;
    const latest=entries.find(e=>e.revision===selected), output=item.outputs.find(e=>e.revision===selected);
    writeText($("dsum"),"revision "+selected+" · "+(latest ? "attempt "+latest.number+" · "+latest.bound.length+" frozen inputs" : "no attempt"));
    const frozen = [["Target",item.target],["Request",latest?.request ?? (historical ? null : item.request)],["Revision",selected],
        ["Cause",latest?.cause ?? "—"],["Identity",latest?.identity ?? output?.identity ?? (historical ? null : item.identity)]];
    for (const state of item.changes.filter(c=>c.acknowledgement)) {
        const ack = state.acknowledgement;
        frozen.push(["Acknowledged state №"+state.id,(ack.acknowledged_at==null ? "unavailable" : fullClock(ack.acknowledged_at))+
            " · "+(ack.acknowledged_by ?? "unavailable")]);
    }
    for (const [key,label] of [["replacement","Replacement"],["superseded_by","Superseded by"]]) {
        if (item[key]) { frozen.push([label,buildFact(item[key])]); }
    }
    for (const [label,hash] of [["Source commit",latest?.commit],["CI commit",latest?.ci_commit]]) {
        if (hash) { frozen.push([label,linkFact(hash.slice(0,12),"https://github.com/"+item.repo+"/commit/"+encodeURIComponent(hash))]); }
    }
    record(section(parent,"build-record","Build record"),frozen);
    const attempts = section(parent,"attempts","Attempts"), when = time=>time == null ? "—" : timeFact(time);
    table(attempts,["#","Dispatched","Claimed","Finished","Outcome","GitHub run"],entries,e=>e.revision+"/"+e.number,e=>[
        e.number,when(e.dispatched_at),when(e.claimed_at),when(e.completed_at),e.outcome || readable(e.run_state),
        e.run ? linkFact(String(e.run_id),e.run) : "—"]);
    if (!attempts.querySelector(":scope > div")) { attempts.append(element("div"),element("p")); }
    syncRows(attempts.querySelector(":scope > div"),entries,e=>e.revision+"/"+e.number,()=>{
        const detail = container("details",element("summary"),element("div"));
        detail.open = true;
        return detail;
    },(details,e)=>{
        writeText(details.firstChild,"Revision "+e.revision+" · attempt "+e.number);
        const timings = Object.entries(e.timings).filter(([k])=>!k.endsWith("_at")).map(([k,v])=>[readable(k),duration(v)]);
        if (e.acknowledge) {
            timings.push(["Legacy acknowledgement",(e.acknowledge.acted_at==null ? "unavailable" : fullClock(e.acknowledge.acted_at))+
                " · "+(e.acknowledge.acted_by ?? "unavailable")]);
        }
        record(details.lastChild,[...(e.reason ? [["Reason",e.reason]] : []),...timings]);
    });
    const inputs=entries.flatMap(e=>e.bound.map(binding=>{
        const id=binding.producer;
        const trigger=binding.triggered ? " · triggered refresh" : "";
        return linkFact(id+" · revision "+binding.revision+" (attempt "+e.number+")"+trigger,buildURL(id)+"/"+binding.revision);
    }));
    const host=section(parent,"frozen-inputs","Frozen inputs");
    syncRows(host,inputs.length ? inputs : [null],(f,i)=>f?.text || i,createTag("div"),(node,f)=>{
        node.className=f ? "" : "empty";
        fields(node,[f || "none"]);
    });
    writeText(attempts.lastChild,entries.length ? "" : revision ? "Revision no longer retained." : "No attempts recorded.");
}
$("dd").ontoggle = ()=>{
    const body = $("dbody");
    if ($("dd").open && !splitRoute()[0]) { Timeline.refresh(); }
    if ($("dd").open && body.childElementCount && !body.style.height) { reserveHeight(body); }
};
function publication(parent) {
    const points = snapshot.rollback_points || [];
    table(section(parent,"rollback","Rollback points"),["Point","Commit"],points,p=>p.name,p=>[p.name,p.commit]);
    const failures = Object.entries(snapshot.publications);
    table(section(parent,"publication-failures","Publication failures"),["Publication","Reason","Action"],failures,([serial])=>serial,
        ([serial,p])=>[serial,p.reason,{key:"retry",text:"Retry",action:()=>action("retry",{publication:p.id})}]);
    syncRows(section(parent,"restores"),Object.entries(snapshot.restores),([id])=>id,createTag("p"),(p,[,r])=>
        writeText(p,"Restore to " + (r.publication ? "publication " + r.publication : r.target) + " · " + r.status + (r.reason ? " · " + r.reason : "")));
}
function dispatch(parent) {
    table(parent,["Changed at","Operator","Dispatch"],Object.entries(snapshot.dispatch_changes).sort(([a],[b])=>Number(b)-Number(a)),
        ([id])=>id,([,e])=>[e.changed_at ? timeFact(e.changed_at) : "Unavailable",e.changed_by ?? "Unavailable",e.paused ? "Paused" : "Enabled"]);
}
function render(navigate=false) {
    const [page,...parts] = splitRoute(), release = parts.slice(0,2).join("/"), id = parts.slice(0,3).join("/");
    const repo = page==="repository" ? parts[0] : snapshot.packages[parts[0]], parent = $("dbody");
    const title = {repository:repo,release,build:id,publication:"Publication",dispatch:"Dispatch history","":"Overview"}[page] || "Page unavailable";
    if (navigate) {
        writeText($("dsum"),"");
        $("tl-counts").className=page==="build" ? "tm" : "";
        $("build-actions").replaceChildren();
        $("attention").lastChild.replaceChildren();
        $("tl-counts").replaceChildren();
        $("relRows").replaceChildren();
        parent.replaceChildren();
        parent.style.height = $("dispatch-list").style.height = "";
        const crumb = [page ? anchor("Overview",url()) : element("b","Overview")];
        if (repo && page!=="repository") { crumb.push(anchor(repositoryName(repo),url("repository",repo))); }
        if (page==="build") { crumb.push(anchor(release,url("release",...parts.slice(0,2)))); }
        if (page) { crumb.push(element("b",page==="build" ? parts[2] : title)); }
        $("crumb").replaceChildren(...crumb);
        writeText($("hlText"),title);
        writeText($("hlRest"),"");
        document.title = title+" · core-ci";
        $("wave-actions").hidden = Boolean(page);
        $("build-actions").hidden = page!=="build";
        $("admit").hidden = page!=="repository";
        $("restore-actions").hidden = page!=="publication";
        $("attention").hidden = $("relations").hidden = ["publication","dispatch"].includes(page);
        $("kpi").hidden = ["dispatch","publication"].includes(page);
        $("operating").hidden = Boolean(page);
        $("dg").hidden = page==="build";
        $("dg").open = false;
        $("dl").hidden = ["repository","dispatch","publication"].includes(page);
        $("dl").open = false;
        $("dd").open = page==="build";
        $("dd").hidden = page==="dispatch";
        $("dispatch-list").hidden = page!=="dispatch";
        writeText($("attention").firstElementChild,page==="build" ? "What is wrong" : "Needs attention");
        writeText($("relTitle"),page ? "Relations" : "What holds the wave up");
        Timeline.open(timelineScope());
    }
    try {
        if (page==="build" && repo) {
            if (byId.has(id)) { buildView(parent,byId.get(id),parts[3]); }
        } else if (page==="repository") {
            const pin = snapshot.declarations[repo], decl = pin?.declaration;
            const facts = [["Repository",repo],["Branch",pin?.branch],["Pinned declaration",pin?.commit],["Release range",decl?.releases]];
            for (const [family,hook] of Object.entries(decl?.build || {})) { facts.push([family,hook]); }
            for (const dep of decl?.depends_on || []) { facts.push([dep.package,dep.version]); }
            record(section(parent,"declaration","Pinned declaration"),facts);
        } else if (page==="publication") { publication(parent); }
        else if (page==="dispatch") { dispatch($("dispatch-list")); }
        {
            Timeline.refresh();
            const body = page==="dispatch" ? $("dispatch-list") : parent;
            if ((page==="dispatch" || $("dd").open) && !body.style.height && body.childElementCount) { reserveHeight(body); }
        }
    } catch (error) { writeText($("toast"),error.message); }
}
function tick() {
    if (snapshot) {
        Timeline.tick();
        writeText($("hclock"),clock(currentTime()));
        $("hclock").title=fullClock(currentTime());
        writeText($("uptime"),duration(currentTime()-snapshot.daemon_started_at));
    }
}
function projectRows() {
    pageHistory=rowStore.history(snapshot);
    byId=new Map(pageHistory.builds.map(b=>[b.id,b]));
    const queued=pageHistory.builds.filter(b=>b.stage==="queued").sort((a,b)=>a.release_id-b.release_id || a.item_id-b.item_id);
    queuePositions=new Map(queued.map((b,i)=>[b.id,i+1]));
    slotsByItem=new Map(snapshot.slots.map(a=>[a.item,a]));
    const writer=pageHistory.publications.findLast(p=>!p.settled);
    publishing=new Map((writer?.plan || []).map(p=>[p.item,"№ "+writer.number]));
}
function showAppliedStatus() {
    setConnection(snapshot.load_error ? "Error" : snapshot.discovery_ready ? "Live" : "Recovering",snapshot.load_error);
}
function receive(event) {
    const initial=event.type==="snapshot", data=JSON.parse(event.data), first=!snapshot;
    if (!initial && (!snapshot || event.lastEventId!==snapshot.run+":"+data.version || data.version!==snapshot.version+1)) {
        connect();
    } else {
        receivedAt=performance.now();
        if (initial) {
            rowStore=new DashboardRows(data);
            const {rows,keys,...metadata}=data;
            snapshot=metadata;
            writeText($("daemon-version"),snapshot.daemon_version);
            fields($("online"),[timeFact(snapshot.daemon_started_at)]);
            writeText($("session"),snapshot.email);
            $("pause").disabled=$("reconcile").disabled=false;
        } else {
            const {rows,actions,...metadata}=data;
            rowStore.apply(rows);
            Object.assign(snapshot,metadata);
            Object.assign(snapshot.actions,actions);
        }
        if (initial || !document.body.classList.contains("stale")) { showAppliedStatus(); }
        if (initial) {
            cancelAnimationFrame(renderFrame);
            renderFrame=0;
            projectRows();
            operations(snapshot);
            if (!first) { Timeline.reload(); }
            render(first);
        } else if (!renderFrame) {
            renderFrame=requestAnimationFrame(()=>{
                renderFrame=0;
                projectRows();
                operations(snapshot);
                Timeline.merge();
                render();
            });
        }
        tick();
    }
}
document.addEventListener("click", event => {
    const hash = event.target.closest("a")?.getAttribute("href");
    if (location.search && hash?.startsWith("#/") && hash !== location.hash && !event.defaultPrevented &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0) {
        event.preventDefault();
        history.pushState(null,"",location.pathname+hash);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
});
window.addEventListener("hashchange",() => { if (snapshot) { $("toast").textContent = ""; render(true); document.querySelector("main").scrollTop = 0; } });
$("pause").onclick = () => action("dispatch-paused",{paused:!snapshot.paused});
$("restore").onclick = () => action("restore",{target:$("point").value});
$("reconcile").onclick = () => action("reconcile",{});
$("admit").onsubmit = event => { event.preventDefault(); action("admit-tag",{repo:splitRoute()[1],tag:new FormData(event.currentTarget).get("tag")}); };
setInterval(tick,1000);
window.onpagehide = () => events?.close();
window.onpageshow = event => connect(event.persisted && appliedToken());
