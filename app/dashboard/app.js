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
const buildLink = (item, text = item.id) => anchor(text, buildURL(item.id));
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
function runLink(run,label = "Run log") {
    const host = snapshot.workflow_repository.split("/").map(encodeURIComponent).join("/");
    return run ? anchor(label, "https://github.com/" + host + "/actions/runs/" + encodeURIComponent(run), "external") : element("span", "—", "muted");
}
function dot(key) {
    const el = element("i", undefined, "dot " + key);
    el.setAttribute("aria-hidden", "true");
    return el;
}
function badge(key, text) {
    const el = element("span", undefined, "badge");
    el.append(dot(key), text);
    return el;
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
function failureActions(item) {
    const {id, request, attempt} = item;
    return (item.actions || []).map(name => button(name[0].toUpperCase()+name.slice(1), () => action(name, {item:id, request, attempt})));
}
function readable(stage) {
    return stages[stage] || String(stage).replaceAll("_", " ");
}
function matchesState(item, key) {
    return key === "failed" ? item.attention : category(item) === key;
}
function table(headers) {
    const el = element("table"), body = element("tbody"), head = element("tr");
    for (const text of headers) { head.append(element("th", text)); }
    el.append(container("thead", head), body);
    const wrapper = container("div", el);
    wrapper.className = "scroll";
    return {wrapper, body};
}
function addRow(body, cells) {
    const row = element("tr");
    for (const cell of cells) { row.append(container("td", cell)); }
    body.append(row);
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
        point.replaceChildren(...delta.rollback_points.map(id => new Option(id.publication ? "Publication " + id.publication : id.name,id.name)));
        if (delta.rollback_points.some(p => p.name === selected)) { point.value = selected; }
        $("restore").disabled = !point.value;
    }
    if (delta.restores) {
        $("restores").replaceChildren(...Object.values(snapshot.restores).map(r => element("p","Restore to " + (r.publication ? "publication " + r.publication : r.target) + " · " + r.status + (r.reason ? " · " + r.reason : ""))));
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
const panel = (label,...children) => container("section",element("h2",label),...children);
function releases(name) {
    return Object.keys(snapshot.release_sizes).filter(id => snapshot.packages[id.split("/")[0]] === name)
        .sort((a,b) => sortName.compare(b.split("/")[1],a.split("/")[1]));
}
function scopeOf(item) { return item.package + "/" + item.version; }
function progress(counts,total) {
    const bar = element("span",undefined,"progress");
    bar.setAttribute("aria-hidden","true");
    const keys = ["published","built","active","ready","waiting","failed"];
    for (const key of keys) {
        if (counts[key]) {
            const segment = element("i",undefined,key);
            segment.style.width = 100 * counts[key] / total + "%";
            bar.append(segment);
        }
    }
    return container("span",bar," "+counts.published+"/"+total);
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
function releaseTable(name) {
    const tableView = table([...(name ? [] : ["Repository"]),name ? "Release" : "Latest release","Progress",...Object.values(states)]);
    const groups = Map.groupBy(byId.values(),scopeOf);
    function row(repo,id) {
        const size = snapshot.release_sizes[id] || 0, counts = totals(groups.get(id) || [], size);
        const cells = name ? [] : [anchor(repositoryName(repo),url("repository",repo))];
        cells.push(id ? anchor(id.split("/")[1],url("release",...id.split("/"))) : "—",progress(counts,size));
        for (const [key,label] of Object.entries(states)) {
            const link = anchor(String(counts[key]),filterURL(key,id));
            link.setAttribute("aria-label",repo+" "+(id || "")+" "+label+" "+counts[key]);
            cells.push(id ? link : "—");
        }
        addRow(tableView.body,cells);
    }
    if (name) { for (const id of releases(name)) { row(name,id); } }
    else { for (const repo of repos) { row(repo,releases(repo)[0]); } }
    return tableView.wrapper;
}
function buildTable(items) {
    const t = table(["Build","Target","State"]);
    for (const item of items) {
        addRow(t.body,[buildLink(item,item.package+" "+item.version),buildLink(item,item.target),badge(category(item),readable(item.stage))]);
    }
    return items.length ? t.wrapper : element("p","No builds.");
}
function publicationSummary() {
    const job = Object.values(snapshot.attempts).find(j => j.kind === "publication");
    const count = Array.from(byId.values()).filter(i => category(i) === "built" && !publishing.has(i.id)).length;
    return [job ? "№ "+job.publication+" · "+job.item_count : "Idle",String(count)];
}
function overview() {
    const items = [...byId.values()], failures = items.filter(i => i.attention);
    const total = Object.values(snapshot.release_sizes).reduce((a,b) => a+b,0), counts = totals(items,total);
    const status = element("div",undefined,"statusline");
    status.append(anchor(failures.length ? failures.length+(failures.length === 1 ? " needs attention" : " need attention") : "Nothing needs attention",filterURL("failed")));
    for (const [key,label] of Object.entries(states)) {
        const link = anchor("",filterURL(key));
        link.append(dot(key),label+" "+counts[key]);
        status.append(key === "waiting" || key === "failed" ? " · " : " → ",link);
    }
    const paused = snapshot.paused ? "Dispatch paused since "+(snapshot.paused_at ? clock(snapshot.paused_at) : "unavailable")+" by "+(snapshot.paused_by || "unavailable") : "Dispatch enabled";
    status.append(" · ",anchor(paused,url("dispatch"))," · ",anchor(total+" builds",filterURL("all")));
    const main = element("div");
    if (failures.length) { main.append(panel("Needs attention",buildTable(failures))); }
    main.append(panel("Repositories",releaseTable()));
    const side = element("aside");
    const running = snapshot.slots.filter(j => j.kind === "build");
    const slots = element("div",undefined,"slots");
    for (const job of snapshot.slots) { slots.append(element("i",undefined,job.kind === "build" ? "active" : "built")); }
    side.append(panel("Slots",slots,element("strong",snapshot.slots.length+"/"+snapshot.capacity)));
    const jobs = element("ul");
    for (const job of running) {
        const item = byId.get(job.item), platform = snapshot.platforms[item?.target];
        const label = platform ? [item.package+" "+item.version,platform.distribution_label || platform.distribution,platform.release,platform.arch].join(" · ") : job.item;
        jobs.append(container("li",anchor(label,buildURL(job.item))));
    }
    side.append(panel("Building",running.length ? jobs : "Idle"));
    const [active,next] = publicationSummary();
    side.append(panel("Publication",container("p",anchor("Current · "+active,url("publication"))),
        container("p",anchor("Next · "+next,url("publication")))));
    const layout = container("div",main,side); layout.className = "layout";
    return container("div",status,layout);
}
function releaseView(items) {
    const t = table(["Distribution","Release","Architectures","Published / total"]);
    const platforms = Map.groupBy(items,i => snapshot.platforms[i.target]?.distribution || i.target);
    for (const [dist,group] of [...platforms].sort(([a],[b]) => sortName.compare(a,b))) {
        const versions = Map.groupBy(group,i => snapshot.platforms[i.target]?.release || "");
        for (const [v,builds] of versions) {
            const arches = element("div",undefined,"arches");
            for (const item of builds) {
                const link = buildLink(item,"");
                link.append(dot(category(item)),(snapshot.platforms[item.target]?.arch || item.target)+" · "+readable(item.stage));
                arches.append(link);
            }
            addRow(t.body,[snapshot.platforms[group[0].target]?.distribution_label || dist,v,arches,builds.filter(i=>category(i)==="published").length+"/"+builds.length]);
        }
    }
    return t.wrapper;
}
function record(fields) {
    const dl = element("dl");
    for (const [name,value] of fields) { dl.append(element("dt",name),container("dd",value ?? "—")); }
    return dl;
}
async function buildView(item,revision) {
    const response = await fetch("/api/dashboard/items/"+encodeURIComponent(item.id));
    if (!response.ok) { throw new Error("Attempt history unavailable"); }
    const data = await response.json();
    const entries = data.attempts.filter(entry => !revision || String(entry.revision) === revision).reverse();
    const selected = Number(revision || item.revision), historical = selected !== item.revision;
    const latest = entries.find(entry => entry.revision === selected);
    const output = data.entries.find(entry => entry.revision === selected);
    const summary = element("section",undefined,"build-status");
    if (historical) {
        summary.append("Revision "+revision+" · "+(latest?.outcome || (output ? "Published output" : "Historical output")));
    } else {
        const reason = element("p",category(item) === "published" ? "Available in the feed." : explain(item));
        reason.id = "reason";
        summary.append(badge(category(item),readable(item.stage)),reason);
        if (data.previous_seconds != null) {
            summary.append(element("p","Last successful build took "+duration(data.previous_seconds)+"."));
        }
        if (item.blocker) { summary.append(anchor("Waiting on "+item.blocker,buildURL(item.blocker))); }
        if (item.acknowledged) { summary.append(element("p","Acknowledged")); }
        for (const [field,label] of [["superseded_by","Superseded by"],["replacement","Replacement"]]) {
            if (item[field]) { summary.append(container("p",anchor(label+" "+item[field],buildURL(item[field])))); }
        }
        const held = data.dependents || [];
        if (held.length) { summary.append(panel("Holds up "+held.length+" builds",...held.map(id=>container("p",anchor(id,buildURL(id)))))); }
        summary.append(...failureActions(item));
    }
    if (output || category(item) === "built" || item.stage === "publication failed") {
        summary.append(container("p",anchor("Publication",url("publication")),output?.published_at ? " · "+clock(output.published_at) : ""));
    }
    const history = table(["#","Dispatched","Claimed","Finished","Outcome","GitHub run"]);
    const attempts = panel("Attempts",history.wrapper);
    for (const entry of entries) {
        const timings = entry.timings, when = time => time == null ? "—" : clock(time);
        addRow(history.body,[entry.attempt,when(timings.dispatched_at),when(timings.claimed_at),
            when(timings.completed_at),entry.outcome || readable(entry.run_state),runLink(entry.run,String(entry.run))]);
        const details = [];
        if (entry.reason) { details.push(["Reason",entry.reason]); }
        for (const [key,value] of Object.entries(timings)) {
            if (!key.endsWith("_at")) { details.push([readable(key),duration(value)]); }
        }
        for (const dep of entry.bindings) {
            const id = [dep.package,dep.version,dep.target.id].join("/");
            details.push(["Built with",anchor(id+" · r"+dep.revision,buildURL(id)+"/"+dep.revision)]);
        }
        if (details.length) {
            attempts.append(container("details",element("summary","Revision "+entry.revision+" · attempt "+entry.attempt),record(details)));
        }
    }
    if (!entries.length) { attempts.append(revision ? "Revision no longer retained." : "No attempts recorded."); }
    const ids = historical || !data.dependencies ? (latest?.bindings || []).map(dep => [dep.package,dep.version,dep.target.id].join("/")) : data.dependencies;
    const dependencies = panel("Dependencies",...(ids.length ? ids.map(id => container("p",anchor(id,buildURL(id)))) : ["None recorded."]));
    const fields = [["Target",item.target],["Request",latest?.request ?? (historical ? null : item.request)],["Revision",selected],
        ["Identity",latest?.identity ?? output?.identity ?? (historical ? null : item.identity)]];
    for (const [label,hash] of [["Source commit",latest?.commit],["CI commit",latest?.ci_commit]]) {
        if (hash) { fields.push([label,anchor(hash.slice(0,12),"https://github.com/"+item.repo+"/commit/"+encodeURIComponent(hash))]); }
    }
    const view = panel("Build record",record(fields));
    return container("div",summary,attempts,dependencies,view);
}
function publication() {
    const [active,next] = publicationSummary(), last = snapshot.last_publication;
    const job = Object.values(snapshot.attempts).find(j => j.kind === "publication");
    const view = panel("Publication queue",record([["Current",active],["Next",next],["Last published",last ? "№ "+last.id+" · "+clock(last.at) : "—"]]));
    if (job) { view.append(element("p",readable(job.stage)),runLink(job.run)); }
    const built = [...byId.values()].filter(i => category(i) === "built");
    view.append(panel("Current",buildTable((job?.plan || []).map(id => byId.get(id)).filter(Boolean))),
        panel("Next",buildTable(built.filter(i => !publishing.has(i.id)))));
    for (const [serial,p] of Object.entries(snapshot.publications)) {
        view.append(panel("Publication "+serial,element("p",p.reason),button("Retry",() => action("retry",{publication:p.id}))));
    }
    return view;
}
function dispatch() {
    const t = table(["Changed at","Operator","Dispatch"]);
    for (const [,event] of Object.entries(snapshot.dispatch_changes).sort(([a],[b]) => Number(b)-Number(a))) {
        addRow(t.body,[event.changed_at ? clock(event.changed_at) : "Unavailable",event.changed_by,event.paused ? "Paused" : "Enabled"]);
    }
    return t.wrapper;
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
async function render() {
    const current = ++renderId, [page,...parts] = splitRoute(), scope = parts.slice(page === "builds" ? 1 : 0).slice(0,2).join("/");
    const repo = page === "repository" ? parts[0] : snapshot.packages[scope.split("/")[0]];
    const id = parts.slice(0,3).join("/");
    let title = "Overview", view;
    const crumb = [];
    if (page) { crumb.push(anchor("Overview",url())); }
    if (repo && page !== "repository") { crumb.push(anchor(repositoryName(repo),url("repository",repo))); }
    if (scope && repo && page !== "repository" && page !== "release") { crumb.push(anchor(scope,url("release",...scope.split("/")))); }
    try {
        const timelineScope = !page ? "overview" : page === "repository" ? "repository/"+repo : page === "release" ? "release/"+scope : page === "build" ? "build/"+id : "";
        Timeline.open(timelineScope);
        if (repo && ["release","build","builds"].includes(page)) { await repository(repo); }
        else if (page === "builds" && ["published","all"].includes(parts[0])) { await Promise.all(repos.map(repository)); }
        const items = [...byId.values()];
        if (!page) { view = overview(); }
        else if (page === "repository") { title = repo; view = releaseTable(repo); }
        else if (page === "release") { title = scope; view = releaseView(items.filter(i => scopeOf(i) === scope)); }
        else if (page === "builds") {
            title = labels[parts[0]] || "All builds";
            view = buildTable(items.filter(i => (!scope || scopeOf(i) === scope) && (parts[0] === "all" || matchesState(i,parts[0]))));
        } else if (page === "build" && byId.has(id)) { title = id; view = await buildView(byId.get(id),parts[3]); }
        else if (page === "publication") { title = "Publication"; view = publication(); }
        else if (page === "dispatch") { title = "Dispatch history"; view = dispatch(); }
        else { title = "Page unavailable"; view = anchor("Overview",url()); }
    } catch (error) { view = element("p",error.message); }
    if (current === renderId) {
        $("page-title").textContent = title;
        document.title = title+" · core-ci";
        $("crumb").replaceChildren(...crumb);
        $("content").replaceChildren(view);
        $("operations").hidden = Boolean(page) && page !== "dispatch";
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
        if (initial || redraw) { render(); }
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
window.addEventListener("hashchange",() => { if (snapshot) { $("notice").textContent = ""; render(); document.querySelector("main").scrollTop = 0; } });
$("pause").onclick = () => action("dispatch-paused",{paused:!snapshot.paused});
$("restore").onclick = () => action("restore",{target:$("point").value});
$("reconcile").onclick = () => action("reconcile",{});
$("admit").onsubmit = event => { event.preventDefault(); action("admit-tag",Object.fromEntries(new FormData(event.currentTarget))); };
setInterval(tick,1000);
connect();
