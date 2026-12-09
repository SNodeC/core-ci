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
const utcDate = t => new Date(t*1000).toISOString().slice(0,19);
const fullClock = t => utcDate(t).replace("T"," ")+" UTC";
const clock = t => utcDate(t).slice(Math.floor(t/86400)===Math.floor(currentTime()/86400) ? 11 : 0,16).replace("T"," ")+" UTC";
const timeFact = t => ({text:clock(t),title:fullClock(t)});
const repositoryName = repo => repo.split("/").at(-1);
let snapshot, events, sequence, receivedAt, generation = 0;
const byId = new Map(), versions = new Map(), pages = new Map();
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
function syncRows(parent, entries, keyOf, create, update, keepOrder=false) {
    const existing = new Map(Array.from(parent.children, child => [child.dataset.key,child]));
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
function connect() {
    setConnection(events ? "Reconnecting…" : "Connecting");
    events?.close();
    sequence = 0;
    events = new EventSource("/events");
    events.addEventListener("snapshot",receive);
    events.addEventListener("patch",receive);
    events.onerror = () => setConnection("Reconnecting…");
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
async function buildView(parent,item,revision,serial) {
    const key = JSON.stringify([generation,item.id,item.revision]);
    if (currentBuild?.key!==key) {
        const details = fetch("/api/dashboard/items/"+encodeURIComponent(item.id)).then(response=>{
            if (!response.ok) { throw new Error("Attempt history unavailable"); }
            return response.json();
        });
        currentBuild = {key,details};
    }
    const request = currentBuild;
    const data = await request.details.catch(error=>{
        if (currentBuild===request) { currentBuild = null; }
        throw error;
    });
    if (serial === renderId) {
        const frozenByRevision = new Map(data.attempts.map(e=>[e.revision,e]));
        const reported = item.timeline?.attempts.map(a=>({
            ...frozenByRevision.get(a.revision), revision:a.revision, attempt:a.number, run:a.run?.split("/").at(-1),
            outcome:a.outcome, reason:a.reason, bindings:frozenByRevision.get(a.revision)?.bindings || [],
            timings:{...a.timings,dispatched_at:a.dispatched_at,claimed_at:a.claimed_at,completed_at:a.completed_at},
        })) ?? data.attempts;
        const entries = reported.filter(e=>!revision || String(e.revision)===revision).reverse();
        const selected = Number(revision || item.revision), historical = selected !== item.revision;
        const latest = entries.find(e=>e.revision===selected), output = data.entries.find(e=>e.revision===selected);
        currentBuild.previous_seconds = data.previous_seconds;
        writeText($("dsum"),"revision "+selected+" · "+(latest ? "attempt "+latest.attempt+" · "+latest.bindings.length+" frozen inputs" : "no attempt"));
        const frozen = [["Target",item.target],["Request",latest?.request ?? (historical ? null : item.request)],["Revision",selected],
            ["Identity",latest?.identity ?? output?.identity ?? (historical ? null : item.identity)]];
        if (item.acknowledged) { frozen.push(["Acknowledgement","Acknowledged"]); }
        for (const [key,label] of [["replacement","Replacement"],["superseded_by","Superseded by"]]) {
            if (item[key]) { frozen.push([label,buildFact(item[key])]); }
        }
        for (const [label,hash] of [["Source commit",latest?.commit],["CI commit",latest?.ci_commit]]) {
            if (hash) { frozen.push([label,linkFact(hash.slice(0,12),"https://github.com/"+item.repo+"/commit/"+encodeURIComponent(hash))]); }
        }
        record(section(parent,"build-record","Build record"),frozen);
        const attempts = section(parent,"attempts","Attempts"), when = time=>time == null ? "—" : timeFact(time);
        table(attempts,["#","Dispatched","Claimed","Finished","Outcome","GitHub run"],entries,e=>e.revision+"/"+e.attempt,e=>[
            e.attempt,when(e.timings.dispatched_at),when(e.timings.claimed_at),when(e.timings.completed_at),e.outcome || readable(e.run_state),
            e.run ? linkFact(String(e.run),"https://github.com/"+snapshot.workflow_repository+"/actions/runs/"+e.run) : "—"]);
        if (!attempts.querySelector(":scope > div")) { attempts.append(element("div"),element("p")); }
        syncRows(attempts.querySelector(":scope > div"),entries,e=>e.revision+"/"+e.attempt,()=>{
            const detail = container("details",element("summary"),element("div"));
            detail.open = true;
            return detail;
        },(details,e)=>{
            writeText(details.firstChild,"Revision "+e.revision+" · attempt "+e.attempt);
            const timings = Object.entries(e.timings).filter(([k])=>!k.endsWith("_at")).map(([k,v])=>[readable(k),duration(v)]);
            record(details.lastChild,[...(e.reason ? [["Reason",e.reason]] : []),...timings]);
        });
        const inputs=entries.flatMap(e=>e.bindings.map(binding=>{
            const id=[binding.package,binding.version,binding.target.id].join("/");
            return linkFact(id+" · revision "+binding.revision+" (attempt "+e.attempt+")",buildURL(id)+"/"+binding.revision);
        }));
        const host=section(parent,"frozen-inputs","Frozen inputs");
        syncRows(host,inputs.length ? inputs : [null],(f,i)=>f?.text || i,createTag("div"),(node,f)=>{
            node.className=f ? "" : "empty";
            fields(node,[f || "none"]);
        });
        writeText(attempts.lastChild,entries.length ? "" : revision ? "Revision no longer retained." : "No attempts recorded.");
    }
}
$("dd").ontoggle = ()=>{
    const body = $("dbody");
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
function storeRow(data,version) {
    if ((versions.get(data.id) ?? -1) <= version) {
        const [pkg,v,target] = data.id.split("/");
        const state = data.state || (["build_running","queued_on_github"].includes(data.stage) ? "processing" : data.stage);
        byId.set(data.id,{timeline:byId.get(data.id)?.timeline,...data,package:pkg,version:v,target,state,repo:snapshot.packages[pkg]});
        versions.set(data.id,version);
    }
}
async function repository(name) {
    const epoch = generation;
    if (!pages.has(name)) {
        const request = fetch("/api/dashboard/repository/"+encodeURIComponent(name)).then(async response => {
            if (!response.ok) { throw new Error("Repository unavailable"); }
            const result = await response.json();
            if (generation === epoch) { for (const item of result.items) { storeRow(item,result.version); } }
        }).catch(error => { if (epoch === generation) { pages.delete(name); } throw error; });
        pages.set(name,request);
    }
    await pages.get(name);
}
let renderId = 0;
let currentBuild;
async function render(navigate=false) {
    const current = ++renderId, [page,...parts] = splitRoute(), release = parts.slice(0,2).join("/"), id = parts.slice(0,3).join("/");
    const repo = page==="repository" ? parts[0] : snapshot.packages[parts[0]], parent = $("dbody");
    const title = {repository:repo,release,build:id,publication:"Publication",dispatch:"Dispatch history","":"Overview"}[page] || "Page unavailable";
    if (navigate) {
        currentBuild = null;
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
        Timeline.open(!page ? "overview" : page==="publication" ? page : page==="repository" ? page+"/"+repo :
            page==="release" ? page+"/"+release : page==="build" ? page+"/"+id : "");
    }
    try {
        if (page==="build" && repo) {
            await repository(repo);
            if (current===renderId && byId.has(id)) { await buildView(parent,byId.get(id),parts[3],current); }
        } else if (page==="repository") {
            const pin = snapshot.declarations[repo], decl = pin?.declaration;
            const facts = [["Repository",repo],["Branch",pin?.branch],["Pinned declaration",pin?.commit],["Release range",decl?.releases]];
            for (const [family,hook] of Object.entries(decl?.build || {})) { facts.push([family,hook]); }
            for (const dep of decl?.depends_on || []) { facts.push([dep.package,dep.version]); }
            record(section(parent,"declaration","Pinned declaration"),facts);
        } else if (page==="publication") { publication(parent); }
        else if (page==="dispatch") { dispatch($("dispatch-list")); }
        if (current===renderId) {
            Timeline.refresh();
            const body = page==="dispatch" ? $("dispatch-list") : parent;
            if ((page==="dispatch" || $("dd").open) && !body.style.height && body.childElementCount) { reserveHeight(body); }
        }
    } catch (error) { if (current===renderId) { writeText($("toast"),error.message); } }
}
function tick() {
    if (snapshot) {
        Timeline.tick();
        writeText($("hclock"),clock(currentTime()));
        $("hclock").title=fullClock(currentTime());
        writeText($("uptime"),duration(currentTime()-snapshot.daemon_started_at));
    }
}
function receive(event) {
    const initial = event.type === "snapshot", delta = JSON.parse(event.data), next = Number(event.lastEventId);
    if (!initial && (!snapshot || next !== sequence+1)) {
        connect();
    } else {
        sequence = next;
        receivedAt = performance.now();
        if (initial) {
            generation++;
            pages.clear(); versions.clear(); byId.clear();
            snapshot = {last_build_seconds:{},timeline_releases:{},declarations:{},packages:{},repo_sizes:{},release_sizes:{},attempts:{},platforms:{},publications:{},restores:{},dispatch_changes:{}};
        }
        for (const [key,value] of Object.entries(delta)) {
            if (["last_build_seconds","timeline_releases","declarations","packages","repo_sizes","release_sizes","attempts","platforms","publications","restores","dispatch_changes"].includes(key)) {
                for (const [id,row] of Object.entries(value)) {
                    if (row === null) { delete snapshot[key][id]; } else { snapshot[key][id] = row; }
                }
            } else if (key !== "items" && !key.startsWith("timeline_")) { snapshot[key] = value; }
        }
        const [page,...parts] = splitRoute(), selected = parts.slice(0,3).join("/");
        const edits = Object.values(delta.items || {});
        const affectsBuild = edits.some(item => item.id === selected || item.id === byId.get(selected)?.blocker ||
            item.blocker === selected || byId.get(item.id)?.blocker === selected);
        for (const item of edits) { storeRow(item,delta.version); }
        if (initial || delta.items) {
            const queued = [...byId.values()].filter(i => i.stage === "queued").sort((a,b) => a.queue_order[0]-b.queue_order[0] || a.queue_order[1]-b.queue_order[1]);
            queuePositions = new Map(queued.map((i,k) => [i.id,k+1]));
        }
        if (initial || delta.attempts) {
            snapshot.slots = Object.values(snapshot.attempts).filter(a => a.stage !== "awaiting_report");
            slotsByItem = new Map(snapshot.slots.map(a => [a.item,a]));
            const writer = Object.values(snapshot.attempts).find(a => a.kind === "publication" && !a.reconciled);
            publishing = new Map((writer?.plan || []).map(id => [id,"№ "+writer.publication]));
        }
        setConnection(snapshot.load_error ? "Error" : snapshot.discovery_ready ? "Live" : "Recovering",snapshot.load_error);
        operations(delta);
        Timeline.merge(delta,initial);
        if (initial) {
            $("daemon-version").textContent = snapshot.daemon_version;
            fields($("online"),[timeFact(snapshot.daemon_started_at)]);
            $("session").textContent = snapshot.email;
            $("pause").disabled = $("reconcile").disabled = false;
        }
        const redraw = page === "build" ? affectsBuild || delta.platforms :
            page === "dispatch" ? delta.dispatch_changes :
            Object.keys(delta).some(k => !["pass","version","generated_at","discovery_ready","load_error"].includes(k));
        if (initial || redraw) { render(initial && generation===1); }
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
connect();
