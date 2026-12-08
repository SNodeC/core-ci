"use strict";

const Timeline = (() => {
    const colors = {
        Waiting: "#b3bec4",
        Queued: "#8996a0",
        Building: "#257de0",
        "To publish": "#e89a00",
        Published: "#2f8f5b",
        Failed: "#d9363e",
        Blocked: "#d9363e",
        Unsupported: "#8996a0",
        unavailable: "#c5c8cb",
    };
    const terminal = new Set(["published", "failed", "blocked", "unsupported", "publication failed"]);
    const stateNames = {
        processing: "Building",
        queued: "Queued",
        waiting: "Waiting",
        enrolled: "Waiting",
        built: "To publish",
        published: "Published",
        failed: "Failed",
        blocked: "Blocked",
        unsupported: "Unsupported",
        "publication failed": "Failed",
    };
    const cmp = (a, b) => sortName.compare(a, b);
    const el = (id) => document.getElementById(id);
    const seconds = (value) => Math.floor(new Date(value).valueOf() / 1000);
    function localDate(t) {
        const d = new Date(t * 1000);
        return new Date((t - d.getTimezoneOffset() * 60) * 1000).toISOString().slice(0, 19);
    }
    const when = (t) => (t == null ? "unavailable" : clock(t));
    const mapRows = (rows) => new Map(rows.map((row) => [row.id, row]));
    const parameter = (name) => new URL(location.href).searchParams.get(name);
    function save(params) {
        const address = new URL(location.href);
        for (const [k, v] of Object.entries(params)) {
            if (v == null || v === "") {
                address.searchParams.delete(k);
            } else {
                address.searchParams.set(k, v);
            }
        }
        history.replaceState(null, "", address);
    }
    function svg(tag, attributes = {}, text) {
        const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [k, v] of Object.entries(attributes)) {
            attribute(node,k, v);
        }
        if (text !== undefined) {
            node.textContent = text;
        }
        return node;
    }
    function availability(out, t) {
        const changes = out.changes;
        const observed = changes.findLast((e) => e.at <= t);
        let value = observed?.available;
        if (!observed && t >= out.published_at && (!changes.length || t < changes[0].at)) {
            if ((out.effective && !changes.length) || changes[0]?.available === false || t === out.published_at) {
                value = true;
            }
        }
        return value;
    }
    function stateAt(build, t) {
        const attempts = build.attempts;
        const start = Math.max(releaseRows.get(build.release)?.admitted_at ?? -Infinity, build.enrolled_at ?? -Infinity);
        const opened = Number.isFinite(start) ? start : attempts[0]?.dispatched_at;
        let status = "unavailable";
        if (opened != null && t >= opened) {
            status = "Waiting";
            const a = attempts.findLast((row) => row.dispatched_at <= t);
            if (a) {
                if (a.completed_at == null || t < a.completed_at) {
                    status = "Building";
                } else if (a.outcome !== "built") {
                    status = a.retry?.acted_at != null && t >= a.retry.acted_at ? "Queued" : "Failed";
                } else {
                    status = "To publish";
                    const out = build.outputs.find((o) => o.revision === a.revision);
                    const rejection = rejections.get(a.id)?.findLast((e) => e.at <= t);
                    if (out) {
                        const available = availability(out, t);
                        if (available) {
                            status = "Published";
                        } else if (available === undefined && !out.changes.length && t !== a.completed_at) {
                            status = "unavailable";
                        }
                    }
                    const published =
                        out?.changes.findLast((change) => change.available && change.at <= t)?.at ??
                        (out?.published_at <= t ? out.published_at : null);
                    const nextAttempt = attempts.find((next) => next.revision > a.revision && next.dispatched_at > t);
                    if (nextAttempt?.inputs_ready_at > a.completed_at && nextAttempt.inputs_ready_at <= t) {
                        status = "Queued";
                    }
                    if (rejection && (published == null || published < rejection.at)) {
                        status =
                            rejection.failure === "artifact-unavailable"
                                ? "To publish"
                                : ["artifact-expired", "served-digest-changed"].includes(rejection.failure)
                                  ? "Queued"
                                  : "Failed";
                    }
                }
            } else if (attempts.length && attempts[0].bound.length && attempts[0].inputs_ready_at == null) {
                status = "unavailable";
            } else if (attempts.length && t >= Math.max(opened, attempts[0].inputs_ready_at ?? opened)) {
                status = "Queued";
            } else if (
                !attempts.length &&
                build.state === "queued" &&
                build.pending.every((dep) => ready(buildRows.get(dep.producer), dep, t))
            ) {
                status = "Queued";
            }
        }
        if ((t >= asOf || (!active && t === upper)) && stateNames[build.state]) {
            const out = build.outputs.find((o) => o.revision === build.revision);
            status = build.state === "published" && out && !out.effective ? "unavailable" : stateNames[build.state];
        }
        return status;
    }
    let scope = "",
        windowValue = "",
        serial = 0,
        baseline = -1,
        recording = false,
        buffered = [],
        mounted = false;
    let buildRows = new Map(),
        releaseRows = new Map(),
        publications = new Map(),
        other = new Map(),
        outputs = new Map(),
        rejections = new Map();
    let rows = [],
        releases = [],
        targets = [],
        steps = [],
        bars = [],
        groups = [],
        edges = [],
        asOf = 0,
        cap = 0;
    let lower = 0,
        upper = 0,
        left = 0,
        right = 1,
        cursor = 0,
        live = false,
        playing = false,
        previous = 0;
    let graph = { k: 1, x: 0, y: 0 },
        collapsed = new Set(),
        selection = null,
        hover = null,
        dragging = false;
    let matrixCells = [],
        graphNodes = [],
        graphEdges = [],
        laneLabels = [],
        axisCursor,
        dirty = true,
        lastDraw = null;
    const windowed = () => scope === "overview" || scope.startsWith("repository/");
    function bounds() {
        const all = new Set(),
            add = (t) => {
                if (Number.isFinite(t)) {
                    all.add(t);
                }
            };
        for (const r of releases) {
            add(r.admitted_at);
        }
        for (const b of rows) {
            add(b.enrolled_at);
            for (const a of b.attempts) {
                for (const t of [
                    a.dispatched_at,
                    a.claimed_at,
                    a.completed_at,
                    a.retry?.acted_at,
                    a.acknowledge?.acted_at,
                    a.inputs_ready_at >= (b.enrolled_at ?? a.dispatched_at) ? a.inputs_ready_at : null,
                ]) {
                    add(t);
                }
            }
            for (const o of b.outputs) {
                add(o.published_at);
                for (const c of o.changes) {
                    add(c.at);
                }
            }
        }
        for (const p of publications.values()) {
            if (scope === "overview" || p.plan.some((item) => scopeIds.has(item.item))) {
                add(p.dispatched_at);
                add(p.claimed_at);
                add(p.completed_at);
                add(p.settled_at);
            }
        }
        steps = [...all].sort((a, b) => a - b);
        lower = steps[0] ?? asOf;
        upper = Math.max(lower, steps.at(-1) ?? asOf, active ? asOf : lower);
    }
    let active = false;
    let scopeIds = new Set(),
        scopeParents = new Map();
    function index() {
        outputs = new Map();
        rejections = new Map();
        const children = new Map(),
            latest = new Map(),
            rootReleases = new Set();
        for (const r of releaseRows.values()) {
            const old = latest.get(r.repository);
            if (!old || cmp(r.id, old) > 0) {
                latest.set(r.repository, r.id);
            }
        }

        for (const b of buildRows.values()) {
            for (const o of b.outputs) {
                outputs.set(o.id, o);
            }
            const p = scopeParents.get(b.id) || [];
            for (const id of p) {
                if (!children.has(id)) {
                    children.set(id, []);
                }
                children.get(id).push(b.id);
            }
        }
        for (const p of publications.values()) {
            for (const item of p.plan) {
                if (item.result === "rejected" && p.settled_at != null) {
                    if (!rejections.has(item.attempt)) {
                        rejections.set(item.attempt, []);
                    }
                    rejections.get(item.attempt).push({ at: p.settled_at, failure: item.failure });
                }
            }
        }
        if (windowed()) {
            const since = windowValue === "active" ? asOf - 7 * 86400 : Number(windowValue);
            for (const r of releaseRows.values()) {
                if (
                    (scope === "overview" || scope === "repository/" + r.repository) &&
                    (windowValue === "all" ||
                        (windowValue === "active"
                            ? latest.get(r.repository) === r.id
                            : r.admitted_at != null && r.admitted_at >= since))
                ) {
                    rootReleases.add(r.id);
                }
            }
            for (const b of buildRows.values()) {
                const r = releaseRows.get(b.release);
                if (r && (scope === "overview" || scope === "repository/" + r.repository)) {
                    const included =
                        windowValue === "all" ||
                        (windowValue === "active"
                            ? latest.get(r.repository) === r.id ||
                              b.state !== "published" ||
                              b.outputs.some((o) => o.published_at >= since)
                            : r.admitted_at >= since ||
                              b.enrolled_at >= since ||
                              b.attempts.some((a) => (a.completed_at ?? a.dispatched_at) >= since) ||
                              b.outputs.some((o) => o.published_at >= since));
                    if (included) {
                        rootReleases.add(r.id);
                    }
                }
            }
        } else if (scope.startsWith("release/")) {
            rootReleases.add(scope.slice(8));
        }
        const roots = [...buildRows.values()]
            .filter((b) => rootReleases.has(b.release) || scope === "build/" + b.id)
            .map((b) => b.id);
        scopeIds = new Set(roots);
        for (const id of scopeIds) {
            for (const child of children.get(id) || []) {
                scopeIds.add(child);
            }
        }

        rows = [...scopeIds].map((id) => buildRows.get(id)).filter(Boolean);
        active = rows.some((b) => !terminal.has(b.state));
        const releaseIds = new Set([...rootReleases, ...rows.map((b) => b.release)]);
        releases = [...releaseIds]
            .map((key) => releaseRows.get(key))
            .filter(Boolean)
            .sort((a, b) => cmp(a.id, b.id));
        targets = [...new Set(rows.map((b) => b.target))].sort(cmp);
        bounds();
        bars = rows.flatMap((b) =>
            b.attempts.map((a) => ({
                id: a.id,
                start: a.dispatched_at,
                end: a.completed_at,
                kind: "build",
                build: b,
                attempt: a,
            })),
        );
        const included = new Set(bars.map((a) => a.id));
        for (const b of buildRows.values()) {
            if (!scopeIds.has(b.id)) {
                for (const a of b.attempts) {
                    bars.push({ id: a.id, start: a.dispatched_at, end: a.completed_at, item:b.id, kind: "build" });
                    included.add(a.id);
                }
            }
        }
        for (const a of other.values()) {
            if (!included.has(a.id)) {
                bars.push(a);
            }
        }
        for (const p of publications.values()) {
            bars.push({ id: p.id, start: p.dispatched_at, end: p.completed_at, kind: "publish", publication: p });
        }
        bars.sort((a, b) => a.start - b.start || a.id - b.id);
    }
    function groupKey(b) {
        const repo = releaseRows.get(b.release)?.repository;
        return collapsed.has(repo) ? repo : b.release;
    }
    function groupRows() {
        const by = new Map(),
            links = new Map();
        for (const r of releases) {
            const key = collapsed.has(r.repository) ? r.repository : r.id;
            if (!by.has(key)) {
                by.set(key, { key, builds: [], releases: new Set(), targets: new Map() });
            }
            by.get(key).releases.add(r.id);
        }
        for (const b of rows) {
            const key = groupKey(b),
                g = by.get(key);
            g.builds.push(b);
            if (!g.targets.has(b.target)) {
                g.targets.set(b.target, []);
            }
            g.targets.get(b.target).push(b);
            for (const id of scopeParents.get(b.id) || []) {
                if (scopeIds.has(id)) {
                    const producer = buildRows.get(id),
                        from = groupKey(producer),
                        code = JSON.stringify([from, key, producer.release.split("/")[0]]);
                    if (!links.has(code)) {
                        links.set(code, { from, to: key, pkg: producer.release.split("/")[0], pairs: new Map() });
                    }
                    const pairs = links.get(code).pairs;
                    if (!pairs.has(b.id)) {
                        pairs.set(b.id, []);
                    }
                    pairs.get(b.id).push(producer);
                }
            }
        }
        groups = [...by.values()].sort((a, b) => cmp(a.key, b.key));
        for (const g of groups) {
            for (const builds of g.targets.values()) {
                builds.sort((a, b) => cmp(b.release, a.release));
            }
            g.label = collapsed.has(g.key)
                ? repositoryName(g.key) + " · " + g.releases.size + (g.releases.size === 1 ? " version" : " versions")
                : g.key.replace("/", " ");
        }
        edges = [...links.values()];
    }
    function producersAt(b, t) {
        const attempt = b.attempts.findLast((a) => a.dispatched_at <= t) || b.attempts[0];
        return attempt && !(t >= asOf && b.pending.length) ? attempt.bound.filter((d) => d.direct) : b.pending;
    }
    function ready(p, dep, t) {
        const out = outputs.get(dep.output);
        return out
            ? availability(out, t) === true
            : p?.outputs.some((o) => o.revision === dep.revision && availability(o, t) === true);
    }
    function trace(id) {
        hover = id;
        for (const e of graphEdges) {
            e.group.classList.toggle("faded", Boolean(id) && e.edge.from !== id && e.edge.to !== id);
        }
    }
    function drawGraph() {
        const host = el("tl-graph"),
            w = host.clientWidth || 800;
        const depth = new Map(groups.map((g) => [g.key, 0]));
        // Collapse mutually dependent releases into the same column when no further node is ready.
        const placed = new Set();
        for (let d = 0; placed.size < groups.length; d++) {
            let layer = groups.filter((g) => !placed.has(g.key) && edges.every((e) => e.to !== g.key || placed.has(e.from)));
            if (!layer.length) {
                layer = groups.filter((g) => !placed.has(g.key));
            }
            for (const g of layer) {
                placed.add(g.key);
                depth.set(g.key, d);
            }
        }
        const cols = new Map(),
            pos = new Map();
        for (const g of groups) {
            const col = depth.get(g.key);
            if (!cols.has(col)) {
                cols.set(col, []);
            }
            cols.get(col).push(g);
        }
        const incoming = Map.groupBy(edges, (edge) => edge.to);
        const rowHeight = Math.max(46, ...[...incoming.values()].map((list) => 15 * list.length + 20));
        const h = Math.max(140, ...[...cols.values()].map((col) => col.length * rowHeight + 24));
        const width = Math.max(w, Math.max(1, cols.size) * 330);
        attribute(host,"viewBox", "0 0 " + width + " " + h);
        let scene = el("tl-scene");
        if (!scene) {
            scene = svg("g",{id:"tl-scene"});
            scene.append(svg("g"),svg("g"));
            host.append(scene);
        }
        graphNodes = [];
        graphEdges = [];
        for (const [i, col] of cols) {
            col.forEach((g, j) =>
                pos.set(g.key, {
                    x: 8 + (i * (width - 194)) / Math.max(1, cols.size - 1),
                    y: (h - col.length * rowHeight) / 2 + (rowHeight - 32) / 2 + j * rowHeight,
                }),
            );
        }
        syncRows(scene.firstChild,edges,e=>JSON.stringify([e.from,e.to,e.pkg]),()=>{
            const group = svg("g");
            group.append(svg("path"),svg("text",{"text-anchor":"end",class:"readiness"}));
            return group;
        },(group,edge)=>{
            const p = pos.get(edge.from), c = pos.get(edge.to), x = p.x+174, y = p.y+16, y2 = c.y+16, m = (x+c.x)/2;
            const line = group.firstChild, label = group.lastChild, siblings = incoming.get(edge.to);
            attribute(line,"d","M"+x+","+y+" C"+m+","+y+" "+m+","+y2+" "+c.x+","+y2);
            attribute(label,"x",c.x-8);
            attribute(label,"y",y2-4+15*(siblings.indexOf(edge)-(siblings.length-1)/2));
            graphEdges.push({edge,group,line,label});
        });
        syncRows(scene.lastChild,groups,g=>g.key,g=>{
            const fold = collapsed.has(g.key);
            const node = svg(fold ? "g" : "a",fold ? {role:"button",tabindex:0} : {href:url("release",...g.key.split("/"))});
            node.append(svg("rect",{width:174,height:32,rx:4,fill:"var(--page)",stroke:"var(--rule)"}),
                svg("text",{x:6,y:15}),svg("g",{transform:"translate(6 21)"}));
            node.onmouseenter = node.onfocus = ()=>trace(g.key);
            node.onmouseleave = node.onblur = ()=>trace(null);
            if (fold) {
                node.onclick = ()=>toggle(g.key);
                node.onkeydown = e=>{ if (e.key==="Enter") { toggle(g.key); } };
            }
            return node;
        },(node,g)=>{
            const p = pos.get(g.key);
            attribute(node,"transform","translate("+p.x+" "+p.y+")");
            writeText(node.children[1],g.label);
            graphNodes.push({g,stateBar:node.lastChild});
        });
        transform();
        trace(hover);
    }
    function transform() {
        el("tl-scene")?.setAttribute("transform", "translate(" + graph.x + " " + graph.y + ") scale(" + graph.k + ")");
    }
    function toggle(repo) {
        if (collapsed.has(repo)) {
            collapsed.delete(repo);
        } else {
            collapsed.add(repo);
        }
        save({ fold: [...collapsed].join(",") });
        structure();
    }
    function cellDetail(builds, t) {
        const lines = [];
        for (const b of builds) {
            const r = releaseRows.get(b.release);
            lines.push(
                b.id + " · " + stateAt(b, t),
                "Admitted " +
                    when(r?.admitted_at) +
                    " · " +
                    (r?.admitted_by ?? "unavailable") +
                    " · enrolled " +
                    when(b.enrolled_at),
            );
            for (const a of b.attempts.filter((a) => a.dispatched_at <= t)) {
                lines.push(
                    "r" +
                        a.revision +
                        " #" +
                        a.number +
                        " · " +
                        (a.completed_at != null && a.completed_at <= t ? a.outcome : "Building") +
                        " · dispatch " +
                        when(a.dispatched_at) +
                        " · claim " +
                        when(a.claimed_at <= t ? a.claimed_at : null) +
                        " · finish " +
                        when(a.completed_at <= t ? a.completed_at : null),
                );
                for (const action of ["retry", "acknowledge"]) {
                    if (a[action] && (a[action].acted_at == null || a[action].acted_at <= t)) {
                        lines.push(
                            action + " · " + when(a[action].acted_at) + " · " + (a[action].acted_by ?? "unavailable"),
                        );
                    }
                }
            }
            for (const dep of producersAt(b, t)) {
                if (scopeIds.has(dep.producer)) {
                    const p = buildRows.get(dep.producer);
                    const out =
                        outputs.get(dep.output) ??
                        p.outputs.findLast((o) => o.revision === dep.revision && availability(o, t));
                    const at =
                        out?.changes.findLast((c) => c.available && c.at <= t)?.at ??
                        (out?.published_at <= t ? out?.published_at : null);
                    lines.push("Producer " + p.id + " · " + stateAt(p, t) + " · publication " + when(at));
                }
            }
        }
        return lines.join("\n");
    }
    function selectCell(b, builds) {
        selection = b.id;
        const ids = new Set(producersAt(b, cursor).map((d) => d.producer));
        for (const cell of matrixCells) {
            cell.link.classList.toggle("selected", cell.b.id === b.id);
            cell.link.classList.toggle(
                "producer",
                cell.builds.some((row) => ids.has(row.id)),
            );
        }
        const detail = cellDetail(builds,cursor);
        writeText(el("tl-detail"),detail);
        const selected = matrixCells.find(c=>c.b.id===b.id);
        if (selected) { selected.link.title = detail; }
    }
    function drawMatrix(keepOrder) {
        matrixCells = [];
        const table = el("tl-matrix");
        const platforms = Map.groupBy(targets,target=>snapshot.platforms[target]?.distribution_label || snapshot.platforms[target]?.distribution || target);
        const ordered = [...platforms.values()].flat();
        const headers = [["Release",[]],["Published",[]],...platforms];
        syncRows(table.tHead.rows[0],headers,([name])=>name,createTag("th"),(th,[name,entries])=>{
            writeText(th,name);
            attribute(th,"colspan",entries.length || 1);
            attribute(th,"scope",entries.length ? "colgroup" : "col");
            attribute(th,"title",entries.join("\n"));
        });
        syncRows(table.tBodies[0],groups,g=>g.key,createTag("tr"),(tr,g)=>{
            syncRows(tr,["","published",...ordered],identity,key=>element(key ? "td" : "th"),(td,key)=>{
                if (!key) { writeText(td,g.label); }
                else if (key==="published") { g.published = td; }
                else {
                    const builds = g.targets.get(key) || [];
                    syncRows(td,builds.slice(0,1),b=>b.id,b=>anchor("",buildURL(b.id),"tl-cell"),(link,b)=>{
                        link.onmouseenter = link.onfocus = ()=>selectCell(b,builds);
                        link.onpointerdown = ()=>selectCell(b,builds);
                        matrixCells.push({link,b,builds});
                    });
                }
            });
        },keepOrder);
    }
    const percent = (t) => (100 * (t - left)) / Math.max(1, right - left);
    function drawTime() {
        const axis = el("tl-axis"),
            w = Math.max(200, axis.clientWidth),
            points = [];
        let count = 0;
        for (const b of bars) {
            const end = b.end ?? asOf;
            if (end >= left && b.start <= right) {
                if (b.start <= left) {
                    count++;
                } else {
                    points.push([b.start, 1]);
                }
                if (end < right) {
                    points.push([end, -1]);
                }
            }
        }
        const x = (t) => Math.max(0, Math.min(w, (w * percent(t)) / 100)),
            y = (n) => 91 - (76 * n) / Math.max(1, cap);
        let path = "M0 91 L0 " + y(count);
        for (const [t, change] of points.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
            path += " H" + x(t);
            count += change;
            path += " V" + y(count);
        }
        path += " H" + w + " V91 Z";
        attribute(axis,"viewBox", "0 0 " + w + " 128");
        if (!axis.firstChild) {
            axis.append(svg("path",{fill:colors.Building,opacity:.8}),svg("g"),svg("text",{x:3,y:119}),
                svg("text",{y:119,"text-anchor":"end"}),svg("line",{y1:1,y2:102,stroke:"var(--ink)","stroke-width":2}));
        }
        attribute(axis.firstChild,"d",path);
        syncRows(axis.children[1],[...publications.values()].filter(p=>x(p.completed_at ?? asOf)>x(p.dispatched_at)),
            p=>p.id,()=>svg("rect",{y:95,height:5,fill:colors["To publish"]}),(rect,p)=>{
                attribute(rect,"x",x(p.dispatched_at));
                attribute(rect,"width",Math.max(1,x(p.completed_at ?? asOf)-x(p.dispatched_at)));
            });
        writeText(axis.children[2],clock(left));
        attribute(axis.children[3],"x",w-3);
        writeText(axis.children[3],clock(right));
        axisCursor = axis.lastChild;
        writeText(el("tl-range"),duration(right-left)+" visible · "+cap+" slots");
    }
    function drawLanes() {
        const endAt = [],
            lanes = [],
            writer = [];
        for (const b of bars) {
            const end = b.end ?? asOf;
            if (b.kind === "publish" || b.kind === "restore") {
                writer.push(b);
            } else {
                let i = endAt.findIndex((t) => t <= b.start);
                if (i < 0) {
                    i = lanes.length;
                    lanes.push([]);
                }
                endAt[i] = end;
                lanes[i].push(b);
            }
        }
        const host = el("tl-lanes");
        const count = Math.max(cap,lanes.length);
        host.style.setProperty("--rows",cap+1);
        laneLabels = [];
        syncRows(host,[writer,...Array.from({length:count},(_,i)=>lanes[i] || [])],position,()=>{
            const lane = container("div",element("span"),element("a",undefined,"tl-job"),element("div",undefined,"tl-track"));
            lane.className = "tl-lane";
            return lane;
        },(lane,list,i)=>{
            writeText(lane.firstChild,i ? "Slot "+i : "Writer");
            const label = lane.children[1];
            laneLabels.push({label,list});
            syncRows(lane.lastChild,list.filter(b=>(b.end ?? asOf)>=left && b.start<=right),b=>b.id,createTag("i"),(bar,b)=>{
                bar.style.left = Math.max(0,percent(b.start))+"%";
                bar.style.width = Math.max(0,Math.min(100,percent(b.end ?? asOf))-Math.max(0,percent(b.start)))+"%";
                bar.style.background = b.build ? b.attempt.completed_at != null && b.attempt.outcome!=="built" ? colors.Failed : colors.Building
                    : b.kind==="build" ? colors.Queued : colors["To publish"];
                const job = b.build ? b.build.id+" · r"+b.attempt.revision+" #"+b.attempt.number : b.publication ? "Publication "+b.publication.number : b.item || b.kind;
                bar.title = job+" · "+clock(b.start)+" – "+(b.end==null ? "running" : clock(b.end));
            });
        });
    }
    function paint() {
        const t = Math.floor(cursor);
        if (axisCursor) {
            const x = ((el("tl-axis").viewBox.baseVal.width || 1) * percent(cursor)) / 100;
            attribute(axisCursor,"x1", x);
            attribute(axisCursor,"x2", x);
        }
        if (lastDraw !== t || dirty) {
            paintStates(t);
        }
    }
    function paintStates(t) {
        dirty = false;
        lastDraw = t;
        if (document.activeElement !== el("tl-time")) {
            el("tl-time").value = localDate(t);
        }
        el("tl-play").textContent = playing ? "Pause" : "Run";
        attribute(el("tl-live"),"aria-pressed", String(live));
        const states = new Map(rows.map((b) => [b.id, stateAt(b, t)])),
            counts = new Map();
        for (const value of states.values()) {
            counts.set(value, (counts.get(value) || 0) + 1);
        }
        syncRows(el("tl-counts"),Object.keys(colors),identity,()=>container("span",element("i",undefined,"tl-key"),element("span")),(key,state)=>{
            key.firstChild.style.background = colors[state];
            writeText(key.lastChild,state+" "+(counts.get(state) || 0));
        });
        for (const { link, b } of matrixCells) {
            const state = states.get(b.id);
            link.style.background = state === "Waiting" ? "transparent" : colors[state];
            link.style.border = state === "Waiting" ? "2px solid " + colors.Waiting : "0";
            attribute(link,"aria-label", b.id + " · " + state);
        }
        for (const { g, stateBar } of graphNodes) {
            const dist = new Map();
            for (const b of g.builds) {
                const s = states.get(b.id);
                dist.set(s, (dist.get(s) || 0) + 1);
            }
            writeText(g.published,(dist.get("Published") || 0)+"/"+g.builds.length);
            let start = 0;
            syncRows(stateBar,[...dist],([s])=>s,()=>svg("rect",{y:0,height:5}),(rect,[s,n])=>{
                const width = 156*n/g.builds.length;
                attribute(rect,"x",start);
                attribute(rect,"width",width);
                attribute(rect,"fill",colors[s]);
                start += width;
            });
        }
        for (const { edge, line, label } of graphEdges) {
            let k = 0,
                n = 0;
            for (const [id, versions] of edge.pairs) {
                const selected = producersAt(buildRows.get(id), t);
                const relevant = selected.filter((d) => versions.some((p) => p.id === d.producer));
                if (relevant.length) {
                    n++;
                    if (relevant.every((d) => ready(buildRows.get(d.producer), d, t))) {
                        k++;
                    }
                }
            }
            writeText(label,edge.pkg+" "+k+"/"+n);
            attribute(line,"class", "edge " + (n && n === k ? "open" : k ? "partial" : "closed"));
        }
        const running = b=>b.start<=t && (b.end==null || b.end>t);
        writeText(el("tl-capacity"),(live ? snapshot.slots.length : bars.filter(running).length)+"/"+cap);
        for (const [i,{label,list}] of laneLabels.entries()) {
            const b = list.findLast(running), id = b?.build?.id || b?.item;
            let name = "Idle", href = null;
            if (i===0) {
                const [current,next] = publicationSummary();
                const plan = new Set(b?.publication?.plan.map(p=>p.item));
                const waiting = [...buildRows.values()].filter(build=>!plan.has(build.id) && stateAt(build,t)==="To publish").length;
                name = (b?.kind==="restore" ? "Restoring" : live ? current==="Idle" ? current : "Publishing "+current :
                    b?.publication ? "Publishing №"+b.publication.number+" · "+plan.size : "Idle")+" · Next: "+(live ? next : waiting)+" builds";
                href = url("publication");
            } else if (id) {
                const [pkg,v,target] = id.split("/"), platform = snapshot.platforms[target];
                name = [pkg+" "+v,platform?.distribution_label || platform?.distribution,platform?.release,platform?.arch || target].filter(Boolean).join(" · ");
                href = buildURL(id);
            } else if (b) { name = "Other build"; }
            writeText(label,name);
            label.title = name;
            if (href) { attribute(label,"href",href); } else { label.removeAttribute("href"); }
        }
        const cell = matrixCells.find((c) => c.b.id === selection);
        if (cell) {
            selectCell(cell.b, cell.builds);
        }
    }
    function structure(keepOrder=false) {
        groupRows();
        drawGraph();
        drawMatrix(keepOrder);
        drawTime();
        drawLanes();
        syncRows(el("tl-repos"),[...new Set(releases.map(r=>r.repository))].sort(cmp),identity,repo=>button("",()=>toggle(repo)),(b,repo)=>{
            writeText(b,(collapsed.has(repo) ? "▸ " : "▾ ")+repositoryName(repo));
            attribute(b,"aria-expanded",String(!collapsed.has(repo)));
        });
        dirty = true;
        paint();
    }
    function stop() {
        if (playing) {
            save({ t: Math.floor(cursor) });
        }
        playing = false;
        dirty = true;
    }
    function range(a, b, persist = true) {
        const size = Math.max(1, Math.min(b - a, Math.max(1, upper - lower)));
        left = Math.max(lower, Math.min(a, upper - size));
        right = left + size;
        cursor = Math.max(left, Math.min(right, cursor));
        if (persist) {
            save({ range: [Math.round(left), Math.round(right)].join(","), t: Math.floor(cursor) });
        }
        drawTime();
        drawLanes();
        dirty = true;
        paint();
    }
    function seek(t) {
        stop();
        live = false;
        cursor = Math.max(left, Math.min(right, t));
        save({ t: Math.floor(cursor) });
        paint();
    }
    function step(dir) {
        const visible = steps.filter((t) => t >= left && t <= right);
        seek(dir > 0 ? (visible.find((t) => t > cursor) ?? right) : (visible.findLast((t) => t < cursor) ?? left));
    }
    function frame(stamp) {
        if (playing) {
            cursor = Math.min(right, cursor + ((stamp - previous) * Number(el("tl-speed").value)) / 1000);
            if (cursor >= right || Math.floor(stamp / 1000) !== Math.floor(previous / 1000)) {
                save({ t: Math.floor(cursor) });
            }
            previous = stamp;
            if (cursor >= right) {
                stop();
            }
            paint();
            if (playing) {
                requestAnimationFrame(frame);
            }
        }
    }
    function play() {
        if (playing) {
            stop();
            paint();
        } else {
            live = false;
            if (cursor >= right) {
                cursor = left;
            }
            playing = true;
            previous = performance.now();
            dirty = true;
            requestAnimationFrame(frame);
        }
    }
    function modeLive() {
        stop();
        live = true;
        const width = right - left;
        asOf = currentTime();
        upper = active ? Math.max(upper, asOf) : upper;
        cursor = upper;
        range(upper - width, upper, false);
        save({ t: "live", range: [Math.floor(left), Math.ceil(right)].join(",") });
    }
    function zoomGraph(f, x, y) {
        const k = Math.max(0.15, Math.min(12, graph.k * f)),
            ratio = k / graph.k;
        graph = { k, x: x - (x - graph.x) * ratio, y: y - (y - graph.y) * ratio };
        storeGraph();
    }
    function storeGraph() {
        transform();
        save({ graph: [graph.k, graph.x, graph.y].map((n) => Number(n.toFixed(5))).join(",") });
    }
    function point(host, e) {
        const p = host.createSVGPoint();
        p.x = e.clientX;
        p.y = e.clientY;
        return p.matrixTransform(host.getScreenCTM().inverse());
    }
    function bind() {
        mounted = true;
        const graphEl = el("tl-graph"),
            axis = el("tl-axis");
        el("tl-live").onclick = modeLive;
        el("tl-first").onclick = () => seek(left);
        el("tl-last").onclick = () => seek(right);
        el("tl-back").onclick = () => step(-1);
        el("tl-next").onclick = () => step(1);
        el("tl-play").onclick = play;
        el("tl-time").onchange = () => {
            const t = seconds(el("tl-time").value);
            if (Number.isFinite(t)) {
                if (t < left || t > right) {
                    range(t - (right - left) / 2, t + (right - left) / 2);
                }
                seek(t);
            }
        };
        const fit = () => {
            graph = { k: 1, x: 0, y: 0 };
            storeGraph();
        };
        const zoom = (f) => {
            const box = graphEl.viewBox.baseVal;
            zoomGraph(f, box.width / 2, box.height / 2);
        };
        el("tl-graph-fit").onclick = graphEl.ondblclick = fit;
        el("tl-zoom-in").onclick = () => zoom(1.25);
        el("tl-zoom-out").onclick = () => zoom(0.8);
        const timeFit = () => {
            stop();
            live = false;
            range(lower, upper);
        };
        el("tl-fit").onclick = axis.ondblclick = timeFit;
        for (const host of [axis, graphEl]) {
            const isGraph = host === graphEl;
            host.addEventListener(
                "wheel",
                (e) => {
                    e.preventDefault();
                    const p = point(host, e),
                        factor = Math.exp(Math.max(-1, Math.min(1, -e.deltaY * 0.002)));
                    if (isGraph) {
                        zoomGraph(factor, p.x, p.y);
                    } else {
                        live = false;
                        stop();
                        const ratio = p.x / host.viewBox.baseVal.width,
                            focus = left + ratio * (right - left);
                        range(focus - (focus - left) / factor, focus + (right - focus) / factor);
                    }
                },
                { passive: false },
            );
            let origin = null;
            host.onpointerdown = (e) => {
                origin = {
                    scrub:
                        !isGraph &&
                        Math.abs(
                            (percent(cursor) / 100) * host.clientWidth - (e.clientX - host.getBoundingClientRect().left),
                        ) <= 9,
                    x: e.clientX,
                    y: e.clientY,
                    g: { ...graph },
                    l: left,
                    r: right,
                };
                dragging = false;
            };
            host.onpointermove = (e) => {
                if (origin) {
                    const dx = e.clientX - origin.x,
                        dy = e.clientY - origin.y;
                    if (Math.abs(dx) + Math.abs(dy) > 3) {
                        dragging = true;
                        host.setPointerCapture(e.pointerId);
                    }
                    if (dragging) {
                        const sx = host.viewBox.baseVal.width / host.clientWidth;
                        if (isGraph) {
                            const scale = host.getScreenCTM().a;
                            graph.x = origin.g.x + dx / scale;
                            graph.y = origin.g.y + dy / scale;
                            storeGraph();
                        } else if (origin.scrub) {
                            seek(left + (point(host, e).x / host.viewBox.baseVal.width) * (right - left));
                        } else {
                            stop();
                            live = false;
                            const dt = (dx * (origin.r - origin.l)) / host.clientWidth;
                            range(origin.l - dt, origin.r - dt);
                        }
                    }
                }
            };
            host.onpointerup = (e) => {
                if (!isGraph && origin && !dragging) {
                    seek(left + (point(host, e).x / host.viewBox.baseVal.width) * (right - left));
                }
                origin = null;
            };
            host.onpointercancel = () => {
                origin = null;
                dragging = false;
            };
            host.addEventListener(
                "click",
                (e) => {
                    if (dragging) {
                        e.preventDefault();
                        e.stopPropagation();
                        dragging = false;
                    }
                },
                true,
            );
        }
        const windowChanged = () => {
            const choice = el("window-choice").value;
            el("since-label").hidden = choice !== "since";
            if (choice === "since" && !el("since-time").value) {
                el("since-time").value = localDate(asOf - 7 * 86400);
            }
            save({ window: choice === "since" ? seconds(el("since-time").value) : choice, range: null, t: null });
            open(scope);
        };
        el("window-choice").onchange = el("since-time").onchange = windowChanged;
        window.addEventListener("keydown", (e) => {
            if (
                !el("timeline").hidden &&
                recording &&
                !e.target.closest("input,select,textarea") &&
                !(e.key === " " && e.target.closest("button,a")) &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey
            ) {
                const keys = {
                    ArrowLeft: () => step(-1),
                    ArrowRight: () => step(1),
                    " ": play,
                    Home: () => seek(left),
                    End: () => seek(right),
                    "+": () => zoom(1.25),
                    "=": () => zoom(1.25),
                    "-": () => zoom(0.8),
                    0: fit,
                };
                if (keys[e.key]) {
                    e.preventDefault();
                    keys[e.key]();
                }
            }
        });
        let width = 0;
        new ResizeObserver((entries) => {
            const w = entries[0].contentRect.width;
            if (w && w !== width && recording) {
                width = w;
                structure();
            }
        }).observe(el("timeline"));
    }
    function loadHistory(history) {
        buildRows = mapRows(history.builds);
        releaseRows = mapRows([...Object.values(snapshot.timeline_releases), ...history.releases]);
        publications = mapRows(history.publications);
        other = mapRows(history.other);
        scopeParents = new Map();
        for (const { producer, consumer } of history.links) {
            if (!scopeParents.has(consumer)) {
                scopeParents.set(consumer, new Set());
            }
            scopeParents.get(consumer).add(producer);
        }
    }
    function applyPatch(delta) {
        if (delta.timeline_snapshot) {
            loadHistory(delta.timeline_snapshot);
        }
        for (const edit of Object.values(delta.items || {})) {
            if (edit.timeline) {
                const b = byId.get(edit.id)?.timeline || edit.timeline;
                buildRows.set(b.id, b);
                scopeParents.set(b.id, new Set(b.parents));
            }
        }
        for (const [field, map] of [
            ["timeline_releases", releaseRows],
            ["timeline_publications", publications],
            ["timeline_slots", other],
        ]) {
            for (const row of Object.values(delta[field] || {})) {
                map.set(row.id, row);
            }
        }
    }
    function merge(delta, initial) {
        if (scope && !recording) {
            buffered.push(delta);
        } else if (
            scope &&
            (initial || delta.version > baseline) &&
            (Object.keys(delta).some((k) => k.startsWith("timeline_")) ||
                Object.values(delta.items || {}).some((row) => row.timeline))
        ) {
            const full = left <= lower && right >= upper;
            const followFirstBuild = !rows.length && !parameter("t");
            applyPatch(delta);
            baseline = delta.version;
            asOf = delta.generated_at;
            index();
            live ||= followFirstBuild && active;
            if (live) {
                const span = right - left;
                cursor = upper;
                right = Math.max(lower + 1, upper);
                left = full ? lower : Math.max(lower, right - span);
            }
            el("timeline-notice").textContent = rows.length ? "" : "No builds in this window.";
            cap = snapshot.capacity ?? cap;
            structure(true);
        }
    }
    function show(data, w) {
        loadHistory(data);
        cap = data.slots;
        asOf = data.generated_at;
        baseline = data.version;
        for (const d of buffered) {
            if (d.version > baseline) {
                applyPatch(d);
                asOf = d.generated_at;
                baseline = d.version;
            }
        }
        buffered = [];
        index();
        const t = parameter("t"),
            view = parameter("range")?.split(",").map(Number),
            g = parameter("graph")?.split(",").map(Number);
        collapsed = new Set((parameter("fold") || "").split(",").filter(Boolean));
        graph = g?.length === 3 && g.every(Number.isFinite) ? { k: g[0], x: g[1], y: g[2] } : { k: 1, x: 0, y: 0 };
        live = t === "live" || (!t && active);
        left = lower;
        right = Math.max(lower + 1, upper);
        if (view?.length === 2 && view.every(Number.isFinite) && view[0] < view[1]) {
            left = Math.max(lower, Math.min(upper, view[0]));
            right = Math.max(left + 1, Math.min(right, view[1]));
        }
        if (live && right < upper) {
            left += upper - right;
            right = upper;
        }
        cursor = live || t == null ? Math.min(right, upper) : Math.min(right, Math.max(left, Number(t) || lower));
        el("window-choice").value = ["all", "active"].includes(w) ? w : "since";
        el("since-label").hidden = el("window-choice").value !== "since";
        if (!el("since-label").hidden) {
            el("since-time").value = localDate(Number(w));
        }
        el("tl-detail").textContent = "";
        el("timeline-notice").textContent = rows.length ? "" : "No builds in this window.";

        recording = true;
        structure();
    }
    async function fetchHistory(token, w) {
        el("timeline-window").hidden = !windowed();

        el("timeline-notice").textContent = "Loading Timeline…";
        try {
            const response = await fetch(
                "/api/dashboard/timeline/" + encodeURIComponent(scope) + "?window=" + encodeURIComponent(w),
            );
            if (!response.ok) {
                throw Error("Timeline unavailable (" + response.status + ")");
            }
            const data = await response.json();
            if (token === serial && scope === "overview") {
                await Promise.all([...new Set(data.releases.map((r) => r.repository))].map(repository));
            }
            if (token === serial) {
                show(data, w);
            }
        } catch (e) {
            if (token === serial) {
                el("timeline-notice").textContent = e.message;
            }
        }
    }
    async function open(next) {
        if (!mounted) {
            bind();
        }
        const w = next === "overview" || next.startsWith("repository/") ? parameter("window") || "active" : "all";
        if (next !== scope || w !== windowValue) {
            const token = ++serial;
            stop();
            scope = next;
            windowValue = w;
            recording = false;
            buffered = [];
            selection = null;
            const host = el("timeline");
            host.hidden = !scope;
            if (!scope) {
                el("tl-matrix").tBodies[0].replaceChildren();
                el("tl-graph").replaceChildren();
            } else {
                await fetchHistory(token, w);
            }
        }
    }
    function tick() {
        if (recording && live && active && rows.length) {
            const t = currentTime(),
                dt = t - upper;
            if (dt > 0) {
                const full = left <= lower && right >= upper;
                asOf = t;
                upper = t;
                right = t;
                if (!full) {
                    left += dt;
                }
                cursor = t;
                drawTime();
                drawLanes();
                paint();
            }
        }
    }
    return { open, merge, tick };
})();
