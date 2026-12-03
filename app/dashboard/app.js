const byId = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
const repo = query.get("repository");
const requested = ["package", "version", "target"].map(key => query.get(key)).join("/");
const revision = Number(query.get("revision"));
const attempt = Number(location.hash.match(/^#attempt-(\d+)$/)?.[1]);
const work = byId("work");
let state, items, jump = true;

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

function itemLink(item, rev = item.revision, number, snapshot, label = item.id) {
    const params = new URLSearchParams({
        repository: item.repository || item.repo, package: item.package, version: item.version, revision: rev, target: item.target
    });
    if (snapshot) {
        params.set("feed_commit", snapshot);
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

function retry(item) {
    const button = node("button", "Retry");
    button.onclick = () => action("retry", {item: item.id});
    return button;
}

function overview() {
    const running = state.slots.map(slot => {
        const item = items.get(slot.item);
        const label = item ? itemLink(item, slot.revision, slot.attempt) : slot.item;
        return [label, " · " + title(slot.stage) + " · " + stamp(slot.since),
            ...(slot.run ? [" · ", link(github(state.workflow_repository, "actions/runs/" + slot.run), "Run " + slot.run)] : [])];
    });
    const ready = state.ready.slice(0, 6).map(id => [itemLink(items.get(id))]);
    const unsupported = id => Number(items.get(id)?.condition === "unsupported");
    const blockers = Object.entries(state.blockers).sort((a, b) => b[1] - a[1] || unsupported(a[0]) - unsupported(b[0])).slice(0, 6).map(([id, count]) =>
        [items.has(id) ? itemLink(items.get(id)) : id, " · " + count + (count === 1 ? " target" : " targets")]);
    const failures = state.items.filter(item => item.stage === "failed").sort((a, b) => b.finished_at - a.finished_at)
        .slice(0, 6).map(item => [itemLink(item), " · " + item.reason, ...(item.retryable ? [" ", retry(item)] : [])]);
    work.replaceChildren(
        panel("Running", node("p", state.slots.length + " of " + state.reservations.slots + " slots reserved"), list(running, "No reserved attempts.")),
        panel("Next", node("p", "Dispatch gate · " + title(state.dispatch_gate)),
            node("p", state.publication_next ? "Unreserved publication work" : "No unreserved publication work"),
            node("h3", "Ready now, as of " + stamp(state.generated_at) + ", pass " + state.pass), list(ready, "No ready targets.", "ol")),
        panel("Blocking", list(blockers, "No blockers."), node("h3", "Recent failures"), list(failures, "No recent failures."))
    );
}

function commit(repo, hash, label, prefix = "commit/") {
    const safe = /^[0-9a-f]{40,64}$/.test(hash || "");
    return safe ? link(github(repo, prefix + hash), label + " " + hash.slice(0, 12)) : node("span", label + " unavailable");
}

function attemptCard(id, entry) {
    const timing = Object.entries(entry.timings).map(([key, value]) => title(key) + " " + (key.endsWith("_at") ? stamp(value) : value + "s"));
    const card = details("Revision " + entry.revision + " · attempt " + entry.attempt + " · " + (entry.outcome || entry.run_state),
        node("p", entry.reason), node("p", timing.join(" · ")),
        list(entry.bindings.map(binding => [itemLink(binding, binding.revision, null, entry.feed_commit,
            binding.package + " " + binding.version + "-" + binding.revision)]), "No bound outputs."));
    if (entry.run) {
        card.append(link(github(state.workflow_repository, "actions/runs/" + entry.run), "GitHub run " + entry.run));
    }
    card.id = id + "/" + entry.revision + "#attempt-" + entry.attempt;
    card.open = !["completed", "superseded"].includes(entry.run_state);
    return card;
}

async function history(id, host, filterRevision = 0) {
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
            focused = attempt ? cards.find(card => card.id.endsWith("#attempt-" + attempt)) : cards[0];
            if (focused) {
                focused.open = true;
            } else {
                const entry = data.entries.find(entry => entry.revision === filterRevision);
                focused = panel(entry ? "Retained ledger output" : "Historical output, no longer retained",
                    node("p", id + " · " + query.get("version") + "-" + filterRevision),
                    node("p", "Identity · " + (entry?.identity || query.get("identity") || "unavailable")),
                    node("p", commit(repo, entry?.ci_commit || query.get("ci_commit"), "CI commit"), " · ",
                        commit(state.workflow_repository, query.get("feed_commit"), "Consumer snapshot", "tree/")));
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

function repository() {
    const open = new Set([...work.querySelectorAll("details[open]")].map(element => element.id));
    const groups = Object.groupBy(state.items.filter(item => item.repo === repo), item => item.version);
    const releases = Object.keys(groups).sort((a, b) => b.localeCompare(a, undefined, {numeric: true}));
    const target = items.get(requested);
    const current = target?.repo === repo && target.revision === revision && !attempt;
    const ready = new Set(state.ready);
    work.replaceChildren();
    for (const [index, version] of releases.entries()) {
        const stages = Object.groupBy(groups[version], item => item.stage || item.condition || (ready.has(item.id) ? "ready" : "enrolled"));
        const sections = Object.entries(stages).map(([stage, rows]) => panel(title(stage[0].toUpperCase() + stage.slice(1)) + " · " + rows.length, ...rows.map(item => {
            const row = node("article", node("h3", itemLink(item, item.revision, null, null, item.target)),
                node("p", item.package + " " + item.version + (item.revision ? "-" + item.revision : "")));
            row.id = item.id;
            if (item.reason || item.blocker) {
                const cause = items.get(item.blocker);
                row.append(node("p", item.reason, ...(item.blocker && item.blocker !== item.id
                    ? [" · ", cause ? itemLink(cause) : item.blocker] : [])));
            }
            if (item.retryable) {
                row.append(retry(item));
            }
            const body = node("div");
            const disclosure = details("Attempt history", body);
            disclosure.id = item.id + "/history";
            disclosure.open = open.has(disclosure.id);
            disclosure.ontoggle = () => { if (disclosure.open) { history(item.id, body); } };
            row.append(disclosure);
            return row;
        })));
        const release = details(version + " · " + groups[version].length + " targets", ...sections);
        release.id = "release-" + version;
        release.open = open.has(release.id) || (!open.size && index === 0) || (current && target.version === version);
        work.append(release);
    }
    if (current && jump) {
        byId(requested)?.scrollIntoView();
        jump = false;
    } else if (revision && !current) {
        const destination = node("div");
        work.prepend(destination);
        history(requested, destination, revision);
    }
}

function update(event) {
    state = JSON.parse(event.data);
    items = new Map(state.items.map(item => [item.id, item]));
    byId("connection").textContent = state.load_error || (state.discovery_ready ? "Live" : "Recovering state");
    byId("session").textContent = state.email || "";
    byId("pause").disabled = byId("reconcile").disabled = false;
    byId("pause").textContent = state.paused ? "Resume" : "Pause";
    byId("title").textContent = repo || "Overview";
    byId("context").textContent = repo ? state.items.filter(item => item.repo === repo).length + " release targets" : "";
    const repositories = [...new Set(state.items.map(item => item.repo))].sort();
    byId("repositories").replaceChildren(link("/", "Overview"),
        ...repositories.map(name => link("/?" + new URLSearchParams({repository: name}), name.split("/").at(-1))));
    work.className = repo ? "repository" : "overview";
    if (repo) {
        repository();
    } else {
        overview();
    }
}

const events = new EventSource("/events");
events.addEventListener("snapshot", update);
events.addEventListener("update", update);
events.onerror = () => { byId("connection").textContent = "Reconnecting"; };
byId("pause").onclick = () => action("dispatch-paused", {paused: !state.paused});
byId("reconcile").onclick = () => action("reconcile", {});
byId("admit").onsubmit = event => {
    event.preventDefault();
    action("admit-tag", Object.fromEntries(new FormData(event.currentTarget)));
};
