const byId = id => document.getElementById(id);
const work = byId("work");
let state, events, sequence, receivedAt, page, jump = true;
const items = new Map(), ready = new Set(), failed = new Set(), built = new Set(), blocked = new Map();
const query = () => new URLSearchParams(location.search);
const group = (map, key) => map.get(key) || map.set(key, new Set()).get(key);

function node(tag, ...children) {
    const element = document.createElement(tag);
    element.append(...children);
    return element;
}

function link(url, label) {
    const element = node("a", label);
    element.href = url;
    return element;
}

function itemLink(item, rev = item.revision, number, historical, label = item.id) {
    const [pkg, version, target] = (item.id || "").split("/");
    const params = new URLSearchParams({
        repository: item.repository || item.repo || state.packages[pkg], package: item.package || pkg, version: item.version || version,
        revision: rev ?? 0, target: item.target?.id || item.target || target
    });
    if (historical) {
        params.set("ci_commit", item.ci_commit || "");
        params.set("identity", item.identity || "");
    }
    return link("/?" + params + (number ? "#attempt-" + number : ""), label);
}

const github = (repo, path) => "https://github.com/" + repo.split("/").map(encodeURIComponent).join("/") + "/" + path;
const stamp = value => new Date(value * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
const title = stage => stage.replaceAll("_", " ").replace(":", " · ").replace("github", "GitHub");
const list = (rows, empty, tag = "ul") => rows.length ? node(tag, ...rows.map(row => node("li", ...row))) : node("p", empty);
const details = (label, ...contents) => node("details", node("summary", label), ...contents);
const panel = (label, ...contents) => node("section", node("h2", label), ...contents);

async function action(name, body) {
    try {
        const response = await fetch("/api/" + name, {
            method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
        });
        byId("connection").textContent = (await response.json()).message;
    } catch {
        byId("connection").textContent = "Connection lost while submitting the action";
    }
}

function retry(value, key = "item") {
    const button = node("button", "Retry");
    button.onclick = () => action("retry", {[key]: value.id});
    return button;
}

function elapsed(since) {
    const seconds = Math.max(0, state.generated_at - since + Math.floor((performance.now() - receivedAt) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return (hours ? hours + "h " : "") + (minutes || hours ? minutes + "m " : "") + seconds % 60 + "s";
}

function slotRow(slot) {
    const item = items.get(slot.item);
    const run = slot.run && github(state.workflow_repository, "actions/runs/" + slot.run);
    const duration = node("time", elapsed(slot.since));
    duration.dataset.since = slot.since;
    duration.title = stamp(slot.since);
    let label = item ? itemLink(item, slot.revision, slot.attempt) : slot.item;
    let detail = "";
    if (slot.kind === "publication") {
        const name = "Publication " + slot.item;
        label = run ? link(run, name) : name;
        if (slot.item_count !== undefined) {
            detail = " · " + slot.item_count + (slot.item_count === 1 ? " item" : " items");
        }
    }
    return [label, " · " + title(slot.stage) + detail + " · ", duration,
        ...(slot.kind === "build" && run ? [" · ", link(run, "Run " + slot.run)] : [])];
}

function runningPanel() {
    const slots = Object.values(state.attempts);
    const reserved = slots.filter(slot => slot.stage !== "awaiting_report");
    const restores = Object.values(state.restores).map(r => ["Restore to " + r.target + " · " + r.status + (r.reason ? " · " + r.reason : "")]);
    return panel("Running", node("p", reserved.length + " of " + state.capacity + " slots reserved"), list(reserved.map(slotRow), "No reserved attempts."),
        ...slots.filter(slot => slot.stage === "awaiting_report").map(slot => node("p", ...slotRow(slot))), ...(restores.length ? [list(restores, "")] : []));
}

function nextPanel() {
    const next = Array.from(ready).sort((a, b) => items.get(a).serial - items.get(b).serial).slice(0, 6).map(id => [itemLink(items.get(id))]);
    return panel("Next", node("p", "Dispatch gate · " + (state.paused ? "paused" : "open")),
        node("p", built.size && !state.writer ? "Unreserved publication work" : "No publication waiting"),
        node("h3", "Ready now, as of " + stamp(state.generated_at) + ", pass " + state.pass), list(next, "No ready targets.", "ol"));
}

function blockingPanel() {
    const groups = [...blocked].sort((a, b) => b[1].size - a[1].size);
    const blockers = groups.slice(0, 10).map(([id, held]) => {
        const cause = items.get(id);
        const links = [...held].flatMap((key, index) => [...(index ? [", "] : []), itemLink(items.get(key))]);
        return [itemLink(cause || {id}), " · " + (cause ? title(cause.stage) : "stage unavailable") + " → ", ...links];
    });
    if (groups.length > blockers.length) {
        blockers.push([(groups.length - blockers.length) + " more"]);
    }
    const failures = [...failed].map(id => items.get(id)).sort((a,b) => b.finished_at - a.finished_at).slice(0, 6)
        .map(item => [itemLink(item), " · " + item.reason, ...(item.retryable ? [" ", retry(item)] : [])]);
    for (const pub of Object.values(state.publications)) {
        failures.push(["Publication " + pub.id + " · " + pub.reason, " ", retry(pub, "publication")]);
    }
    return panel("Blocking", list(blockers, "No blockers."), node("h3", "Recent failures"), list(failures, "No recent failures."));
}

function commit(repo, hash, label, prefix = "commit/") {
    const safe = /^[0-9a-f]{40,64}$/.test(hash || "");
    return safe ? link(github(repo, prefix + hash), label + " " + hash.slice(0, 12)) : node("span", label + " unavailable");
}

function attemptCard(id, entry) {
    const timing = Object.entries(entry.timings).map(([key, value]) => title(key) + " " + (key.endsWith("_at") ? stamp(value) : value + "s"));
    const card = details("Revision " + entry.revision + " · attempt " + entry.attempt + " · " + (entry.outcome || entry.run_state),
        node("p", entry.reason), node("p", timing.join(" · ")),
        list(entry.bindings.map(binding => [itemLink(binding, binding.revision, null, true,
            binding.package + " " + binding.version + "-" + binding.revision)]), "No bound outputs."));
    if (entry.run) {
        card.append(link(github(state.workflow_repository, "actions/runs/" + entry.run), "GitHub run " + entry.run));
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
            const repo = query.get("repository");
            const attempt = Number(url.hash.match(/^#attempt-(\d+)$/)?.[1]);
            focused = attempt ? cards.find(card => card.id.endsWith("#attempt-" + attempt)) : cards[0];
            if (focused) {
                focused.open = true;
            } else {
                const entry = data.entries.find(entry => entry.revision === filterRevision);
                focused = panel(entry ? "Published output" : "Historical output, no longer retained",
                    node("p", id + " · " + query.get("version") + "-" + filterRevision),
                    node("p", "Identity · " + (entry?.identity || query.get("identity") || "unavailable")),
                    node("p", commit(repo, entry?.ci_commit || query.get("ci_commit"), "CI commit")));
                host.append(focused);
            }
        } else if (!cards.length) {
            host.append(node("p", "No attempts recorded."));
        }
        if (focused?.isConnected && jump) {
            focused.scrollIntoView();
            jump = false;
        }
    } catch {
        host.replaceChildren(node("p", "Attempt history unavailable. Reopen to retry."));
    }
}

function repoRow(item) {
    const row = node("article", node("h3", itemLink(item, item.revision, null, null, item.target)),
        node("p", item.package + " " + item.version + (item.revision ? "-" + item.revision : "")));
    row.id = item.id;
    if (item.reason || item.blocker) {
        row.append(node("p", item.reason, ...(item.blocker && item.blocker !== item.id
            ? [" · ", itemLink(items.get(item.blocker) || {id: item.blocker})] : [])));
    }
    if (item.retryable) { row.append(retry(item)); }
    const body = node("div"), disclosure = details("Attempt history", body);
    disclosure.id = item.id + "/history";
    disclosure.open = Boolean(byId(disclosure.id)?.open);
    disclosure.ontoggle = () => { if (disclosure.open) { loadHistory(item.id, body); } };
    row.append(disclosure);
    return row;
}

function updateRepo(row) {
    const version = row.version;
    let release = byId("release-" + version);
    if (!release) {
        release = details(version);
        release.id = "release-" + version;
        const before = [...work.children].find(el => el.id.startsWith("release-") && version.localeCompare(el.id.slice(8), undefined, {numeric:true}) > 0);
        work.insertBefore(release, before || null);
    }
    let stage = [...release.children].find(el => el.dataset.stage === row.stage);
    const previous = byId(row.id), oldStage = previous?.parentElement;
    if (!stage) {
        stage = panel("");
        stage.dataset.stage = row.stage;
        release.append(stage);
    }
    const article = repoRow(row);
    if (stage === oldStage) { previous.replaceWith(article); }
    else { previous?.remove(); stage.append(article); }
    for (const section of new Set([oldStage, stage])) {
        if (section) {
            const count = section.childElementCount - 1, name = section.dataset.stage;
            if (count) { section.firstChild.textContent = title(name[0].toUpperCase() + name.slice(1)) + " · " + count; }
            else { section.remove(); }
        }
    }
    release.firstChild.textContent = version + " · " + release.querySelectorAll("article").length + " targets";
}

async function navigate() {
    const params = query(), repo = params.get("repository");
    jump = true;
    const current = page = {repo, pending: new Map()};
    work.replaceChildren();
    byId("context").textContent = "";
    byId("title").textContent = repo || "Overview";
    work.className = repo ? "repository" : "overview";
    if (!repo) { work.append(runningPanel(), nextPanel(), blockingPanel()); }
    else {
        try {
            const response = await fetch("/api/dashboard/repository/" + encodeURIComponent(repo));
            if (!response.ok) { throw new Error("Unavailable"); }
            const result = await response.json();
            if (page === current) {
                const rows = new Map(result.items.map(row => [row.id, row]));
                for (const [id, entry] of current.pending) {
                    if (entry.version > result.version) { rows.set(id, entry.row); }
                }
                current.pending = null;
                current.version = result.version;
                for (const row of rows.values()) { updateRepo(row); }
                byId("context").textContent = rows.size + " release targets";
                const requested = ["package", "version", "target"].map(k => params.get(k)).join("/");
                const revision = Number(params.get("revision")), target = rows.get(requested);
                const release = byId("release-" + target?.version) || work.firstChild;
                if (release) { release.open = true; }
                if (revision && (target?.revision !== revision || location.hash.startsWith("#attempt-"))) {
                    const destination = node("div");
                    work.prepend(destination);
                    loadHistory(requested, destination, revision);
                } else { byId(requested)?.scrollIntoView(); }
            }
        } catch { if (page === current) { byId("context").textContent = "Repository details unavailable."; } }
    }
}

function receive(event) {
    const snapshot = event.type === "snapshot", seq = Number(event.lastEventId);
    if (!snapshot && (!state || seq !== sequence + 1)) {
        connect();
    } else {
        const delta = JSON.parse(event.data), panels = new Set();
        if (snapshot) {
            state = {packages:{}, publications:{}, restores:{}, attempts:{}};
            for (const index of [items, ready, built, failed, blocked]) { index.clear(); }
        }
        sequence = seq;
        receivedAt = performance.now();
        for (const key of ["packages","attempts","publications","restores"]) {
            for (const [id, row] of Object.entries(delta[key] || {})) {
                if (row === null) { delete state[key][id]; } else { state[key][id] = row; }
            }
        }
        for (const key of ["paused","pass","writer","workflow_repository","capacity","generated_at","discovery_ready","load_error","email"]) {
            if (Object.hasOwn(delta, key)) {
                if (state[key] !== delta[key] && ["pass","paused","writer"].includes(key)) { panels.add(1); }
                state[key] = delta[key];
            }
        }
        for (const [serial, row] of Object.entries(delta.items || {})) {
            const id = row.id, old = items.get(id);
            row.serial = Number(serial);
            items.set(id,row);
            for (const [set, stage, index] of [[ready,"queued",1],[built,"built",1],[failed,"failed",2]]) {
                const matches = row.stage === stage || (stage === "built" && row.state === "built");
                if (set.has(id) !== matches || (matches && (old?.revision !== row.revision || old?.reason !== row.reason))) {
                    if (matches) { set.add(id); } else { set.delete(id); }
                    panels.add(index);
                }
            }
            if (old?.blocker !== row.blocker || blocked.has(id) && (old?.stage !== row.stage || old?.revision !== row.revision)) {
                if (old?.blocker) {
                    const held = blocked.get(old.blocker);
                    held.delete(id);
                    if (!held.size) { blocked.delete(old.blocker); }
                }
                if (row.blocker) { group(blocked,row.blocker).add(id); }
                panels.add(2);
            }
            if (!snapshot && page?.repo === row.repo) {
                if (page.pending) { page.pending.set(id, {version:delta.version,row}); }
                else if (delta.version > page.version) {
                    updateRepo(row);
                    byId("context").textContent = work.querySelectorAll("article").length + " release targets";
                }
            }
        }
        if (delta.attempts || delta.restores) { panels.add(0); }
        if (delta.publications) { panels.add(2); }
        byId("connection").textContent = state.load_error || (state.discovery_ready ? "Live" : "Recovering state");
        if (snapshot) {
            byId("session").textContent = state.email;
            byId("pause").disabled = byId("reconcile").disabled = false;
        }
        if (delta.rollback_points) {
            const points = byId("point"), previous = points.value;
            points.replaceChildren(...delta.rollback_points.map(id => new Option(id, id)));
            if (delta.rollback_points.includes(previous)) { points.value = previous; }
            byId("restore").disabled = !points.value;
        }
        byId("pause").textContent = state.paused ? "Resume" : "Pause";
        if (snapshot || delta.packages) {
            const names = [...new Set(Object.values(state.packages))].sort();
            byId("repositories").replaceChildren(link("/", "Overview"), ...names.map(name =>
                link("/?" + new URLSearchParams({repository:name}), name.split("/").at(-1))));
        }
        if (snapshot) { navigate(); }
        else if (!page.repo) {
            const render = [runningPanel, nextPanel, blockingPanel];
            for (const index of panels) { work.children[index].replaceWith(render[index]()); }
        }
    }
}

document.querySelector("header").addEventListener("click", event => {
    const link = event.target.closest("#repositories a, a.brand");
    if (link && state && event.button === 0 && !event.defaultPrevented &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        if (link.href !== location.href) {
            window.history.pushState(null, "", link.href);
            navigate();
            window.scrollTo(0, 0);
        }
    }
});
window.addEventListener("popstate", () => { if (state) { navigate(); } });

function connect() {
    events?.close();
    sequence = 0;
    state = null;
    events = new EventSource("/events");
    events.addEventListener("snapshot", receive);
    events.addEventListener("patch", receive);
    events.onerror = () => { byId("connection").textContent = "Reconnecting"; };
}
connect();
setInterval(() => {
    for (const duration of work.querySelectorAll("time[data-since]")) {
        duration.textContent = elapsed(Number(duration.dataset.since));
    }
}, 1000);
byId("pause").onclick = () => action("dispatch-paused", {paused: !state.paused});
byId("reconcile").onclick = () => action("reconcile", {});
byId("admit").onsubmit = event => {
    event.preventDefault();
    action("admit-tag", Object.fromEntries(new FormData(event.currentTarget)));
};

byId("restore").onclick = () => action("restore", {target: byId("point").value});
