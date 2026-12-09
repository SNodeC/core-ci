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
    const cmp = (a, b) => sortName.compare(a, b);
    const el = (id) => document.getElementById(id);
    const seconds = (value) => Math.floor(new Date(value).valueOf() / 1000);
    function localDate(t) {
        const d = new Date(t * 1000);
        return new Date((t - d.getTimezoneOffset() * 60) * 1000).toISOString().slice(0, 19);
    }
    const when = (at, t=Infinity, missing="unavailable") => at == null ? missing : at > t ? "—" : clock(at);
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
    function factAt(b,t) {
        return b.changes.findLast(change=>change.at<=t);
    }
    function recordedState(change) {
        const state = change?.disposition || change?.state;
        return state==="publication failed" ? "Failed" : stages[state] || "unavailable";
    }
    function stateAt(b,t) {
        return recordedState(factAt(b,t));
    }
    const pipeline = ["Published","To publish","Building","Queued","Waiting","Blocked","Failed","unavailable"];
    const expanded = new Set();
    let filter = "", speed = "1000";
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
        writerChanges = new Map(),
        other = new Map(),
        outputs = new Map();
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
            for (const c of b.changes) { add(c.at); }
            for (const a of b.attempts) {
                for (const t of [
                    a.dispatched_at,
                    a.claimed_at,
                    a.completed_at,
                    a.retry?.acted_at,
                    a.acknowledge?.acted_at,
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
        for (const change of writerChanges.values()) {
            if (scope==="overview" || scope==="publication") { add(change.at); }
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
        if (windowed() || scope==="publication") {
            const since = windowValue === "active" ? asOf - 7 * 86400 : Number(windowValue);
            for (const r of releaseRows.values()) {
                if (
                    (scope === "overview" || scope === "publication" || scope === "repository/" + r.repository) &&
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
                if (r && (scope === "overview" || scope === "publication" || scope === "repository/" + r.repository)) {
                    const included =
                        windowValue === "all" ||
                        (windowValue === "active"
                            ? latest.get(r.repository) === r.id ||
                              (b.state !== "published" && b.state !== "unsupported") ||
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
                by.set(key, { key, builds: [], releases: new Set() });
            }
            by.get(key).releases.add(r.id);
        }
        for (const b of rows) {
            const key = groupKey(b),
                g = by.get(key);
            g.builds.push(b);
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
            g.label = collapsed.has(g.key)
                ? repositoryName(g.key) + " · " + g.releases.size + (g.releases.size === 1 ? " version" : " versions")
                : g.key.replace("/", " ");
        }
        edges = [...links.values()];
    }
    function producersAt(b, t) {
        const attempt = b.attempts.find(a=>a.id===factAt(b,t)?.attempt);
        const blocker = factAt(b,t)?.blocker;
        const selected = attempt ? attempt.bound.filter(d=>d.direct) : b.pending;
        return !attempt && blocker && !selected.some(d=>d.producer===blocker) ? [...selected,{producer:blocker}] : selected;
    }
    function ready(p, dep, t) {
        const out = outputs.get(dep.output);
        return p && stateAt(p,t)!=="unavailable" && (out
            ? availability(out, t) === true
            : dep.revision==null ? stateAt(p,t)==="Published" : p.outputs.some((o) => o.revision === dep.revision && availability(o, t) === true));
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
        const cols = Map.groupBy(groups,g=>depth.get(g.key)), pos = new Map();
        const incoming = Map.groupBy(edges, (edge) => edge.to);
        const rowHeight = Math.max(46, ...[...incoming.values()].map((list) => 15 * list.length + 20));
        const h = Math.max(46, ...[...cols.values()].map((col) => col.length * rowHeight + 24));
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
        if (expanded.has(repo)) { expanded.delete(repo); collapsed.add(repo); }
        else { expanded.add(repo); collapsed.delete(repo); }
        save({ expanded: [...expanded].join(",") || "none" });
        structure();
        reserveHeight(el("tl-matrix").parentElement);
    }
    function cellDetail(b, t) {
        const r = releaseRows.get(b.release), change = factAt(b,t);
        const lines = [b.id+" · "+stateAt(b,t),
            "Admitted "+when(r?.admitted_at,t)+" · "+(r?.admitted_at>t ? "—" : r?.admitted_by ?? "unavailable")+" · enrolled "+when(b.enrolled_at,t)];
        if (!change) { lines.push("state not recorded before "+when(b.changes[0]?.at)); }
        if (change?.blocker) { lines.push("Waits on "+change.blocker); }
        if (change?.reason) { lines.push(change.reason); }
        for (const a of b.attempts.filter(a=>a.dispatched_at<=t)) {
            const outcome = a.completed_at!=null && a.completed_at<=t ? a.outcome : "Building";
            lines.push("r"+a.revision+" #"+a.number+" · "+outcome+" · dispatch "+when(a.dispatched_at)+
                " · claim "+when(a.claimed_at,t,"—")+" · finish "+when(a.completed_at,t,"—"));
            for (const name of ["retry","acknowledge"]) {
                const action = a[name];
                if (action && (action.acted_at==null || action.acted_at<=t)) {
                    lines.push(name+" · "+when(action.acted_at)+" · "+(action.acted_by ?? "unavailable"));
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
                lines.push("Producer " + p.id + " · " + stateAt(p, t) + " · publication " + when(at,t,stateAt(p,t)==="unavailable" ? "unavailable" : "—"));
            }
        }
        return lines.join("\n");
    }
    function selectCell(b) {
        selection = b.id;
        const ids = new Set(producersAt(b, cursor).map((d) => d.producer));
        for (const cell of matrixCells) {
            cell.link.classList.toggle("selected", cell.b.id === b.id);
            cell.link.classList.toggle("producer", ids.has(cell.b.id));
        }
        const detail = cellDetail(b,cursor);
        writeText(el("tl-detail"),detail);
        const selected = matrixCells.find(c=>c.b.id===b.id);
        if (selected) { selected.link.title = detail; }
    }
    let gridRows = [];
    function distribution(builds,states) {
        const counts = {};
        for (const build of builds) {
            const state = states.get(build.id);
            counts[state] = (counts[state] || 0)+1;
        }
        return counts;
    }
    function breakdown(label,counts) {
        const tip = el("breakdown"), total = Object.values(counts).reduce((a,b)=>a+b,0);
        syncRows(tip,[...pipeline,"Unsupported"],identity,()=>container("div",element("i"),element("span")),(row,state)=>{
            row.firstChild.dataset.state = state;
            const n = counts[state] || 0;
            writeText(row.lastChild,state+" · "+n+" · "+(total ? Math.round(100*n/total) : 0)+"%");
        });
        tip.hidden = false;
        const box = label.getBoundingClientRect();
        tip.style.left = Math.min(box.left,innerWidth-tip.offsetWidth)+"px";
        tip.style.top = Math.min(box.bottom,innerHeight-tip.offsetHeight)+"px";
    }
    function drawMatrix(keepOrder) {
        matrixCells = [];
        gridRows = [];
        const table = el("tl-matrix"), byRelease = Map.groupBy(rows,b=>b.release);
        const platforms = Map.groupBy(targets,target=>snapshot.platforms[target]?.distribution_label || snapshot.platforms[target]?.distribution || target);
        const ordered = [...platforms.values()].flat();
        table.style.setProperty("--targets",Math.max(1,ordered.length));
        table.querySelector("col:last-child").span = Math.max(1,ordered.length);
        const headers = [["Release",[]],["Published",[]],...platforms];
        syncRows(table.tHead.rows[0],headers,([name])=>name,createTag("th"),(th,[name,entries])=>{
            writeText(th,name);
            attribute(th,"colspan",entries.length || 1);
            th.style.width = entries.length ? entries.length*16+"px" : "";
            th.title = [name,...entries].join("\n");
        });
        const entries = [];
        const repositories = Map.groupBy(releases,r=>r.repository);
        if (windowed() && ["active","all"].includes(windowValue)) {
            for (const repo of Object.keys(snapshot.declarations).sort(cmp)) {
                if ((scope==="overview" || scope==="repository/"+repo) && !repositories.has(repo)) { repositories.set(repo,[]); }
            }
        }
        for (const [repo,versions] of repositories) {
            const children = versions.map(r=>({key:r.id,label:scope.startsWith("build/") ? r.id.replace("/"," ") : r.id.split("/")[1],builds:byRelease.get(r.id) || [],repo}));
            const chain = scope.startsWith("build/");
            if (!chain) {
                entries.push({key:repo,label:repositoryName(repo)+" · "+versions.length+(versions.length===1 ? " version" : " versions"),
                    builds:children.flatMap(r=>r.builds),repo,summary:true});
            }
            if (chain || expanded.has(repo)) { entries.push(...children); }
        }
        syncRows(table.tBodies[0],entries,g=>g.key,createTag("tr"),(tr,g)=>{
            const builds = new Map(g.builds.map(b=>[b.target,b]));
            syncRows(tr,["name","count",...(g.summary ? ["bar"] : ordered)],identity,key=>element(key==="name" ? "th" : "td"),(td,key)=>{
                if (key==="name") {
                    if (!td.firstChild) {
                        if (g.summary) { td.append(button("",()=>toggle(g.repo),"fold")); }
                        td.append(anchor(g.label,g.summary ? url("repository",g.repo) : url("release",...g.key.split("/"))));
                    }
                    if (g.summary) {
                        writeText(td.firstChild,expanded.has(g.repo) ? "▾" : "▸");
                        attribute(td.firstChild,"aria-expanded",expanded.has(g.repo));
                        attribute(td.firstChild,"aria-label","Expand or collapse "+g.repo);
                    }
                    writeText(td.lastChild,g.label);
                    td.lastChild.onmouseenter = td.lastChild.onfocus = ()=>breakdown(td,g.counts || {});
                    td.lastChild.onmouseleave = td.lastChild.onblur = ()=>{ el("breakdown").hidden=true; };
                    g.name = td;
                } else if (key==="count") { g.count = td; }
                else if (key==="bar") {
                    attribute(td,"colspan",Math.max(1,ordered.length));
                    if (!td.firstChild) { td.append(element("div",undefined,"pipeline")); }
                    g.bar = td.firstChild;
                } else {
                    const b = builds.get(key);
                    if (b) {
                        if (!td.firstChild) { td.append(anchor("",buildURL(b.id),"tl-cell")); }
                        const link = td.firstChild;
                        link.onmouseenter = link.onfocus = ()=>selectCell(b);
                        matrixCells.push({link,b});
                    } else { td.title="No item for this target"; }
                }
            });
            gridRows.push(g);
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
            y = (n) => 32 - (29 * n) / Math.max(1, cap);
        let path = "M0 32 L0 " + y(count);
        for (const [t, change] of points.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
            path += " H" + x(t);
            count += change;
            path += " V" + y(count);
        }
        path += " H" + w + " V32 Z";
        attribute(axis,"viewBox", "0 0 " + w + " 52");
        if (!axis.firstChild) {
            axis.append(svg("path",{fill:colors.Building,opacity:.22}),svg("g"),svg("text",{x:3,y:49}),
                svg("text",{y:49,"text-anchor":"end"}),svg("line",{y1:1,y2:38,stroke:"var(--ink)","stroke-width":2}));
        }
        attribute(axis.firstChild,"d",path);
        syncRows(axis.children[1],[...publications.values()].filter(p=>x(p.completed_at ?? asOf)>x(p.dispatched_at)),
            p=>p.id,()=>svg("rect",{y:34,height:2,fill:colors["To publish"]}),(rect,p)=>{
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
    function attemptActions(host,b,t) {
        const item = byId.get(b.id), shown = b.attempts.find(a=>a.id===factAt(b,t)?.attempt);
        const revision = scope.startsWith("build/") && splitRoute()[4];
        syncRows(host,["retry","acknowledge"],identity,createTag("button"),(node,name)=>{
            const enabled = stateAt(b,t)==="Failed" && shown && shown.id===b.changes.at(-1)?.attempt && shown.number===item?.attempt && shown.revision===item.revision &&
                (!revision || Number(revision)===shown.revision) && item.actions?.includes(name);
            writeText(node,name==="retry" ? "Retry" : "Acknowledge");
            attribute(node,"aria-disabled",!enabled);
            node.title = enabled ? "" : "acts on the current attempt — return to Live";
            node.onclick = ()=>{ if (enabled) { action(name,{item:b.id,request:item.request,attempt:item.attempt}); } };
        });
    }
    function blockers(t,entity) {
        const held = new Map();
        for (const b of rows) {
            let id = factAt(b,t)?.blocker;
            const visited = new Set([b.id]);
            while (id && !visited.has(id)) {
                visited.add(id);
                const next = buildRows.get(id);
                const parent = next && factAt(next,t)?.blocker;
                const release = id.split("/").slice(0,2).join("/");
                const match = entity ? entity===release || entity===id : !parent;
                if (match) {
                    const key = entity || release;
                    if (!held.has(key)) { held.set(key,[]); }
                    held.get(key).push(b.id);
                }
                id = match ? null : parent;
            }
        }
        return [...held].sort((a,b)=>b[1].length-a[1].length);
    }
    function pageFacts(t,states,counts) {
        const [page,...parts] = splitRoute(), key = parts.slice(0,page==="build" ? 3 : 2).join("/");
        const release = releaseRows.get(key), build = buildRows.get(key);
        const revision = page==="build" && Number(parts[3]);
        const current = build && (revision && revision!==build.revision
            ? build.changes.findLast(c=>c.at<=t && build.attempts.some(a=>a.revision===revision && a.id===c.attempt))
            : factAt(build,t));
        const attempt = build?.attempts.find(a=>a.id===current?.attempt);
        const publicationsAt = [...publications.values()].filter(p=>p.dispatched_at<=t);
        const writer = publicationsAt.findLast(p=>p.completed_at==null || p.completed_at>t);
        const last = publicationsAt.findLast(p=>p.settled_at!=null && p.settled_at<=t);
        const plan = new Set((writer ?? (page==="publication" ? last : null))?.plan.map(p=>p.item));
        const count = state=>counts.get(state) || 0;
        const supported = rows.length-count("Unsupported"), published = count("Published"), unknown = count("unavailable");
        const failures = rows.filter(b=>{
            const a = b.attempts.find(a=>a.id===factAt(b,t)?.attempt);
            return states.get(b.id)==="Failed" && (live ? byId.get(b.id)?.attention!==false :
                !(a?.acknowledge && a.acknowledge.acted_at!=null && a.acknowledge.acted_at<=t));
        });
        const held = !page || release || build ? blockers(t,key) : [];
        const dispatch = Object.values(snapshot.dispatch_changes).filter(d=>d.changed_at==null || d.changed_at<=t).at(-1);
        const paused = dispatch?.paused ? "Dispatch paused since "+when(dispatch.changed_at)+" by "+(dispatch.changed_by || "unavailable") : "";
        const dispatchLabel = paused || "Dispatch enabled";
        let title = page ? key : "Wave running", rest = published+" of "+supported+" published";
        if (!page) {
            if (failures.length) { title=failures.length+(failures.length===1 ? " build failed and needs attention" : " builds failed and need attention"); }
            else if (paused) { title=paused; }
            else if (supported===published) { title="All "+supported+" builds published"; rest="nothing to do"; }
            if (held.length) {
                const [id,n] = held[0], left = rows.filter(b=>b.release===id && !["Published","Unsupported"].includes(states.get(b.id))).length;
                rest+=" · "+n.length+" builds wait on "+id.replace("/"," ")+" ("+left+" targets left)";
            }
            fields(el("operating"),[linkFact("Writer "+(writer ? "№"+writer.number : "idle")+" · next "+rows.filter(b=>states.get(b.id)==="To publish" && !plan.has(b.id)).length,url("publication")),
                (live ? snapshot.slots.length : bars.filter(b=>b.start<=t && (b.end==null || b.end>t)).length)+"/"+cap+" slots",linkFact(dispatchLabel,url("dispatch"))]);
            record(section(el("content"),"dispatch-state","Dispatch"),[["Dispatch state",dispatchLabel],["Changes",linkFact("Dispatch history",url("dispatch"))]]);
        } else if (release) {
            const n = held[0]?.[1].length || 0;
            rest+=" · holds up "+n+" builds";
            record(section(el("content"),"release-record","Release record"),[["Tag","v"+release.id.split("/")[1]],["Commit",release.commit],
                ["Admitted",when(release.admitted_at,t)],["Admitted by",release.admitted_at>t ? "—" : release.admitted_by || "unavailable"]]);
        } else if (page==="build" && build) {
            const item = byId.get(key), state = recordedState(current);
            title = build.release.replace("/"," ")+" · "+build.target;
            rest = state;
            if (live && item && (!revision || item.revision===revision) && state!=="Published") { rest+=" · "+explain(item); }
            else if (current?.blocker) { rest+=" · waits on "+current.blocker; }
            else if (state==="Published") { rest+=" at "+when(current.at); }
            else if (state==="Building" && attempt) { rest+=" · "+duration(t-attempt.dispatched_at); }
            if (writer && plan.has(key)) { rest+=" · in publication №"+writer.number; }
            attemptActions(el("build-actions"),build,t);
            const dispatched = attempt && build.changes.findIndex(c=>c.attempt===attempt.id && c.state==="processing");
            const queue = state==="Queued" ? current : dispatched>0 ? build.changes[dispatched-1] : null;
            const timings = [["Admitted",releaseRows.get(build.release)?.admitted_at],["Queued",recordedState(queue)==="Queued" ? queue.at : null],
                ["Dispatched",attempt?.dispatched_at],["Claimed",attempt?.claimed_at],["Finished",attempt?.completed_at],
                ["Published",build.changes.findLast(c=>recordedState(c)==="Published" && c.at<=t)?.at]];
            const beforeHistory = !current && !(t<build.enrolled_at);
            const facts = timings.map(([label,at])=>{
                const unknown = beforeHistory || label==="Admitted" || (label==="Queued" && attempt);
                const full = when(at,t,unknown ? "unavailable" : "—");
                const value = at!=null && at<=t ? new Date(at*1000).toISOString().slice(11,19)+" UTC" : full;
                return [label,value,full];
            });
            const past = build.attempts.findLast(a=>a.outcome==="built" && a.completed_at<=t);
            const previous = live ? (snapshot.last_build_seconds?.[parts[0]+"/"+build.target] ?? currentBuild?.previous_seconds) : past?.claimed_at ? past.completed_at-past.claimed_at : null;
            facts.push(["Last successful",previous==null ? (beforeHistory ? "unavailable" : "—") : duration(previous)]);
            syncRows(el("tl-counts"),facts,([label])=>label,([label])=>container("span",element("span",label+" "),element("b")),(node,[label,value,full])=>{
                writeText(node.lastChild,value);
                node.title=label+" "+(full ?? value);
            });
        } else if (page==="publication") {
            title = writer ? "Publishing №"+writer.number : "Writer idle";
            rest = last ? "Last publication №"+last.number+" · "+when(last.settled_at) : "No settled publication";
            const changes = [...writerChanges.values()].filter(c=>c.at<=t).sort((a,b)=>a.id-b.id);
            table(section(el("content"),"writer-history","Writer history"),["Time","Operation","State","Reason"],changes,c=>c.id,c=>[
                when(c.at),readable(c.kind)+" №"+c.number,readable(c.state),c.reason || "—"]);
            const selected = writer || last;
            record(section(el("content"),"publication-record","Publication record"),[["Publication",selected?.number],["State",writer ?
                (writer.claimed_at && writer.claimed_at<=t ? "Running" : "Awaiting runner") : "Idle"],["Commit",last?.commit],
                ["GitHub run",selected?.run ? linkFact("Run log",selected.run) : "—"],["Next",rows.filter(b=>states.get(b.id)==="To publish" && !plan.has(b.id)).length]]);
        }
        if (page!=="build" && page!=="publication") {
            if (count("Unsupported")) { rest+=" · "+count("Unsupported")+" unsupported"; }
            syncRows(el("tl-counts"),[...pipeline,"Unsupported"],identity,
                ()=>container("button",element("i"),element("span"),element("b")),(node,state)=>{
                    node.hidden=state==="unavailable" && !unknown;
                    attribute(node.firstChild,"data-state",state);
                    writeText(node.children[1],state);
                    writeText(node.lastChild,count(state));
                    attribute(node,"aria-pressed",filter===state);
                    node.onclick = ()=>{ filter=filter===state ? "" : state; save({filter}); dirty=true; paint(); };
                });
        }
        if (unknown) {
            const first = rows.filter(b=>!factAt(b,t)).map(b=>b.changes[0]?.at).filter(Number.isFinite);
            rest+=" · "+unknown+" unknown (no history before "+when(first.length ? Math.min(...first) : null)+")";
        }
        writeText(el("page-title"),title);
        writeText(el("headline-rest"),rest);
        el("headline-rest").title=rest;
        el("page-title").title=title;
        if (page!=="publication") {
            const issues = page==="build" ? (build && ["Failed","Blocked"].includes(states.get(key)) ? [build] : []) : failures;
            syncRows(el("attention").lastChild,issues.length ? issues : [null],b=>b?.id || "empty",()=>container("div",element("div"),element("div")),(row,b)=>{
                const c = b && factAt(b,t);
                const detail = b ? [buildFact(b.id),c.reason || states.get(b.id)] : [page==="build" ? "No failure." : "Nothing needs attention."];
                if (c?.blocker) { detail.push(buildFact(c.blocker,"Blocked by "+c.blocker)); }
                fields(row.firstChild,detail);
                if (!page && b) { attemptActions(row.lastChild,b,t); }
            });
            let relations = [];
            if (!page) {
                relations = held.map(([id,n])=>linkFact(id.replace("/"," ")+" · holds up "+n.length+" builds",url("release",...id.split("/"))));
            } else if (page==="repository") {
                for (const [repo,d] of Object.entries(snapshot.declarations)) {
                    for (const dep of d.declaration?.depends_on || []) {
                        const producer = snapshot.packages[dep.package];
                        if (repo===key || producer===key) {
                            const peer = repo===key ? producer : repo;
                            relations.push(linkFact((repo===key ? "↑ " : "↓ ")+(peer || dep.package)+" · "+dep.version,url("repository",peer || dep.package)));
                        }
                    }
                }
            } else {
                const own = build ? [build] : rows.filter(b=>b.release===key), ids = new Set(own.map(b=>b.id));
                const up = new Set(own.flatMap(b=>producersAt(b,t).map(d=>d.producer)));
                if (build && attempt) {
                    for (const d of attempt.bound.filter(d=>d.direct)) { up.add(d.producer); }
                }
                const down = rows.filter(b=>producersAt(b,t).some(d=>ids.has(d.producer)));
                if (build) {
                    const holding = new Set(held[0]?.[1] || []);
                    const outgoing = new Set([...holding,...down.map(b=>b.id)]);
                    relations=[...Array.from(up,id=>buildFact(id,(attempt ? "Built with " : "Waits on ")+id)),
                        ...Array.from(outgoing,id=>buildFact(id,(holding.has(id) ? "Holds up " : "Downstream ")+id))];
                    writeText(el("relations-title"),"Relations · holds up "+holding.size+" builds");
                } else {
                    for (const [prefix,keys] of [["↑",up],["↓",down.map(b=>b.id)]]) {
                        const releases = new Set(Array.from(keys,id=>id.split("/").slice(0,2).join("/")));
                        relations.push(...Array.from(releases,id=>linkFact(prefix+" "+id,url("release",...id.split("/")))));
                    }
                }
            }
            fields(el("relation-list"),relations.length ? relations : [page ? "None recorded." : "No builds held up."]);
        }
        return plan;
    }
    function paintStates(t) {
        dirty = false;
        lastDraw = t;
        if (document.activeElement !== el("tl-time")) {
            el("tl-time").value = localDate(t);
        }
        writeText(el("tl-play"),playing ? "Ⅱ" : "▶");
        attribute(el("tl-play"),"aria-label",playing ? "Pause" : "Run");
        el("tl-live").hidden = !live;
        el("tl-speed").hidden = live;
        attribute(el("tl-live"),"aria-pressed",String(live));
        const states = new Map(rows.map((b) => [b.id, stateAt(b, t)])),
            counts = new Map();
        for (const value of states.values()) {
            counts.set(value, (counts.get(value) || 0) + 1);
        }
        const plan = pageFacts(t,states,counts);
        for (const g of gridRows) {
            const dist = distribution(g.builds,states);
            g.counts = dist;
            const flags = (dist.Failed ? " ✕"+dist.Failed : "")+(dist.Blocked ? " ⊘"+dist.Blocked : "");
            writeText(g.count,(dist.Published || 0)+"/"+(g.builds.length-(dist.Unsupported || 0))+flags);
            g.count.title = (dist.Failed || 0)+" failed · "+(dist.Blocked || 0)+" blocked";
            if (g.bar) {
                g.bar.classList.toggle("in-plan",scope==="publication" && g.builds.some(b=>plan.has(b.id)));
                syncRows(g.bar,pipeline.filter(s=>dist[s]),identity,createTag("i"),(seg,state)=>{
                    attribute(seg,"data-state",state);
                    seg.style.flexGrow=dist[state];
                    seg.classList.toggle("faded",Boolean(filter && filter!==state));
                });
            }
        }
        for (const {link,b} of matrixCells) {
            const state = states.get(b.id);
            attribute(link,"data-state",state);
            writeText(link,state==="Unsupported" ? "–" : "");
            link.classList.toggle("faded",Boolean(filter && state!==filter));
            link.classList.toggle("in-plan",plan.has(b.id));
            attribute(link,"aria-label",b.id+" · "+state);
        }
        for (const { g, stateBar } of graphNodes) {
            const dist = distribution(g.builds,states);
            let start = 0;
            syncRows(stateBar,Object.entries(dist),([s])=>s,()=>svg("rect",{y:0,height:5}),(rect,[s,n])=>{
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
            selectCell(cell.b);
        }
    }
    function structure(keepOrder=false) {
        groupRows();
        if (!el("graph-panel").hidden) { drawGraph(); } else { graphNodes=[]; graphEdges=[]; }
        drawMatrix(keepOrder);
        drawTime();
        if (!el("lanes-panel").hidden) { drawLanes(); } else { laneLabels=[]; }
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
        if (!el("lanes-panel").hidden) { drawLanes(); } else { laneLabels=[]; }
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
        const next = dir>0 ? visible.find(t=>t>cursor) : visible.findLast(t=>t<cursor);
        if (dir>0 && next==null && right>=upper) { modeLive(); }
        else { seek(next ?? (dir>0 ? right : left)); }
    }
    function frame(stamp) {
        if (playing) {
            cursor = Math.min(right, cursor + ((stamp - previous) * Number(el("tl-speed").value)) / 1000);
            if (cursor >= right || Math.floor(stamp / 1000) !== Math.floor(previous / 1000)) {
                save({ t: Math.floor(cursor) });
            }
            previous = stamp;
            if (cursor>=upper) { modeLive(); } else if (cursor>=right) { stop(); }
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
    function scrub(host,e) {
        const ratio = point(host,e).x/host.viewBox.baseVal.width;
        if (ratio>=0.995 && right>=upper) { modeLive(); } else { seek(left+ratio*(right-left)); }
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
        el("tl-speed").onchange = ({target})=>{
            if (target.value==="live") { target.value=speed; modeLive(); }
            else {
                speed=target.value;
                try { sessionStorage.setItem("speed/"+scope,speed); } catch { /* optional storage */ }
            }
        };
        el("graph-panel").ontoggle = ()=>{ if (recording && el("graph-panel").open) { structure(); } };
        el("tl-first").onclick = () => seek(left);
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
                    scrub: !isGraph && !e.shiftKey,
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
                        if (isGraph) {
                            const scale = host.getScreenCTM().a;
                            graph.x = origin.g.x + dx / scale;
                            graph.y = origin.g.y + dy / scale;
                            storeGraph();
                        } else if (origin.scrub) {
                            scrub(host,e);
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
                    scrub(host,e);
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
                    End: modeLive,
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
                reserveHeight(el("measures"));
                reserveHeight(el("tl-play").parentElement);
            }
        }).observe(el("timeline"));
    }
    function loadHistory(history) {
        buildRows = mapRows(history.builds);
        releaseRows = mapRows([...Object.values(snapshot.timeline_releases), ...history.releases]);
        publications = mapRows(history.publications);
        writerChanges = mapRows(history.writer_changes || []);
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

        for (const edit of Object.values(delta.items || {})) {
            if (edit.timeline) {
                const b = {...edit.timeline,changes:buildRows.get(edit.timeline.id)?.changes || []};
                buildRows.set(b.id, b);
                scopeParents.set(b.id, new Set(b.parents));
            }
        }
        for (const [id,changes] of Object.entries(delta.timeline_changes || {})) {
            const b = buildRows.get(id);
            if (b) { const last = b.changes.at(-1)?.id || 0; b.changes.push(...Object.values(changes).filter(c=>c.id>last).sort((a,b)=>a.id-b.id)); }
        }
        for (const [field, map] of [
            ["timeline_releases", releaseRows],
            ["timeline_publications", publications],
            ["timeline_writer_changes", writerChanges],
            ["timeline_slots", other],
        ]) {
            for (const row of Object.values(delta[field] || {})) {
                map.set(row.id, row);
            }
        }
    }
    function merge(delta, initial) {
        if (scope && initial) {
            recording = false;
            buffered = [];
            fetchHistory(++serial,windowValue);
        } else if (scope && !recording) {
            buffered.push(delta);
        } else if (
            scope &&
            (initial || delta.version > baseline) &&
            (delta.declarations || Object.keys(delta).some((k) => k.startsWith("timeline_")) ||
                Object.values(delta.items || {}).some((row) => row.timeline))
        ) {
            const full = left <= lower && right >= upper;
            const followFirstBuild = !rows.length && !parameter("t");
            applyPatch(delta);
            collapsed = new Set([...releaseRows.values()].map(r=>r.repository).filter(repo=>!expanded.has(repo)));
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
        expanded.clear();
        for (const repo of (parameter("expanded") || "").split(",").filter(Boolean)) { expanded.add(repo); }
        if (!parameter("expanded") && (scope==="publication" || !windowed())) {
            for (const r of releases) { expanded.add(r.repository); }
        }
        collapsed = new Set([...releaseRows.values()].map(r=>r.repository).filter(repo=>!expanded.has(repo)));
        filter = parameter("filter") || "";
        speed = "1000";
        try { speed = sessionStorage.getItem("speed/"+scope) || speed; } catch { /* Session storage may be disabled. */ }
        el("tl-speed").value = ["1","10","100","1000","10000"].includes(speed) ? speed : "1000";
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
        const matrix = el("tl-matrix").parentElement;
        if (!matrix.style.height) {
            for (const body of [el("attention").lastChild,el("relation-list"),matrix,el("measures"),el("tl-play").parentElement]) {
                reserveHeight(body);
            }
            el("tl-graph").style.setProperty("--graph-height",el("tl-graph").viewBox.baseVal.height+"px");
        }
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
            el("tl-matrix").parentElement.style.height = "";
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
                if (!el("lanes-panel").hidden) { drawLanes(); }
                paint();
            }
        }
    }
    return { open, merge, tick, refresh() { if (recording) { dirty=true; paint(); } } };
})();
