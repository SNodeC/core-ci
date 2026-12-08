"use strict";

const $ = id => document.getElementById(id);
const lifecycle = {waiting:"Waiting", ready:"Queued", active:"Building", built:"To publish", published:"Published"};
const labels = {...lifecycle, failed:"Failed", blocked:"Blocked", unsupported:"Unsupported", other:"Other builds"};
const stages = {
    build_running: "Building", queued_on_github: "Building",
    queued: "Queued", waiting: "Waiting", built: "To publish",
    published: "Published", failed: "Failed", blocked: "Blocked", unsupported: "Unsupported",
    "publication failed": "Publication failed"
};

const sortName = new Intl.Collator(undefined, {numeric:true});
const displayTime = new Intl.DateTimeFormat("en-GB", {dateStyle:"medium", timeStyle:"medium", timeZone:"UTC"});
const clock = seconds => displayTime.format(new Date(seconds * 1000)) + " UTC";
const repositoryName = repo => repo.split("/").at(-1);
const states = {...lifecycle, failed:"Failed"};
let snapshot, events, sequence, receivedAt, generation = 0;
const byId = new Map(), versions = new Map(), pages = new Map();
let slotsByItem, publishing, queuePositions, repos;
const currentTime = () => snapshot.generated_at + Math.floor((performance.now() - receivedAt) / 1000);
const url = (...parts) => "#/" + parts.map(encodeURIComponent).join("/");
const buildURL = id => url("build",...id.split("/"));
const filterURL = (state, release) => url("builds", state, ...(release ? release.split("/") : []));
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
            attribute(node,"title",node.textContent);
        });
}
function category(item) {
    let key = "other";
    if (["build_running","queued_on_github"].includes(item.stage)) { key = "active"; }
    else if (item.stage === "publication failed") { key = "failed"; }
    else if (item.stage === "failed" || item.stage === "blocked") { key = item.stage; }
    else if (item.stage === "queued") { key = "ready"; }
    else if (item.stage === "waiting") { key = "waiting"; }
    else if (item.state === "built") { key = "built"; }
    else if (item.state === "published") { key = "published"; }
    else if (item.stage === "unsupported") { key = "unsupported"; }
    return key;
}
function readable(stage) {
    return stages[stage] || String(stage).replaceAll("_", " ");
}
function matchesState(item, key) {
    return key === "failed" ? item.attention : category(item) === key;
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
    const minutes = Math.max(0, Math.floor(seconds/60)), hours = Math.floor(minutes/60);
    return hours ? hours + "h " + minutes%60 + "m" : minutes ? minutes + "m" : Math.max(0,Math.floor(seconds)) + "s";
}
const elapsed = since => duration(currentTime()-since);
function slotEstimate() {
    const running = snapshot.slots.filter(job => job.kind === "build" && job.stage === "running");
    const now = currentTime(), finish = Math.min(...running.map(job => job.previous_seconds == null ? 0 : job.since + job.previous_seconds).filter(t => t > now));
    return !snapshot.paused && snapshot.slots.length >= snapshot.capacity && running.length
        ? (Number.isFinite(finish) ? "next slot in ~" + duration(finish-now) : running.every(job => job.previous_seconds != null) ? "next slot any moment" : "") : "";
}
function explain(item) {
    const key = category(item), dep = byId.get(item.blocker), job = slotsByItem.get(item.id);
    let text = item.reason || readable(item.stage);
    if ((key === "waiting" || key === "blocked") && dep) {
        const platform = snapshot.platforms[dep.target];
        const reason = key === "blocked" ? text + " · failed dependency " : "waits for ";
        text = reason + repositoryName(dep.repo) + " " + dep.version + " · " + (platform?.distribution_label || platform?.distribution || dep.target) + " " + (platform?.arch || "") +
            " (" + readable(dep.stage) + ")";
    } else if (key === "ready") {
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
        $("notice").textContent = (await response.json()).message;
    } catch {
        $("notice").textContent = "Connection lost while submitting the action";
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
    if (delta.restores) {
        syncRows($("restores"),Object.entries(snapshot.restores),([id])=>id,createTag("p"),(p,[,r])=>
            writeText(p,"Restore to " + (r.publication ? "publication " + r.publication : r.target) + " · " + r.status + (r.reason ? " · " + r.reason : "")));
    }
}
function setConnection(label, reason = "") {
    const status = $("connection");
    if (status.textContent !== label) { status.textContent = label; }
    status.className = label === "Live" ? "live" : ["Reconnecting…","Error"].includes(label) ? "offline" : "";
    document.body.classList.toggle("stale",label === "Reconnecting…");
    status.title = reason || label;
}
function connect() {
    setConnection(events ? "Reconnecting…" : "Connecting");
    events?.close();
    sequence = 0;
    events = new EventSource(snapshot ? "/events?recover=1" : "/events");
    events.addEventListener("snapshot",receive);
    events.addEventListener("patch",receive);
    events.onerror = () => setConnection("Reconnecting…");
}
function section(parent, name, label) {
    let node = parent.querySelector(":scope > ."+name);
    if (!node) {
        node = element("section",undefined,name);
        if (label) { node.append(element("h2",label)); }
        node.append(element("div",undefined,"section-body"));
        parent.append(node);
    }
    return node.lastElementChild;
}
function releases(name) {
    return Object.keys(snapshot.release_sizes).filter(id => snapshot.packages[id.split("/")[0]] === name)
        .sort((a,b) => sortName.compare(b.split("/")[1],a.split("/")[1]));
}
function scopeOf(item) { return item.package + "/" + item.version; }
function progress(td,counts,total) {
    if (!td.firstChild) { td.append(element("span",undefined,"progress"),element("span")); }
    syncRows(td.firstChild,Object.keys(states),identity,createTag("i"),(i,key)=>{
        i.className = key;
        i.style.width = (total ? 100 * counts[key] / total : 0)+"%";
    });
    writeText(td.lastChild," "+counts.published+"/"+total);
}
function totals(items,total) {
    const counts = Object.fromEntries(Object.keys(states).map(k => [k,0]));
    counts.published = total;
    for (const item of items) {
        const key = category(item);
        if (key !== "published") { counts.published--; }
        if (key !== "published" && key !== "failed" && key in counts) { counts[key]++; }
        if (item.attention) { counts.failed++; }
    }
    return counts;
}
function releaseTable(parent,name) {
    const groups = Map.groupBy(byId.values(),scopeOf);
    const entries = name ? releases(name) : repos;
    if (!name) { parent.style.setProperty("--rows",repos.length+1); }
    table(parent,[...(name ? [] : ["Repository"]),name ? "Release" : "Latest release","Progress",...Object.values(states)],
        entries,identity,key=>{
            const repo = name || key, id = name ? key : releases(repo)[0];
            const size = snapshot.release_sizes[id] || 0, counts = totals(groups.get(id) || [],size);
            return [...(name ? [] : [linkFact(repositoryName(repo),url("repository",repo))]),
                id ? linkFact(id.split("/")[1],url("release",...id.split("/"))) : "—", td=>progress(td,counts,size),
                ...Object.keys(states).map(k=>id ? {...linkFact(String(counts[k]),filterURL(k,id)),label:repo+" "+id+" "+states[k]+" "+counts[k]} : "—")];
        },Boolean(name));
}
function buildTable(parent,items,empty="No builds.") {
    table(parent,["Build","Target","State"],items,i=>i.id,item=>[
        buildFact(item.id,item.package+" "+item.version),buildFact(item.id,item.target),{state:category(item),text:readable(item.stage)}]);
    if (!parent.lastChild.matches("p")) { parent.append(element("p")); }
    writeText(parent.lastChild,items.length ? "" : empty);
}
function publicationSummary() {
    const job = Object.values(snapshot.attempts).find(j => j.kind === "publication");
    const count = Array.from(byId.values()).filter(i => category(i) === "built" && !publishing.has(i.id)).length;
    return [job ? "№"+job.publication+" · "+job.item_count+" builds" : "Idle",String(count)];
}
function overview(parent) {
    const items = [...byId.values()], failures = items.filter(i => i.attention);
    const total = Object.values(snapshot.release_sizes).reduce((a,b) => a+b,0), counts = totals(items,total);
    const status = section(parent,"summary");
    attribute(status,"class","section-body statusline");
    const paused = snapshot.paused ? "Dispatch paused since "+(snapshot.paused_at ? clock(snapshot.paused_at) : "unavailable")+" by "+(snapshot.paused_by || "unavailable") : "Dispatch enabled";
    fields(status,[{key:"attention",...linkFact(failures.length+(failures.length===1 ? " needs attention" : " need attention"),filterURL("failed"))},
        ...Object.entries(states).map(([state,label])=>({state,...linkFact(label+" "+counts[state],filterURL(state))})),
        linkFact(paused,url("dispatch")),linkFact(total+" builds",filterURL("all"))]);
    releaseTable(section(parent,"repositories","Repositories"));
    buildTable($("attention").lastElementChild,failures,"Nothing needs attention");
}
function releaseView(parent,items) {
    const platforms = Map.groupBy(items,i => snapshot.platforms[i.target]?.distribution || i.target);
    const rows = [...platforms].sort(([a],[b]) => sortName.compare(a,b)).flatMap(([dist,group]) =>
        [...Map.groupBy(group,i=>snapshot.platforms[i.target]?.release || "")].map(([version,builds])=>({dist,version,builds})));
    table(parent,["Distribution","Release","Architectures","Published / total"],rows,r=>r.dist+"/"+r.version,({dist,version,builds})=>[
        snapshot.platforms[builds[0].target]?.distribution_label || dist,version,td=>{
            td.className = "arches";
            fields(td,builds.map(i=>({...buildFact(i.id,(snapshot.platforms[i.target]?.arch || i.target)+" · "+readable(i.stage)),state:category(i)})));
        },builds.filter(i=>category(i)==="published").length+"/"+builds.length]);
}
function record(parent,entries) {
    syncRows(parent,entries,([label,value])=>label==="Built with" ? value.href : label,()=>container("dl",element("dt"),element("dd")),(dl,[label,value])=>{
        writeText(dl.firstChild,label);
        fields(dl.lastChild,[value ?? "—"]);
    });
}
async function buildView(parent,item,revision,serial) {
    const response = await fetch("/api/dashboard/items/"+encodeURIComponent(item.id));
    if (!response.ok) { throw new Error("Attempt history unavailable"); }
    const data = await response.json();
    if (serial === renderId) {
        const entries = data.attempts.filter(e=>!revision || String(e.revision)===revision).reverse();
        const selected = Number(revision || item.revision), historical = selected !== item.revision;
        const latest = entries.find(e=>e.revision===selected), output = data.entries.find(e=>e.revision===selected);
        const summary = section(parent,"build-status"), reason = historical ? "Revision "+revision+" · "+(latest?.outcome || (output ? "Published output" : "Historical output"))
            : category(item)==="published" ? "Available in the feed." : explain(item);
        const facts = [{key:"reason",text:reason}];
        if (!historical) {
            facts.push({key:"state",text:readable(item.stage),state:category(item)});
            if (data.previous_seconds != null) { facts.push("Last successful build took "+duration(data.previous_seconds)+"."); }
            if (item.blocker) { facts.push(buildFact(item.blocker,"Waiting on "+item.blocker)); }
            if (item.acknowledged) { facts.push("Acknowledged"); }
            for (const [field,label] of [["superseded_by","Superseded by"],["replacement","Replacement"]]) {
                if (item[field]) { facts.push(buildFact(item[field],label+" "+item[field])); }
            }
            for (const name of item.actions || []) {
                facts.push({key:name,text:name[0].toUpperCase()+name.slice(1),action:()=>action(name,{item:item.id,request:item.request,attempt:item.attempt})});
            }
        }
        if (output || category(item)==="built" || item.stage==="publication failed") {
            facts.push(linkFact("Publication"+(output?.published_at ? " · "+clock(output.published_at) : ""),url("publication")));
        }
        fields(summary,facts);
        if (!historical) { summary.firstChild.id = "reason"; }
        const frozen = [["Target",item.target],["Request",latest?.request ?? (historical ? null : item.request)],["Revision",selected],
            ["Identity",latest?.identity ?? output?.identity ?? (historical ? null : item.identity)]];
        for (const [label,hash] of [["Source commit",latest?.commit],["CI commit",latest?.ci_commit]]) {
            if (hash) { frozen.push([label,linkFact(hash.slice(0,12),"https://github.com/"+item.repo+"/commit/"+encodeURIComponent(hash))]); }
        }
        record(section(parent,"build-record","Build record"),frozen);
        const ids = historical || !data.dependencies ? (latest?.bindings || []).map(d=>[d.package,d.version,d.target.id].join("/")) : data.dependencies;
        fields(section(parent,"dependencies","Dependencies"),ids.length ? ids.map(id=>buildFact(id)) : ["None recorded."]);
        const held = historical ? [] : data.dependents || [];
        fields(section(parent,"dependents","Holds up "+held.length+" builds"),held.length ? held.map(id=>buildFact(id)) : ["None recorded."]);
        writeText(parent.querySelector(".dependents h2"),"Holds up "+held.length+" builds");
        const attempts = section(parent,"attempts","Attempts"), when = time=>time == null ? "—" : clock(time);
        table(attempts,["#","Dispatched","Claimed","Finished","Outcome","GitHub run"],entries,e=>e.revision+"/"+e.attempt,e=>[
            e.attempt,when(e.timings.dispatched_at),when(e.timings.claimed_at),when(e.timings.completed_at),e.outcome || readable(e.run_state),
            e.run ? linkFact(String(e.run),"https://github.com/"+snapshot.workflow_repository+"/actions/runs/"+e.run) : "—"]);
        if (!attempts.querySelector(":scope > div")) { attempts.append(element("div"),element("p")); }
        syncRows(attempts.querySelector(":scope > div"),entries,e=>e.revision+"/"+e.attempt,()=>container("details",element("summary"),element("div")),(details,e)=>{
            writeText(details.firstChild,"Revision "+e.revision+" · attempt "+e.attempt);
            const timings = Object.entries(e.timings).filter(([k])=>!k.endsWith("_at")).map(([k,v])=>[readable(k),duration(v)]);
            const bindings = e.bindings.map(d=>{
                const id = [d.package,d.version,d.target.id].join("/");
                return ["Built with",linkFact(id+" · r"+d.revision,buildURL(id)+"/"+d.revision)];
            });
            record(details.lastChild,[...(e.reason ? [["Reason",e.reason]] : []),...timings,...bindings]);
        });
        writeText(attempts.lastChild,entries.length ? "" : revision ? "Revision no longer retained." : "No attempts recorded.");
    }
}
function publication(parent) {
    const [active,next] = publicationSummary(), last = snapshot.last_publication;
    const job = Object.values(snapshot.attempts).find(j => j.kind === "publication");
    const info = [["Current",active],["Next",next],["Last published",last ? "№ "+last.id+" · "+clock(last.at) : "—"]];
    if (job) {
        info.push(["Stage",readable(job.stage)],["Run log",job.run ? linkFact("Run log","https://github.com/"+snapshot.workflow_repository+"/actions/runs/"+job.run) : "—"]);
    }
    record(section(parent,"publication-queue","Publication queue"),info);
    buildTable(section(parent,"current","Current"),(job?.plan || []).map(id=>byId.get(id)).filter(Boolean));
    buildTable(section(parent,"next","Next"),[...byId.values()].filter(i=>category(i)==="built" && !publishing.has(i.id)));
    const failures = Object.entries(snapshot.publications);
    table(section(parent,"publication-failures","Publication failures"),["Publication","Reason","Action"],failures,([serial])=>serial,
        ([serial,p])=>[serial,p.reason,{key:"retry",text:"Retry",action:()=>action("retry",{publication:p.id})}]);
}
function dispatch(parent) {
    table(parent,["Changed at","Operator","Dispatch"],Object.entries(snapshot.dispatch_changes).sort(([a],[b])=>Number(b)-Number(a)),
        ([id])=>id,([,e])=>[e.changed_at ? clock(e.changed_at) : "Unavailable",e.changed_by ?? "Unavailable",e.paused ? "Paused" : "Enabled"]);
}
function storeRow(data,version) {
    if ((versions.get(data.id) ?? -1) <= version) {
        const [pkg,v,target] = data.id.split("/");
        const state = data.state || (["build_running","queued_on_github"].includes(data.stage) ? "processing" : data.stage);
        byId.set(data.id,{...data,package:pkg,version:v,target,state,repo:snapshot.packages[pkg]});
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
async function render(navigate=false) {
    const current = ++renderId, [page,...parts] = splitRoute(), scope = parts.slice(page === "builds" ? 1 : 0).slice(0,2).join("/");
    const repo = page === "repository" ? parts[0] : snapshot.packages[scope.split("/")[0]], id = parts.slice(0,3).join("/");
    const parent = $("content");
    if (navigate) {

        parent.replaceChildren();
        const crumb = [];
        if (page) { crumb.push(anchor("Overview",url())); }
        if (repo && page !== "repository") { crumb.push(anchor(repositoryName(repo),url("repository",repo))); }
        if (scope && repo && !["repository","release"].includes(page)) { crumb.push(anchor(scope,url("release",...scope.split("/")))); }
        $("crumb").replaceChildren(...crumb);
        $("operations").hidden = Boolean(page) && page !== "dispatch";
        $("attention").hidden = Boolean(page);
        Timeline.open(!page ? "overview" : page === "repository" ? "repository/"+repo : page === "release" ? "release/"+scope : page === "build" ? "build/"+id : "");
    }
    try {
        if (repo && ["release","build","builds"].includes(page)) { await repository(repo); }
        else if (page === "builds" && ["published","all"].includes(parts[0])) { await Promise.all(repos.map(repository)); }
        if (current === renderId) {
            const items = [...byId.values()];
            if (!page) { overview(parent); }
            else if (page === "repository") { releaseTable(section(parent,"releases","Releases"),repo); }
            else if (page === "release") { releaseView(section(parent,"targets","Targets"),items.filter(i=>scopeOf(i)===scope)); }
            else if (page === "builds") { buildTable(section(parent,"builds"),items.filter(i=>(!scope || scopeOf(i)===scope) && (parts[0]==="all" || matchesState(i,parts[0])))); }
            else if (page === "build" && byId.has(id)) { await buildView(parent,byId.get(id),parts[3],current); }
            else if (page === "publication") { publication(parent); }
            else if (page === "dispatch") { dispatch(section(parent,"dispatch")); }
            else { fields(parent,[linkFact("Overview",url())]); }
        }
    } catch (error) { if (current === renderId) { writeText($("notice"),error.message); } }
    if (current === renderId) {
        const title = {repository:repo,release:scope,build:id,builds:labels[parts[0]] || "All builds",publication:"Publication",dispatch:"Dispatch history","":"Overview"}[page] || "Page unavailable";
        writeText($("page-title"),title);
        document.title = title+" · core-ci";
    }
}
function tick() {
    if (snapshot) {
        Timeline.tick();
        $("uptime").textContent = duration(currentTime()-snapshot.daemon_started_at);
        const reason = $("reason"), item = byId.get(splitRoute().slice(1,4).join("/"));
        if (reason && item && ["active","ready","built"].includes(category(item))) { reason.textContent = explain(item); }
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
            snapshot = {timeline_releases:{},packages:{},repo_sizes:{},release_sizes:{},attempts:{},platforms:{},publications:{},restores:{},dispatch_changes:{}};
        }
        for (const [key,value] of Object.entries(delta)) {
            if (["timeline_releases","packages","repo_sizes","release_sizes","attempts","platforms","publications","restores","dispatch_changes"].includes(key)) {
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
            const queued = [...byId.values()].filter(i => category(i) === "ready").sort((a,b) => a.queue_order[0]-b.queue_order[0] || a.queue_order[1]-b.queue_order[1]);
            queuePositions = new Map(queued.map((i,k) => [i.id,k+1]));
        }
        if (initial || delta.attempts) {
            snapshot.slots = Object.values(snapshot.attempts).filter(a => a.stage !== "awaiting_report");
            slotsByItem = new Map(snapshot.slots.map(a => [a.item,a]));
            const writer = Object.values(snapshot.attempts).find(a => a.kind === "publication" && !a.reconciled);
            publishing = new Map((writer?.plan || []).map(id => [id,"№ "+writer.publication]));
        }
        repos = [...new Set([...Object.keys(snapshot.repo_sizes),...Object.values(snapshot.packages)])].sort(sortName.compare);
        $("stamp").textContent = clock(delta.generated_at);
        setConnection(snapshot.load_error ? "Error" : snapshot.discovery_ready ? "Live" : "Recovering",snapshot.load_error);
        operations(delta);
        Timeline.merge(delta,initial);
        if (initial) {
            $("daemon-version").textContent = snapshot.daemon_version;
            $("online").textContent = clock(snapshot.daemon_started_at);
            $("session").textContent = snapshot.email;
            $("pause").disabled = $("reconcile").disabled = false;
        }
        const redraw = page === "build" ? affectsBuild || delta.platforms :
            page === "dispatch" ? delta.dispatch_changes :
            Object.keys(delta).some(k => !["pass","version","generated_at","discovery_ready","load_error"].includes(k));
        if (initial || redraw) { render(initial && !$("content").children.length); }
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
window.addEventListener("hashchange",() => { if (snapshot) { $("notice").textContent = ""; render(true); document.querySelector("main").scrollTop = 0; } });
$("pause").onclick = () => action("dispatch-paused",{paused:!snapshot.paused});
$("restore").onclick = () => action("restore",{target:$("point").value});
$("reconcile").onclick = () => action("reconcile",{});
$("admit").onsubmit = event => { event.preventDefault(); action("admit-tag",Object.fromEntries(new FormData(event.currentTarget))); };
setInterval(tick,1000);
connect();
