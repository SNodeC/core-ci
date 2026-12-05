"use strict";

const $ = id => document.getElementById(id);
let onRepo, directoryPage, params;
const labels = {
    active: "Building", finishing: "Finishing", ready: "Ready", waiting: "Waiting", built: "To publish", published: "Published",
    failed: "Needs attention", unsupported: "Unsupported", other: "Other builds"
};
const stages = {
    build_running: "Building", queued_on_github: "Queued on GitHub",
    report_received_awaiting_completion: "Finishing", completed_awaiting_report: "Awaiting final report",
    queued: "Ready", waiting: "Waiting", built: "Built, waiting for publication",
    published: "Published", failed: "Failed", blocked: "Blocked", unsupported: "Unsupported",
    "publication failed": "Publication failed"
};

const sortName = new Intl.Collator(undefined, {numeric:true});
const displayTime = new Intl.DateTimeFormat("en-GB", {dateStyle:"medium", timeStyle:"medium", timeZone:"UTC"});
const clock = seconds => displayTime.format(new Date(seconds * 1000)) + " UTC";
const repositoryName = repo => repo.split("/").at(-1);
let pageSize = 8;
let snapshot, rows, byId, slotsByItem, repos, repo, release, choice, search = "", limit = pageSize;
let catalog, catalogOrder, distributionLabels, releaseBuilds;

const stacked = matchMedia("(max-width:1180px)");
function placeSidebar() {
    const side = $("side"), host = document.querySelector(stacked.matches ? ".activity" : ".layout");
    if (side && side.parentNode !== host) { host.append(side); }
}
stacked.addEventListener("change",placeSidebar);
placeSidebar();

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
function relativeRepo(name, version, item) {
    const q = new URLSearchParams({repo:name});
    if (version) { q.set("version",version); }
    if (item) {
        const [pkg,,target] = item.split("/");
        q.set("package",pkg);
        q.set("target",target);
    }
    return "/repository.html?" + q;
}
function targetLink(item, text) {
    return anchor(text, relativeRepo(item.repo, item.version, item.id), "entity");
}
function runLink(run) {
    const host = snapshot.workflow_repository.split("/").map(encodeURIComponent).join("/");
    return run ? anchor("Run log", "https://github.com/" + host + "/actions/runs/" + encodeURIComponent(run), "external") : element("span", "—", "muted");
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
    if (["blocked","failed","publication failed"].includes(item.stage)) { key = "failed"; }
    else if (item.stage === "report_received_awaiting_completion" && slotsByItem.has(item.id)) { key = "finishing"; }
    else if (item.state === "processing" && slotsByItem.has(item.id)) { key = "active"; }
    else if (item.stage === "queued") { key = "ready"; }
    else if (item.stage === "waiting") { key = "waiting"; }
    else if (item.state === "built") { key = "built"; }
    else if (item.state === "published") { key = "published"; }
    else if (item.stage === "unsupported") { key = "unsupported"; }
    return key;
}
function needsAttention(item) {
    return category(item) === "failed" && !(item.stage === "failed" && (item.acknowledged || item.superseded_by));
}
function failureActions(item) {
    const controls = [];
    if (item.retryable) { controls.push(retry(item)); }
    if (item.stage === "failed" && item.attempt && needsAttention(item)) {
        const {id, request, attempt} = item;
        controls.push(button("Acknowledge", () => action("acknowledge", {item:id, request, attempt})));
    }
    return controls;
}
function readable(stage) {
    return stages[stage] || String(stage).replaceAll("_", " ");
}
function count(list, key) {
    return list.filter(item => category(item) === key).length;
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
function repoRows() {
    return snapshot.items.filter(item => item.repo === repo && item.version === release);
}
function repoVersions() {
    return [...new Set(snapshot.items.filter(item => item.repo === repo).map(item => item.version))].sort(sortName.compare).reverse();
}
function choose(next) {
    choice = next;
    limit = pageSize;
    render();
}
function renderMetrics() {
    for (const [key,label] of Object.entries(labels)) {
        const total = key === "published" && !onRepo ? totalBuilds() - rows.filter(i => category(i) !== "published").length : count(rows,key);
        if (["active","finishing","ready","waiting","built","published"].includes(key)) {
            let b = $("metrics").querySelector('[data-filter="'+key+'"]');
            if (!b) {
                b = button("", () => choose(choice === key ? (onRepo ? "all" : "jobs") : key), "metric");
                b.dataset.filter = key;
                const name = element("span",undefined,"label");
                name.append(dot(key), label);
                b.append(name, element("strong"), element("span",undefined,"filter-icon"));
                $("metrics").append(b);
            }
            b.children[1].textContent = String(total);
            b.lastChild.textContent = choice === key ? "✓" : "›";
            b.setAttribute("aria-pressed", String(choice === key));
            b.setAttribute("aria-label", label + ", " + total + " builds. Filter list.");
        }
    }
}
function elapsed(since) {
    const minutes = Math.max(0, Math.floor((currentTime() - since) / 60));
    const hours = Math.floor(minutes / 60);
    return hours ? hours + "h " + minutes % 60 + "m" : minutes ? minutes + "m" : "<1m";
}
function explain(item) {
    const key = category(item);
    let text = item.reason || readable(item.stage);
    if (key === "finishing") { text = "Final report received · waiting for the GitHub run to complete and release its slot."; }
    else if (key === "ready") {
        const busy = snapshot.slots.length, slots = snapshot.capacity;
        const capacity = busy + "/" + slots + " busy";
        text = snapshot.paused ? "Ready · dispatch paused" : busy >= slots
            ? "Ready · waiting for a free slot (" + capacity + ")" : "Ready · awaiting dispatch (" + capacity + ")";
    } else if (key === "waiting") {
        const dep = byId.get(item.blocker);
        if (dep) {
            const state = category(dep), since = slotsByItem.get(dep.id)?.since;
            const phrase = state === "active" && dep.stage === "build_running" ? "building" + (since ? " (" + elapsed(since) + ")" : "")
                : ({built:"built",finishing:"finishing",ready:"ready",waiting:"waiting"})[state] || readable(dep.stage).toLowerCase();
            text = dep.package + " " + dep.version + " " + phrase + " → " +
                (state === "failed" ? "needs resolution" : "starts on publish");
        } else { text = "Waiting for dependency publication"; }
    }
    return text;
}
function publicationName(job) {
    const committed = job.reconciled;
    const pending = snapshot.items.filter(i => i.state === "built" && category(i) === "built").length;
    const next = Math.max(0, pending - (committed ? 0 : job.item_count));
    return "Publication p." + job.item.split(".").at(-1) + " · " + job.item_count + " builds · " + next + " more in the next publication";
}
function renderJobs() {
    const jobs = [...snapshot.slots];

    jobs.sort((a,b) => Number(b.kind === "publication") - Number(a.kind === "publication") || a.since - b.since);
    const t = table(["Build","Target","Status","Elapsed","GitHub"]);
    for (const job of jobs.slice(0,limit)) {
        const item = byId.get(job.item), writer = job.kind === "publication";
        const detail = item ? itemLink(item,job.revision,job.attempt,false,item.package + " " + item.version) : element("strong",writer ? publicationName(job) : job.item,"operation");
        const name = writer && job.stage === "running" ? "Publishing" : readable(item?.stage || job.stage);
        addRow(t.body,[detail,element("span",item?.target || ""),badge(writer ? "writer" : category(item || {}),name),
            jobDuration(job.since),runLink(job.run)]);
        if (item) { phoneIdentity(t.body.lastChild,item); }
        if (writer) {
            const row = t.body.lastChild;
            row.className = "writer-row";
            row.cells[1].remove();
            row.cells[0].colSpan = 2;
        }
    }
    $("list-title").textContent = "Active jobs · " + snapshot.slots.length;
    const pending = snapshot.publication_awaiting_report;
    $("list-note").replaceChildren(...(pending ? [publicationName(pending) + " · awaiting final report · slot released · ",runLink(pending.run)] : []));
    $("table").replaceChildren(jobs.length ? t.wrapper : element("p","No jobs in progress.","empty"));
    footer(jobs.length,"jobs");
}
function footer(total,unit) {
    const box = $("foot");
    box.replaceChildren();
    if (total > 0) {
        const body = element("div",undefined,"foot");
        body.append(element("span",Math.min(total,limit) + " of " + total + " " + unit));
        if (total > limit) { body.append(button("Show all " + total + " " + unit, () => { limit = Infinity; render(); },"reveal")); }
        else if (limit === Infinity && total > pageSize) { body.append(button("Show fewer",() => { limit = pageSize; render(); },"reveal")); }
        box.append(body);
    }
}
function phoneIdentity(row,item) {
    const build = item.package + " " + item.version;
    row.cells[0].dataset.target = item.target;
    row.cells[0].classList.toggle("long-name",build.length + item.target.length > 39);
}
function matchesSearch(item) {
    return !onRepo || (item.target + " " + item.package).toLowerCase().includes(search.toLowerCase());
}
const phone = matchMedia("(max-width:600px)");
const byRelease = item => JSON.stringify([item.repo, item.package, item.version]);
const markers = {active:"▶", finishing:"◐", ready:"◇", waiting:"◷", built:"↑", published:"✓", failed:"!", unsupported:"–", other:"·"};

function grouped(values, key) {
    const groups = new Map();
    for (const value of values) {
        const name = key(value);
        if (!groups.has(name)) { groups.set(name, []); }
        groups.get(name).push(value);
    }
    return groups;
}
function stateSummary(builds) {
    return Object.keys(labels).filter(key => count(builds,key)).map(key => count(builds,key) + " " + labels[key]).join(" · ");
}
function stateCell(item, waiting = 0) {
    const key = category(item), since = slotsByItem.get(item.id)?.since;
    const caption = key === "failed" && item.stage === "blocked" ? "Blocked" : key === "failed" ? "Failed" : labels[key];
    const label = caption + (key === "active" && since ? " " + elapsed(since) : "");
    const cell = button("", () => showDetail(byId.get(item.id)), "state-cell " + key);
    const mark = element("span", markers[key], "state-mark");
    mark.setAttribute("aria-hidden","true");
    cell.append(mark, label);
    if (waiting) { cell.append(element("small","· holds up " + waiting,"impact")); }
    cell.dataset.item = item.id;
    cell.setAttribute("aria-label",item.package + " " + item.version + " · " + item.target + " · " + label + (waiting ? ", holds up " + waiting : ""));
    return cell;
}
function dismissDetail() {
    const url = new URL(location.href);
    if (url.searchParams.has("target")) {
        for (const key of ["target","package","revision","ci_commit","identity"]) { url.searchParams.delete(key); params.delete(key); }
        if (url.hash.startsWith("#attempt-")) { url.hash = ""; }
        history.replaceState(history.state,"",url);
    }
    $("build-detail").close();
}
$("build-detail").addEventListener("cancel",event => { event.preventDefault(); dismissDetail(); });
function showDetail(item) {
    const dialog = $("build-detail");
    const title = element("h2",item.package + " " + item.version);
    title.id = "detail-title";
    const close = button("Close",dismissDetail,"tool");
    const heading = container("div",title,close);
    heading.className = "detail-heading";
    const platform = catalog.get(item.target) || {distribution:item.target};
    const description = element("p",explain(item),"detail-reason");
    dialog.dataset.item = item.id;
    dialog.replaceChildren(heading,element("p",[platform.distribution,platform.release,platform.arch].filter(Boolean).join(" · "),"detail-platform"),description);
    if (item.blocker && byId.has(item.blocker)) {
        const dep = byId.get(item.blocker);
        dialog.append(targetLink(dep,"View dependency · " + dep.package + " " + dep.version + " · " + dep.target));
    }
    if (item.acknowledged) { description.append(" · Acknowledged"); }
    if (item.superseded_by) {
        const [pkg,v,target] = item.superseded_by.split("/");
        dialog.append(anchor("Superseded by "+pkg+" "+v+" · "+target,relativeRepo(item.repo,v,item.superseded_by)));
    }
    dialog.append(...failureActions(item));
    if (item.run) { dialog.append(container("p",runLink(item.run))); }
    const host = element("div");
    dialog.append(element("h3","Attempt history"),host);
    loadHistory(item.id,host,selectedRevision(item));
    if (!dialog.open) { dialog.showModal(); }
    if (!dialog.contains(document.activeElement)) { close.focus(); }
}
function familyMatrix(family, builds, selection, waiters) {
    const section = element("section",undefined,"family");
    section.dataset.family = family;
    const members = new Map(builds.map(i => [i.target,i]));
    const targets = [...catalog.values()].filter(t => t.distribution === family);
    const releases = grouped(targets,t => String(t.release));
    const arches = [...new Set(targets.map(t => t.arch))];
    const shown = builds.filter(i => selection.has(i.id));
    const head = container("header",element("h3",distributionLabels.get(family) ?? family),element("span",shown.length + (shown.length === 1 ? " build" : " builds")));
    section.append(head);
    const grid = element("table",undefined,"build-matrix"), body = element("tbody");
    if (!phone.matches) {
        const tr = container("tr",element("th","Release"));
        for (const arch of arches) {
            const th = element("th",arch); th.scope = "col"; tr.append(th);
        }
        grid.append(container("thead",tr),body);
        grid.classList.toggle("many-arches",arches.length > 4);
        section.append(grid);
    }
    for (const [platformRelease, group] of releases) {
        const platformBuilds = new Map(group.map(t => [t.arch,members.get(t.id)]));
        const visible = [...platformBuilds.values()].filter(i => i && selection.has(i.id));
        if (visible.length) {
            const tr = element("tr"), name = element("th",platformRelease);
            name.scope = "row";
            tr.append(name);
            const list = element("div",undefined,"arch-list");
            for (const arch of arches) {
                const item = platformBuilds.get(arch);
                let cell;
                if (item && selection.has(item.id)) { cell = stateCell(item,waiters?.get(item.id)?.length); }
                else if (!item) { cell = element("span","—","absent"); cell.setAttribute("aria-label","Undeclared combination"); }
                if (phone.matches) {
                    if (cell) { list.append(container("div",element("span",arch),cell)); }
                } else {
                    const td = element("td");
                    if (cell) { td.append(cell); }
                    tr.append(td);
                }
            }
            if (phone.matches) {
                const impact = waiters ? " · holds up " + visible.reduce((n,i) => n + (waiters.get(i.id)?.length || 0),0) : "";
                const summary = container("summary",element("strong",platformRelease),element("span",stateSummary(visible) + impact));
                const release = container("details",summary,list);
                release.className = "platform-release";
                release.dataset.release = platformRelease;
                section.append(release);
            } else { body.append(tr); }
        }
    }
    return section;
}
function matrices(builds, selected = builds, waiters) {
    const root = element("div",undefined,"families"), selection = new Set(selected.map(i => i.id));
    const families = [...grouped(builds,i => catalog.get(i.target).distribution)];
    families.sort((a,b) => Number(b[1].some(i => category(i)==="failed")) - Number(a[1].some(i => category(i)==="failed")) ||
        catalogOrder.get(a[0])-catalogOrder.get(b[0]));
    for (const [family,members] of families) {
        if (members.some(i => selection.has(i.id))) { root.append(familyMatrix(family,members,selection,waiters)); }
    }
    return root;
}
function consumerMatrices(items) {
    const root = element("div",undefined,"consumers");
    for (const [key,builds] of [...grouped(items,byRelease)].sort(([a],[b]) => sortName.compare(a,b))) {
        const consumer = builds[0];
        const heading = container("h3",targetLink(consumer,consumer.package + " " + consumer.version));
        const group = container("section",heading,matrices(releaseBuilds.get(key),builds));
        group.className = "consumer";
        root.append(group);
    }
    return root;
}

function expandableMatrix(detail, name, build, open) {
    const mount = () => {
        if (detail.open && !detail.querySelector(":scope > .families")) {
            detail.insertBefore(build(),detail.children[1] || null);
        }
    };
    detail.open = open;
    if (open && pages.get(name) === true) { mount(); }
    detail.addEventListener("toggle",async () => {
        if (detail.open && await repository(name) && detail.isConnected) { mount(); }
    });
}
function waitingGroups(opened) {
    const groups = new Map();
    for (const item of rows.filter(i => category(i) === "waiting" && matchesSearch(i))) {
        const dep = byId.get(item.blocker);
        const key = dep ? JSON.stringify([dep.repo,dep.package,dep.version]) : "";
        if (!groups.has(key)) { groups.set(key,{dep,items:[]}); }
        groups.get(key).items.push(item);
    }
    const ordered = [...groups.values()].sort((a,b) => b.items.length-a.items.length);
    const list = element("ul",undefined,"deps");
    for (const {dep,items} of ordered.slice(0,limit)) {
        const title = dep ? dep.package + " " + dep.version : "Dependency pending";
        const heading = container("div",element("strong",title));
        const key = dep ? byRelease(dep) : "";
        const builds = releaseBuilds.get(key);
        if (builds) {
            const counts = element("small",stateSummary(builds),"secondary");
            heading.append(counts);
            repository(dep.repo).then(loaded => {
                if (loaded && counts.isConnected) { counts.textContent = stateSummary(releaseBuilds.get(key)); }
            });
        }
        const summary = container("summary",heading,element("span","holds up " + items.length,"num"));
        const group = container("details",summary);
        group.dataset.dependency = key;
        if (dep) {
            expandableMatrix(group,dep.repo,() => {
                const producers = releaseBuilds.get(key);
                return matrices(producers,producers,grouped(items,i => i.blocker));
            },opened.has(key));
        }
        const consumers = element("section",undefined,"waiting-consumers");
        consumers.append(element("h3","Held up"));
        for (const [consumerKey,waiting] of [...grouped(items,byRelease)].sort(([a],[b]) => sortName.compare(a,b))) {
            const consumer = waiting[0];
            const line = container("details",container("summary",consumer.package + " " + consumer.version + ": " + waiting.length + " waiting"));
            line.dataset.consumer = JSON.stringify([key,consumerKey]);
            expandableMatrix(line,consumer.repo,() => matrices(releaseBuilds.get(consumerKey)),opened.has(line.dataset.consumer));
            consumers.append(line);
        }
        group.append(consumers);
        list.append(container("li",group));
    }
    $("list-title").textContent = "Waiting by dependency release";
    $("list-note").textContent = "";
    $("table").replaceChildren(ordered.length ? list : element("p","No matching builds are waiting.","empty"));
    footer(ordered.length,"dependency releases");
}
function buildView() {
    const filtered = rows.filter(i => (choice === "all" || category(i) === choice) && matchesSearch(i));
    $("list-title").textContent = choice === "all" ? "Release builds" : labels[choice];
    $("list-note").textContent = "Select a build for its dependencies and attempt history.";
    $("table").replaceChildren(filtered.length ? (onRepo ? matrices(rows,filtered) : consumerMatrices(filtered))
        : element("p","No matching builds.","empty"));
    $("foot").replaceChildren();
}
function sideCard(title) {
    const section = element("section",undefined,"card");
    section.append(element("h2",title));
    return section;
}
function capacityCard() {
    const box = sideCard("Execution slots");
    const slots = snapshot.slots.filter(s => s.stage !== "awaiting_report");
    const builds = slots.filter(s => s.kind === "build").length;
    const restores = slots.filter(s => s.kind === "restore").length, pubs = slots.length-builds-restores;
    const finishing = count(snapshot.items,"finishing"), building = builds-finishing;
    const total = snapshot.capacity;
    const metric = container("div",element("strong",String(slots.length)),element("small","/ " + total + " occupied"));
    metric.className = "capacity";
    const meter = element("div",undefined,"meter");
    meter.setAttribute("aria-hidden","true");
    for (let n=0; n<total; n++) { meter.append(element("i",undefined,n < building ? "active" : n < builds ? "finishing" : n < slots.length ? "writer" : "")); }
    const legend = container("div",badge("active", building + " building"),badge("finishing",finishing + " finishing"),badge("writer",pubs + (pubs === 1 ? " publication" : " publications")));
    if (restores) { legend.append(badge("writer",restores + (restores === 1 ? " restore" : " restores"))); }
    legend.className = "legend";
    box.append(metric,meter,legend);
    return box;
}
function repositoryDirectory() {
    const box = sideCard("Repositories");
    for (const name of repos) {
        const total = snapshot.repo_sizes[name] || 0;
        const link = anchor(repositoryName(name),relativeRepo(name),"repo-link");
        link.append(element("small",total + " builds"),element("span","›"));
        box.append(link);
    }
    return box;
}
function renderDirectory(affected) {
    const host = $("table"), existing = new Map([...host.querySelectorAll(".repo-overview")].map(row => [row.dataset.repo,row]));
    const releases = grouped(Object.entries(snapshot.release_sizes),([id]) => snapshot.packages[id.split("/")[0]]);
    const held = grouped(snapshot.items.filter(i => i.stage === "waiting" && i.blocker),i => snapshot.packages[i.blocker.split("/")[0]]);
    for (const name of repos) {
        if (!existing.has(name) || !affected || affected.has(name)) {
            const versions = (releases.get(name) || []).sort(([a],[b]) => sortName.compare(b.split("/")[1],a.split("/")[1]));
            const counts = {}, waits = new Set(), older = [];
            let total = 0, problem = false;
            versions.forEach(([id,size],index) => {
                const [pkg,v] = id.split("/"), items = releaseBuilds.get(JSON.stringify([name,pkg,v])) || [];
                const pending = items.filter(i => category(i) !== "published");
                problem ||= pending.some(needsAttention);
                if (!index || pending.some(i => category(i) !== "unsupported" && (category(i) !== "failed" || needsAttention(i)))) {
                    total += size;
                    counts.published = (counts.published || 0) + size - pending.length;
                    if (index) { older.push(v); }
                    for (const i of pending) {
                        const k = i.stage === "blocked" ? "blocked" : category(i);
                        counts[k] = (counts[k] || 0) + 1;
                        if (k === "waiting" && i.blocker) { waits.add(i.blocker.split("/").slice(0,2).join(" ")); }
                    }
                }
            });
            const version = versions[0]?.[0].split("/")[1], done = counts.published || 0;
            const row = element("article",undefined,"repo-overview"), identity = container("div",anchor(repositoryName(name),relativeRepo(name,version),"repo-primary"));
            identity.append(element("small",version ? "Current release · "+version : "No releases"));
            for (const v of older) { identity.append(anchor(v+" in progress",relativeRepo(name,v),"older-release")); }
            const bar = element("progress"); bar.max = total || 1; bar.value = done; bar.setAttribute("aria-label","Publication progress");
            const progress = container("div",element("strong",done+" / "+total+" Published"),bar);
            const states = element("div",undefined,"repo-states");
            for (const k of ["active","finishing","ready","waiting","built","published","failed","blocked","unsupported","other"]) {
                if (counts[k]) {
                    const caption = k === "failed" ? "Failed" : k === "blocked" ? "Blocked" : labels[k];
                    states.append(element("span", (markers[k] || "!")+" "+counts[k]+" "+caption,"summary-state "+k));
                }
            }
            const detail = container("div",states), impact = held.get(name)?.length || 0;
            if (waits.size) { detail.append(element("small","waiting on "+[...waits].sort(sortName.compare).join(", "))); }
            if (impact) { detail.append(element("small","holds up "+impact+(impact === 1 ? " build" : " builds"))); }
            row.append(identity,progress,detail);
            row.dataset.repo = name;
            row.dataset.problem = problem ? "1" : "0";
            row.dataset.progress = total ? done/total : 1;
            existing.get(name)?.replaceWith(row);
            existing.set(name,row);
        }
    }
    const ordered = [...existing.values()].sort((a,b) => b.dataset.problem-a.dataset.problem || a.dataset.progress-b.dataset.progress ||
        sortName.compare(a.dataset.repo,b.dataset.repo));
    ordered.forEach((row,i) => { if (host.children[i] !== row) { host.insertBefore(row,host.children[i] || null); } });
    $("list-title").textContent = "Release progress";
    $("list-note").textContent = "";
    $("foot").replaceChildren();
}
function releaseProgress() {
    const box = element("div",undefined,"release-progress"), done = count(rows,"published");
    const metric = container("div",element("strong",String(done)),element("small","/ " + rows.length + " Published"));
    metric.className = "capacity";
    const bar = element("div",undefined,"totalbar"), fill = element("i");
    fill.style.width = (rows.length ? 100*done/rows.length : 0) + "%";
    bar.append(fill); box.append(metric,bar);
    return box;
}
function selector(label, values, current, action, format) {
    const field = element("label",label,"selector"), select = element("select");
    for (const val of values) {
        const option = element("option",format ? format(val) : val);
        option.value = val; option.selected = val === current; select.append(option);
    }
    select.addEventListener("change",() => action(select.value));
    field.append(select);
    return field;
}
function attention() {
    const failures = rows.filter(needsAttention);
    const writers = onRepo ? [] : snapshot.publications.filter(p => p.status === "failed");
    const list = element("ul"), warning = element("section",undefined,"alert");
    const previous = new Map([...$("attention").querySelectorAll("details")].map(d => [d.dataset.group,d.open]));
    const groups = grouped(failures,i => {
        const target = catalog.get(i.target);
        return JSON.stringify([i.package,i.version,distributionLabels.get(target?.distribution) ?? target?.distribution ?? i.target,target?.release]);
    });
    for (const [key,items] of groups) {
        const group = details(JSON.parse(key).filter(Boolean).join(" · ")+" · "+items.length+(items.length === 1 ? " build" : " builds"));
        group.dataset.group = key;
        group.open = previous.get(key) ?? true;
        const members = element("ul");
        for (const i of items) {
            const row = container("li",targetLink(i,i.target));
            for (const control of failureActions(i)) { row.append(" ",control); }
            row.append(" — "+(i.reason || readable(i.stage)));
            const replacement = byId.get(i.replacement);
            if (replacement && !i.superseded_by) {
                row.dataset.replacement = replacement.id;
                row.append(" · Replacement ",targetLink(replacement,replacement.version+" · "+readable(replacement.stage)));
            }
            if (i.run) { row.append(" ",runLink(i.run)); }
            members.append(row);
        }
        group.append(members);
        list.append(container("li",group));
    }
    for (const p of writers) {
        list.append(container("li","Publication " + p.id + " · " + (p.reason || "Failed") + " ",retry(p,"publication")));
    }
    if (failures.length || writers.length) { warning.append(element("h2","Needs attention"),list); }
    else { warning.className = "all-clear"; warning.textContent = "Nothing needs attention"; }
    $("attention").replaceChildren(...(onRepo && !failures.length ? [] : [warning]));
}
function render(opened = new Set()) {
    document.body.classList.toggle("wide-view",directoryPage || onRepo || choice !== "jobs");
    if (directoryPage) {
        renderDirectory();
    } else {
        renderMetrics();
        if (!onRepo && choice === "jobs") { renderJobs(); }
        else if (!onRepo && choice === "waiting") { waitingGroups(opened); }
        else if (!onRepo && choice === "published") { publishedDirectory(); }
        else { buildView(); }
        if (!onRepo) {
            $("list-control").replaceChildren(...(choice !== "jobs" ? [button("Back to active jobs",() => choose("jobs"),"tool")] : []));
        }
    }
}
function itemLink(item, rev = item.revision, number, historical, label = item.id) {
    const [pkg, version, target] = (item.id || "").split("/");
    const params = new URLSearchParams({
        repository: item.repository || item.repo || snapshot.packages[pkg], package: item.package || pkg, version: item.version || version,
        revision: rev ?? 0, target: item.target?.id || item.target || target
    });
    if (historical) {
        params.set("ci_commit", item.ci_commit || "");
        params.set("identity", item.identity || "");
    }
    return anchor(label, "/?" + params + (number ? "#attempt-" + number : ""),"entity");
}

const github = (repo, path) => "https://github.com/" + repo.split("/").map(encodeURIComponent).join("/") + "/" + path;
const stamp = value => new Date(value * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
const title = stage => stage.replaceAll("_", " ").replace(":", " · ").replace("github", "GitHub");
const list = (rows, empty, tag = "ul") => rows.length ? container(tag, ...rows.map(row => container("li", ...row))) : container("p", empty);
const details = (label, ...contents) => container("details", container("summary", label), ...contents);
const panel = (label, ...contents) => container("section", container("h2", label), ...contents);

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

function retry(value, key = "item") {
    return button("Retry", () => action("retry", {[key]: value.id}));
}

function commit(repo, hash, label, prefix = "commit/") {
    const safe = /^[0-9a-f]{40,64}$/.test(hash || "");
    return safe ? anchor(label + " " + hash.slice(0, 12),github(repo, prefix + hash)) : container("span", label + " unavailable");
}

function attemptCard(id, entry) {
    const timing = Object.entries(entry.timings).map(([key, value]) => title(key) + " " + (key.endsWith("_at") ? stamp(value) : value + "s"));
    const card = details("Revision " + entry.revision + " · attempt " + entry.attempt + " · " + (entry.outcome || entry.run_state) + (entry.acknowledged ? " · Acknowledged" : ""),
        container("p", entry.reason), container("p", timing.join(" · ")), container("h4", "Built with"),
        list(entry.bindings.map(binding => [itemLink(binding, binding.revision, null, true,
            binding.package + " " + binding.version + "-" + binding.revision)]), "No bound outputs."));
    if (entry.run) {
        card.append(runLink(entry.run));
    }
    card.id = id + "/" + entry.revision + "#attempt-" + entry.attempt;
    card.open = !["completed", "superseded"].includes(entry.run_state);
    return card;
}

async function loadHistory(id, host, filterRevision = 0) {
    const url = new URL(location.href);
    let focused;
    try {
        const response = await fetch("/api/v1/items/" + encodeURIComponent(id));
        if (!response.ok && response.status !== 404) {
            throw new Error("History unavailable");
        }
        const data = response.ok ? await response.json() : {attempts: [], entries: []};
        const cards = data.attempts.filter(entry => !filterRevision || entry.revision === filterRevision)
            .sort((a, b) => b.revision - a.revision || b.attempt - a.attempt).map(entry => attemptCard(id, entry));
        host.replaceChildren(...cards);
        if (filterRevision) {
            const query = url.searchParams;
            const repo = query.get("repo") || query.get("repository");
            const attempt = Number(url.hash.match(/^#attempt-(\d+)$/)?.[1]);
            focused = attempt ? cards.find(card => card.id.endsWith("#attempt-" + attempt)) : cards[0];
            if (focused) {
                focused.open = true;
            } else {
                const entry = data.entries.find(entry => entry.revision === filterRevision);
                focused = panel(entry ? "Published output" : "Historical output, no longer retained",
                    container("p", id + " · " + query.get("version") + "-" + filterRevision),
                    container("p", "Identity · " + (entry?.identity || query.get("identity") || "unavailable")),
                    container("p", commit(repo, entry?.ci_commit || query.get("ci_commit"), "CI commit")));
                host.append(focused);
            }
        } else if (!cards.length) {
            host.append(container("p", "No attempts recorded."));
        }
        if (focused?.isConnected) {
            focused.scrollIntoView();
        }
    } catch {
        host.replaceChildren(container("p", "Attempt history unavailable. Reopen to retry."));
    }
}


let events, sequence, receivedAt, generation = 0;
const pages = new Map(), versions = new Map();
const currentTime = () => snapshot.generated_at + Math.floor((performance.now() - receivedAt) / 1000);
const totalBuilds = () => Object.values(snapshot.repo_sizes).reduce((sum,n) => sum+n,0);

function jobDuration(since) {
    const field = element("time",undefined,"elapsed");
    field.dataset.since = since;
    field.title = stamp(since);
    updateDuration(field);
    return field;
}
function updateDuration(field) {
    const seconds = currentTime()-Number(field.dataset.since);
    field.textContent = Math.max(0,Math.floor(seconds/60)) + "m " + Math.max(0,seconds%60) + "s";
}
function tick() {
    if (snapshot) {
        const s = Math.max(0,currentTime()-snapshot.daemon_started_at);
        $("uptime").textContent = [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n => String(n).padStart(2,"0")).join(":");
        document.querySelectorAll("time[data-since]").forEach(updateDuration);
    }
}
function selectedRevision(item) {
    return params.get("package") === item.package && params.get("target") === item.target && params.get("version") === item.version
        ? Number(params.get("revision")) : 0;
}
function storeRow(data,version) {
    if ((versions.get(data.id) || 0) <= version) {
        const [pkg,v,target] = data.id.split("/");
        const processing = ["queued_on_github","build_running","report_received_awaiting_completion","completed_awaiting_report"].includes(data.stage);
        const row = {...data, package:pkg, version:v, target, repo:snapshot.packages[pkg], state:data.state || (processing ? "processing" : data.stage)};
        versions.set(row.id,version);
        const current = byId.get(row.id);
        if (current) { Object.assign(current,row,{blocker:data.blocker,reason:data.reason,retryable:data.retryable,acknowledged:data.acknowledged,superseded_by:data.superseded_by,replacement:data.replacement}); }
        else {
            byId.set(row.id,row);
            snapshot.items.push(row);
            const key = byRelease(row);
            if (!releaseBuilds.has(key)) { releaseBuilds.set(key,[]); }
            releaseBuilds.get(key).push(row);
        }
    }
}
async function repository(name) {
    if (!pages.has(name)) {
        const epoch = generation;
        const request = fetch("/api/dashboard/repository/" + encodeURIComponent(name)).then(async response => {
            if (!response.ok) { throw new Error("Repository details unavailable"); }
            const result = await response.json();
            if (epoch === generation) {
                pages.set(name,true);
                for (const row of result.items) { storeRow(row,result.version); }
                rows = onRepo ? repoRows() : snapshot.items;
            }
            return epoch === generation;
        }).catch(error => {
            if (epoch === generation) {
                pages.delete(name);
                $("notice").textContent = error.message + ". Select the repository again to retry.";
            }
            return false;
        });
        pages.set(name,request);
    }
    return pages.get(name);
}
function publishedDirectory() {
    const box = element("div",undefined,"families");
    for (const name of repos) {
        const total = (snapshot.repo_sizes[name] || 0) - rows.filter(i => i.repo === name && category(i) !== "published").length;
        if (total) {
            box.append(anchor(repositoryName(name) + " · " + total + " Published",relativeRepo(name)+"&view=published","repo-link"));
        }
    }
    $("list-title").textContent = "Published";
    $("list-note").textContent = "";
    $("table").replaceChildren(box.children.length ? box : element("p","No published builds.","empty"));
    $("foot").replaceChildren();
}
function updateHeader() {
    $("page-title").textContent = directoryPage ? "Repositories" : onRepo ? repositoryName(repo) : "Build overview";
    document.title = $("page-title").textContent + " · core-ci";
    $("subtitle").textContent = onRepo ? repo + " · " + rows.length + " builds in this release" : totalBuilds() + " builds across " + repos.length + " repositories";
    $("progress").replaceChildren(...(onRepo ? [releaseProgress()] : []));
    $("dispatch").replaceChildren(...(onRepo ? [] : [element("span",snapshot.paused ? "Dispatch paused" : "Dispatch enabled",snapshot.paused ? "gate paused" : "gate")]));
    $("repo-nav").href = "/repository.html";
    $("repo-nav").toggleAttribute("aria-current",onRepo || directoryPage);
    document.querySelector('nav a:first-child').toggleAttribute("aria-current",!onRepo && !directoryPage);
}
function selectors() {
    $("tools").replaceChildren(...(onRepo ? [selector("Repository",repos,repo,r => navigateTo(relativeRepo(r)),repositoryName),
        selector("Release",repoVersions(),release,v => navigateTo(relativeRepo(repo,v)))] : []));
}
async function navigate() {
    const here = location.href, epoch = generation;
    $("table").replaceChildren();
    params = new URLSearchParams(location.search);
    repo = params.get("repo") || params.get("repository");
    directoryPage = !repo && location.pathname === "/repository.html";
    onRepo = Boolean(repo);
    document.body.dataset.page = directoryPage ? "directory" : onRepo ? "repository" : "index";
    $("build-detail").close();
    search = "";
    pageSize = onRepo ? 50 : 8;
    limit = pageSize;
    choice = onRepo ? (params.get("view")==="published" ? "published" : "all") : params.get("view")==="waiting" ? "waiting" : "jobs";
    $("list-control").replaceChildren();
    $("crumb").replaceChildren(...(onRepo ? [anchor("Overview","/")," / Repository"] : []));
    const available = !onRepo || await repository(repo);
    if (!available && here === location.href && epoch === generation) { $("table").replaceChildren(element("p","Repository unavailable.")); }
    else if (available && here === location.href && epoch === generation && snapshot) {
        const choices = repoVersions();
        release = choices.includes(params.get("version")) ? params.get("version") : choices[0];
        rows = onRepo ? repoRows() : snapshot.items;
        if (onRepo) {
            const field = element("input"); field.type = "search"; field.placeholder = "Find a target…"; field.setAttribute("aria-label","Find a target");
            field.addEventListener("input",() => { search=field.value; render(); });
            $("list-control").append(field);
        }
        updateHeader();
        selectors();
        $("side").replaceChildren(...(onRepo ? [] : [capacityCard(),repositoryDirectory()]));
        attention();
        render();
        document.querySelector(".activity").scrollTop = 0;
        const selected = rows.find(i => i.target === params.get("target") && i.package === params.get("package"));
        if (selected) { showDetail(selected); }
        else if (onRepo && Number(params.get("revision")) && params.get("package") && params.get("target")) {
            const [pkg,v,target] = ["package","version","target"].map(k => params.get(k));
            showDetail({id:[pkg,v,target].join("/"),package:pkg,version:v,target,repo,stage:"Historical output"});
        }
    }
}
function navigateTo(url) {
    window.history.pushState(null,"",url);
    navigate();
}
function operations(delta) {
    if ("paused" in delta) { $("pause").textContent = snapshot.paused ? "Resume" : "Pause"; }
    if (delta.rollback_points) {
        const point = $("point"), selected = point.value;
        point.replaceChildren(...delta.rollback_points.map(id => new Option(id,id)));
        if (delta.rollback_points.includes(selected)) { point.value = selected; }
        $("restore").disabled = !point.value;
    }
    if (delta.restores) {
        $("restores").replaceChildren(...Object.values(snapshot.restores).map(r => element("p","Restore to " + r.target + " · " + r.status + (r.reason ? " · " + r.reason : ""))));
    }
}
function refreshList() {
    const host = $("table"), focused = document.activeElement?.dataset.item;
    const key = d => d.dataset.dependency ?? d.dataset.consumer ?? JSON.stringify([d.closest("[data-dependency]")?.dataset.dependency,
        d.closest("[data-consumer]")?.dataset.consumer,d.closest("[data-family]")?.dataset.family,d.dataset.release]);
    const opened = new Set([...host.querySelectorAll("details[open]")].map(key));
    const offset = document.querySelector(".activity").scrollTop;
    render(opened);
    for (const d of host.querySelectorAll(".platform-release")) { d.open = opened.has(key(d)); }
    if (focused) { host.querySelector('[data-item="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true}); }
    document.querySelector(".activity").scrollTop = offset;
}
function receive(event) {
    const initial = event.type === "snapshot", delta = JSON.parse(event.data), next = Number(event.lastEventId);
    if (!initial && (!snapshot || next !== sequence+1)) {
        connect();
    } else {
        sequence = next;
        receivedAt = performance.now();
        if (initial) {
            ++generation;
            pages.clear(); versions.clear();
            byId = new Map();
            releaseBuilds = new Map();
            snapshot = {items:[],packages:{},release_sizes:{},repo_sizes:{},attempts:{},restores:{},publications:[],platforms:{}};
            $("notice").textContent = "";
        }
        const previous = new Map();
        const sizesChanged = Object.entries(delta.repo_sizes || {}).some(([name,total]) => snapshot.repo_sizes[name] !== total);
        const slotsBefore = snapshot.slots?.length;
        for (const [field,value] of Object.entries(delta)) {
            if (["packages","release_sizes","repo_sizes","attempts","restores","platforms"].includes(field)) {
                for (const [key,row] of Object.entries(value)) {
                    if (row === null) { delete snapshot[field][key]; } else { snapshot[field][key] = row; }
                }
            } else if (field === "publications") {
                for (const [key,row] of Object.entries(value)) {
                    snapshot.publications = snapshot.publications.filter(p => p.serial !== key);
                    if (row) { snapshot.publications.push({...row,serial:key}); }
                }
            } else if (field !== "items") { snapshot[field] = value; }
        }
        if (initial || delta.platforms) {
            catalog = new Map(Object.entries(snapshot.platforms).map(([id,t]) => [id,{id,...t}]));
            distributionLabels = new Map([...catalog.values()].map(t => [t.distribution,t.distribution_label]));
            catalogOrder = new Map([...new Set([...catalog.values()].map(t => t.distribution))].map((f,i) => [f,i]));
        }
        for (const row of Object.values(delta.items || {})) {
            const old = byId.get(row.id);
            previous.set(row.id,old && {...old});
            storeRow(row,delta.version);
        }
        if (initial || delta.attempts) {
            const open = Object.values(snapshot.attempts);
            snapshot.slots = open.filter(a => a.stage !== "awaiting_report");
            snapshot.publication_awaiting_report = open.find(a => a.kind === "publication" && a.stage === "awaiting_report");
            slotsByItem = new Map(snapshot.slots.map(a => [a.item,a]));
        }
        if (initial || delta.packages) { repos = [...new Set(Object.values(snapshot.packages))].sort(sortName.compare); }
        if (initial || onRepo && [...previous.values()].includes(undefined)) {
            if (onRepo && !release) { release = repoVersions()[0]; }
            rows = onRepo ? repoRows() : snapshot.items;
        }
        $("stamp").textContent = clock(delta.generated_at);
        $("stamp").dateTime = new Date(delta.generated_at*1000).toISOString();
        setConnection(snapshot.load_error ? "Error" : snapshot.discovery_ready ? "Live" : "Recovering state", snapshot.load_error);
        operations(delta);
        if (initial) {
            $("daemon-version").textContent = snapshot.daemon_version;
            $("online").textContent = stamp(snapshot.daemon_started_at);
            $("session").textContent = snapshot.email;
            $("pause").disabled = $("reconcile").disabled = false;
            navigate();
        } else {
            const touched = [...previous.keys()].map(id => byId.get(id));
            const local = onRepo ? touched.filter(i => i.repo === repo && i.version === release) : touched;
            if (sizesChanged || delta.paused !== undefined || onRepo && local.length) { updateHeader(); }
            if (delta.packages || onRepo && touched.some(i => !previous.get(i.id) && i.repo === repo)) { selectors(); }
            const finishingChanged = local.some(i => (i.stage === "report_received_awaiting_completion") !== (previous.get(i.id)?.stage === "report_received_awaiting_completion"));
            if (!onRepo && (delta.attempts || finishingChanged)) { $("side").firstChild?.replaceWith(capacityCard()); }
            if (!onRepo && (delta.packages || sizesChanged)) { $("side").lastChild?.replaceWith(repositoryDirectory()); }
            const changedFailure = local.some(i => category(i) === "failed" || category(previous.get(i.id) || {}) === "failed");
            if (delta.publications || changedFailure || touched.some(i => $("attention").querySelector('[data-replacement="'+CSS.escape(i.id)+'"]'))) {
                attention();
            }
            const matrix = onRepo && choice === "all" && !phone.matches && !search && !delta.platforms;
            if (directoryPage) {
                const dirty = new Set(touched.map(i => i.repo));
                for (const i of [...touched,...previous.values()]) {
                    if (i?.blocker) { dirty.add(snapshot.packages[i.blocker.split("/")[0]]); }
                }
                Object.keys(delta.release_sizes || {}).forEach(id => dirty.add(snapshot.packages[id.split("/")[0]]));
                if (dirty.size || delta.packages) { renderDirectory(dirty); }
            } else if (matrix && local.length && local.every(i => previous.get(i.id))) {
                for (const i of local) {
                    const cell = $("table").querySelector('[data-item="'+CSS.escape(i.id)+'"]');
                    if (cell) { cell.replaceWith(stateCell(i)); }
                }
                const families = $("table").querySelector(".families");
                if (families && local.some(i => category(i)==="failed" || category(previous.get(i.id))==="failed")) {
                    const ordered = [...families.children].sort((a,b) => Number(Boolean(b.querySelector(".failed"))) - Number(Boolean(a.querySelector(".failed"))) ||
                        catalogOrder.get(a.dataset.family)-catalogOrder.get(b.dataset.family));
                    ordered.forEach((family,i) => { if (family !== families.children[i]) { families.insertBefore(family,families.children[i]); } });
                }
                renderMetrics();
            } else {
                const affectsFilter = local.some(i => choice === "all" || choice === "waiting" || choice === category(i) || choice === category(previous.get(i.id) || {}));
                const jobsChanged = choice === "jobs" && (delta.attempts || local.some(i => slotsByItem.has(i.id) || i.state==="built" || previous.get(i.id)?.state==="built"));
                if (jobsChanged || affectsFilter || delta.platforms ||
                    choice==="ready" && (delta.paused !== undefined || slotsBefore !== snapshot.slots.length)) {
                    refreshList();
                } else if (local.length || delta.attempts) { renderMetrics(); }
            }
            const dialog = $("build-detail"), selected = byId.get(dialog.dataset.item);
            if (dialog.open && selected && touched.some(i => i.id === selected.id || i.id === selected.blocker)) {
                if (touched.some(i => i.id === selected.id)) { showDetail(selected); }
                else { dialog.querySelector(".detail-reason").textContent = explain(selected); }
            }
        }
        tick();
    }
}
function setConnection(label, reason = "") {
    const status = $("connection");
    if (status.textContent !== label) { status.textContent = label; }
    status.className = label === "Live" ? "live" : ["Reconnecting","Error"].includes(label) ? "offline" : "";
    status.title = reason || label;
}
function connect() {
    setConnection(events ? "Reconnecting" : "Connecting");
    events?.close();
    sequence = 0;
    events = new EventSource("/events");
    events.addEventListener("snapshot",receive);
    events.addEventListener("patch",receive);
    events.onerror = () => setConnection("Reconnecting");
}
document.addEventListener("click",event => {
    const a = event.target.closest("a");
    if (a && a.origin === location.origin && ["/","/repository.html"].includes(a.pathname) && !event.defaultPrevented && event.button === 0 &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && snapshot) {
        event.preventDefault();
        if (a.href !== location.href) { navigateTo(a.href); }
    }
});
window.addEventListener("popstate",() => { if (snapshot) { navigate(); } });
phone.addEventListener("change",() => { if (snapshot) { refreshList(); } });
$("pause").onclick = () => action("dispatch-paused",{paused:!snapshot.paused});
$("restore").onclick = () => action("restore",{target:$("point").value});
$("reconcile").onclick = () => action("reconcile",{});
$("admit").onsubmit = event => {
    event.preventDefault();
    action("admit-tag",Object.fromEntries(new FormData(event.currentTarget)));
};
setInterval(tick,1000);
connect();
