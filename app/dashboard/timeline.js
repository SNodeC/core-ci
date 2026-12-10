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

    function seconds(value, reference) {
        const wall = Date.parse(value + "Z") / 1000;
        const candidate = wall + new Date(reference * 1000).getTimezoneOffset() * 60;
        const matches = t => Number.isFinite(t) && localDate(t) === new Date(wall * 1000).toISOString().slice(0,19);
        const local = Number.isFinite(wall) && matches(candidate) ? candidate : Date.parse(value) / 1000;
        return Number.isFinite(wall) && matches(local) ? local : NaN;
    }
    const when = (at, t=Infinity, missing="unavailable",format=clock) => at == null ? missing : at > t ? "—" : format(at);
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
    function acknowledged(change,t) {
        const ack = change?.acknowledgement;
        return Boolean(ack && (ack.acknowledged_at==null ? live : ack.acknowledged_at<=t));
    }
    function recordedState(change) {
        const state = change?.disposition || change?.state;
        return state==="publication failed" ? "Failed" : stages[state] || "unavailable";
    }
    function stateAt(b,t) {
        return recordedState(factAt(b,t));
    }
    const pipeline = ["Published","To publish","Building","Queued","Waiting","Blocked","Failed","Unsupported","unavailable"];
    const stateNames = ["Waiting","Queued","Building","To publish","Published","Failed","Blocked","Unsupported","unavailable"];
    const expanded = new Set();
    let filter = "", speed = "1000";
    let scope = "",
        windowValue = "",
        serial = 0,
        recording = false,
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
    let stateStart, lower = 0,
        upper = 0,
        left = 0,
        right = 1,
        cursor = 0,
        live = false,
        playing = false,
        previous = 0;
    let graph = { k: 1, x: 0, y: 0 },
        selection = null,
        hover = null,
        dragging = false;
    let matrixCells = [],
        graphNodes = [],
        graphEdges = [],
        dirty = true,
        lastDraw = null;
    const windowed = () => scope === "overview" || scope.startsWith("repository/");
    function bounds() {
        const all = new Set();
        const add = t=>{ if (Number.isFinite(t)) { all.add(t); } };
        releases.forEach(r=>add(r.admitted_at));
        for (const b of rows) {
            add(b.enrolled_at);
            add(rowStore.tables.wave_events.get(b.pending_event_id)?.at);
            for (const c of b.selections) { add(c.bound_at); }
            for (const c of b.changes) {
                add(c.at);
                add(c.acknowledgement?.acknowledged_at);
            }
            for (const a of b.attempts) {
                [a.dispatched_at,a.claimed_at,a.completed_at,a.retry?.acted_at,a.acknowledge?.acted_at].forEach(add);
                for (const id of a.waves) { add(rowStore.tables.wave_events.get(id).at); }
            }
            for (const o of b.outputs) {
                add(o.published_at);
                for (const c of o.changes) {
                    add(c.at);
                }
            }
        }
        const buildTimes = [...all].sort((a,b)=>a-b);
        const first = buildTimes[0] ?? asOf, last = active ? asOf : buildTimes.at(-1);
        const since = windowValue==="active" ? asOf-7*86400 : windowValue==="all" ? -Infinity : Number(windowValue);
        for (const p of publications.values()) {
            const overlaps = p.dispatched_at<=last && (p.completed_at ?? asOf)>=first;
            if ((scope==="overview" && overlaps) || p.plan.some(item=>scopeIds.has(item.item))) {
                [p.dispatched_at,p.claimed_at,p.completed_at,p.settled_at].forEach(add);
            }
        }
        for (const change of writerChanges.values()) {
            if ((scope==="overview" || scope==="publication") && (change.at>=since || (change.at>=first && change.at<=last))) {
                add(change.at);
            }
        }
        steps = [...all].sort((a,b)=>a-b);
        lower = steps[0] ?? asOf;
        upper = Math.max(lower,steps.at(-1) ?? asOf,active || live ? asOf : lower);
        const extend = at => {
            if (Number.isFinite(at)) {
                lower = Math.min(lower,at);
                upper = Math.max(upper,at);
            }
        };
        stateStart = Infinity;
        for (const build of buildRows.values()) {
            stateStart = Math.min(stateStart, build.changes[0]?.at ?? Infinity);
            if (windowed() && !scopeIds.has(build.id)) {
                extend(build.enrolled_at);
                for (const attempt of build.attempts) {
                    extend(attempt.dispatched_at);
                    extend(attempt.completed_at);
                }
                for (const change of build.changes) { extend(change.at); }
                for (const output of build.outputs) { extend(output.published_at); }
            }
        }
        if (windowed()) {
            for (const release of releaseRows.values()) { extend(release.admitted_at); }
            for (const event of rowStore.tables.wave_events.values()) { extend(event.at); }
            for (const job of other.values()) { extend(job.start); extend(job.end); }
            for (const job of publications.values()) { extend(job.dispatched_at); extend(job.completed_at); }
        }
    }
    let active = false;
    let scopeIds = new Set(),
        scopeParents = new Map();
    function index(opening=false) {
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
            const activeWindow=windowValue==="active", since=activeWindow ? asOf-7*86400 : Number(windowValue);
            const inScope = r=>scope==="overview" || scope==="publication" || scope==="repository/"+r.repository;
            for (const r of releaseRows.values()) {
                const include = windowValue==="all" || (activeWindow ? latest.get(r.repository)===r.id : r.admitted_at>=since);
                if (inScope(r) && include) { rootReleases.add(r.id); }
            }
            for (const b of buildRows.values()) {
                const release=releaseRows.get(b.release);
                const include=b.outputs.some(o=>o.published_at>=since) || (activeWindow ?
                    b.state!=="published" && b.state!=="unsupported" :
                    b.enrolled_at>=since || b.attempts.some(a=>(a.completed_at ?? a.dispatched_at)>=since));
                if (release && inScope(release) && include) { rootReleases.add(release.id); }
            }
        } else if (scope.startsWith("release/")) {
            rootReleases.add(scope.slice(8));
        }
        const roots = [...buildRows.values()]
            .filter((b) => rootReleases.has(b.release) || scope === "build/" + b.id)
            .map((b) => b.id);
        const downstream = roots=>{
            const ids = new Set(roots);
            for (const id of ids) {
                for (const child of children.get(id) || []) { ids.add(child); }
            }
            return ids;
        };
        scopeIds = downstream(roots);

        rows = [...scopeIds].map((id) => buildRows.get(id)).filter(Boolean);
        active = rows.some((b) => !terminal.has(b.state));
        const releaseIds = new Set([...rootReleases, ...rows.map((b) => b.release)]);
        releases = [...releaseIds]
            .map((key) => releaseRows.get(key))
            .filter(Boolean)
            .sort((a, b) => cmp(a.id, b.id));
        targets = [...new Set(rows.map((b) => b.target))].sort(cmp);
        bounds();
        const occupied = new Map(other);
        for (const build of buildRows.values()) {
            for (const attempt of build.attempts) {
                occupied.set(attempt.id,{id:attempt.id,start:attempt.dispatched_at,end:attempt.completed_at,kind:"build",
                    item:build.id,build:scopeIds.has(build.id) ? build : null,attempt});
            }
        }
        for (const publication of publications.values()) {
            occupied.set(publication.id,{id:publication.id,start:publication.dispatched_at,end:publication.completed_at,kind:"publish",publication});
        }
        bars = [...occupied.values()];
        bars.sort((a, b) => a.start - b.start || a.id - b.id);
        let waveRows = rows;
        if (opening && scope==="overview") {
            waveRows = buildRows.values();
        } else if (opening && scope.startsWith("repository/") && windowValue!=="all") {
            const own = [...buildRows.values()].filter(b=>scope==="repository/"+b.repo);
            waveRows = [...downstream(own.map(b=>b.id))].map(id=>buildRows.get(id));
        }
        return waveRows;
    }
    function groupRows() {
        const by=new Map(), links=new Map(), groupOf=new Map();
        for (const release of releases) {
            const folded=!expanded.has(release.repository);
            const key=folded ? release.repository : release.id;
            if (!by.has(key)) { by.set(key,{key,folded,builds:[],versions:0}); }
            by.get(key).versions++;
            groupOf.set(release.id,key);
        }
        for (const b of rows) {
            const key = groupOf.get(b.release),
                g = by.get(key);
            g.builds.push(b);
            for (const id of scopeParents.get(b.id) || []) {
                if (scopeIds.has(id)) {
                    const producer = buildRows.get(id),
                        from = groupOf.get(producer.release),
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
        edges = [...links.values()];
    }
    function producersAt(b, t) {
        const attempt = b.attempts.find(a=>a.id===factAt(b,t)?.attempt);
        const blocker = factAt(b,t)?.blocker;
        const choices = new Map();
        if (!attempt) {
            for (const c of b.selections) { if (c.bound_at<=t) { choices.set(c.prerequisite,c); } }
        }
        const selected = attempt ? attempt.bound.filter(d=>d.direct) : [...choices.values()].filter(c=>c.producer);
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
        const host = $("gsvg"),
            w = host.clientWidth || 800;
        const depth = new Map();
        // Collapse mutually dependent releases into the same column when no further node is ready.
        for (let d = 0; depth.size < groups.length; d++) {
            let layer = groups.filter((g) => !depth.has(g.key) && edges.every((e) => e.to !== g.key || depth.has(e.from)));
            if (!layer.length) {
                layer = groups.filter((g) => !depth.has(g.key));
            }
            for (const g of layer) {
                depth.set(g.key, d);
            }
        }
        const cols = Map.groupBy(groups,g=>depth.get(g.key)), pos = new Map();
        const incoming = Map.groupBy(edges, (edge) => edge.to);
        const h=host.clientHeight || 420, nw=Math.min(160,(w-40)/Math.max(3.4,cols.size+.4));
        attribute(host,"viewBox","0 0 "+w+" "+h);
        let scene = $("gview");
        if (!scene) {
            scene = svg("g",{id:"gview"});
            scene.append(svg("g"),svg("g"));
            host.append(scene);
        }
        graphNodes = [];
        graphEdges = [];
        for (const [i, col] of cols) {
            const x=i ? (w-nw-10)*i/Math.max(1,cols.size-1) : 10;
            const gap=Math.min(10,(h-col.length*30)/Math.max(1,col.length-1));
            const total=col.length*30+(col.length-1)*gap;
            col.forEach((g,j)=>pos.set(g.key,{x,y:(h-total)/2+j*(30+gap)}));
        }
        syncRows(scene.firstChild,edges,e=>JSON.stringify([e.from,e.to,e.pkg]),()=>{
            const group = svg("g");
            group.append(svg("path"),svg("text",{"text-anchor":"end",class:"elab"}));
            return group;
        },(group,edge)=>{
            const p = pos.get(edge.from), c = pos.get(edge.to), x = p.x+nw, y = p.y+15, y2 = c.y+15, m = (x+c.x)/2;
            const line = group.firstChild, label = group.lastChild, siblings = incoming.get(edge.to);
            attribute(line,"d","M"+x+","+y+" C"+m+","+y+" "+m+","+y2+" "+c.x+","+y2);
            attribute(label,"x",c.x-4);
            attribute(label,"y",y2+4+12*(siblings.indexOf(edge)-(siblings.length-1)/2));
            graphEdges.push({edge,group,line,label});
        });
        syncRows(scene.lastChild,groups,g=>g.key,g=>{
            const fold = g.folded;
            const node = svg(fold ? "g" : "a",fold ? {role:"button",tabindex:0} : {href:url("release",...g.key.split("/"))});
            attribute(node,"class","node");
            node.append(svg("rect",{height:30,rx:4,fill:"var(--bg)"}),
                svg("text",{x:8,y:13}),svg("text",{class:"fl",y:13,"text-anchor":"end"}),svg("g",{transform:"translate(8 19)"}));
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
            attribute(node.firstChild,"width",nw);
            attribute(node.children[2],"x",nw-6);
            writeText(node.children[1],g.folded ? repositoryName(g.key)+" · "+g.versions+(g.versions===1 ? " version" : " versions") : g.key.replace("/"," "));
            graphNodes.push({g,stateBar:node.lastChild});
        });
        transform();
        trace(hover);
    }
    function transform() {
        $("gview")?.setAttribute("transform", "translate(" + graph.x + " " + graph.y + ") scale(" + graph.k + ")");
    }
    function toggle(repo) {
        if (expanded.has(repo)) { expanded.delete(repo); }
        else { expanded.add(repo); }
        save({ expanded: [...expanded].join(",") || "none" });
        structure();
        reserveHeight($("tl-matrix").parentElement);
    }
    function cellDetail(b, t) {
        const r = releaseRows.get(b.release), change = factAt(b,t);
        const stamp = (at,atCursor,missing) => when(at,atCursor,missing,fullClock);
        const lines = [b.id+" · "+stateAt(b,t),
            "Admitted "+stamp(r?.admitted_at,t)+" · "+(r?.admitted_at>t ? "—" : r?.admitted_by ?? "unavailable")+" · enrolled "+stamp(b.enrolled_at,t)];
        if (!change) { lines.push("state not recorded before "+stamp(b.changes[0]?.at)); }
        if (change?.blocker) { lines.push("Waits on "+change.blocker); }
        if (change?.reason) { lines.push(change.reason); }
        if (acknowledged(change,t)) {
            const ack = change.acknowledgement;
            lines.push("Acknowledged · "+stamp(ack.acknowledged_at)+" · "+(ack.acknowledged_by ?? "unavailable"));
        }
        for (const a of b.attempts.filter(a=>a.dispatched_at<=t)) {
            const outcome = a.completed_at!=null && a.completed_at<=t ? a.outcome : "Building";
            lines.push("r"+a.revision+" #"+a.number+" · "+outcome+" · dispatch "+stamp(a.dispatched_at)+
                " · claim "+stamp(a.claimed_at,t,"—")+" · finish "+stamp(a.completed_at,t,"—"));
            for (const name of ["retry","acknowledge"]) {
                const action = a[name];
                if (action && (action.acted_at==null || action.acted_at<=t)) {
                    lines.push(name+" · "+stamp(action.acted_at)+" · "+(action.acted_by ?? "unavailable"));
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
                lines.push("Producer " + p.id + " · " + stateAt(p, t) + " · publication " + stamp(at,t,stateAt(p,t)==="unavailable" ? "unavailable" : "—"));
            }
        }
        return lines.join("\n");
    }
    function selectCell(cell,event) {
        const {b,link}=cell, tip=$("tip");
        selection=b.id;
        const ids=new Set(producersAt(b,cursor).map(d=>d.producer));
        for (const entry of matrixCells) {
            entry.link.classList.toggle("selected",entry.b.id===b.id);
            entry.link.classList.toggle("producer",ids.has(entry.b.id));
        }
        if (event || (!tip.hidden && (link.matches(":hover") || link===document.activeElement))) {
            const lines=cellDetail(b,cursor).split("\n");
            tip.replaceChildren(element("b",lines.shift()),element("br"),element("span",lines.join("\n")),element("br"),element("small","click: build page"));
            if (event) { showTip(link,event); }
        }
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
    function breakdown(label,counts,event) {
        const tip = $("tip"), total = Object.values(counts).reduce((a,b)=>a+b,0);
        const title=element("b",label.textContent.replace(/^[▾▸]/,"").trim()), values=element("div",undefined,"sumtip num");
        for (const state of pipeline.filter(s=>counts[s] || s==="Unsupported")) {
            const n=counts[state] || 0, swatch=element("i");
            swatch.style.backgroundColor=colors[state];
            const name=container("span",swatch,state);
            values.append(name,element("span",n,"r"),element("span",(total ? Math.round(100*n/total) : 0)+" %","r"));
        }
        tip.replaceChildren(title," · "+total+" builds",values);
        showTip(label,event);
    }
    function showTip(label,event) {
        const tip=$("tip"), box=label.getBoundingClientRect();
        tip.hidden=false;
        tip.style.left=Math.max(0,Math.min((event?.clientX || box.left)+14,innerWidth-350))+"px";
        tip.style.top=Math.max(0,Math.min((event?.clientY || box.bottom)+14,innerHeight-tip.offsetHeight))+"px";
    }
    function drawMatrix(keepOrder) {
        matrixCells = [];
        gridRows = [];
        const table = $("tl-matrix"), byRelease = Map.groupBy(rows,b=>b.release);
        const chain = scope.startsWith("build/");
        const platforms = Map.groupBy(targets,target=>{
            const platform=snapshot.platforms[target];
            return chain ? target : ({raspberrypios:"RPi",rocky:"Rocky"})[platform?.distribution] || platform?.distribution_label || platform?.distribution || target;
        });
        const ordered = [...platforms.values()].flat();
        const header = $("ghead").firstChild || $("ghead").appendChild(element("div",undefined,"groups"));
        header.style.gridTemplateColumns = chain ? "120px" : "repeat("+Math.max(1,ordered.length)+",14px)";
        syncRows(header,[...platforms],([name])=>name,createTag("span"),(cell,[name,entries])=>{
            writeText(cell,name);
            cell.style.gridColumn = "span "+entries.length;
            cell.title = entries.join("\n");
        });
        writeText($("scope-label"),chain ? "Release (this target)" : "Repository · release");
        $("scope-label").hidden = windowed();
        writeText($("gcount"),chain ? "State" : "Published");
        table.style.width = Math.max(924,284+ordered.length*16)+"px";
        const entries = [];
        const repositories = Map.groupBy(releases,r=>r.repository);
        if (windowed() && ["active","all"].includes(windowValue)) {
            for (const repo of Object.keys(snapshot.declarations).sort(cmp)) {
                if ((scope==="overview" || scope==="repository/"+repo) && !repositories.has(repo)) { repositories.set(repo,[]); }
            }
        }
        for (const [repo,versions] of repositories) {
            const children = versions.sort((a,b)=>cmp(b.id,a.id)).map(r=>({key:r.id,builds:byRelease.get(r.id) || [],repo}));
            if (!chain) {
                entries.push({key:repo,versionCount:versions.length,
                    builds:children.flatMap(r=>r.builds),repo,summary:true});
            }
            if (chain || expanded.has(repo)) { entries.push(...children); }
        }
        syncRows(table.tBodies[0],entries,g=>g.key,createTag("tr"),(tr,g)=>{
            const builds = new Map(g.builds.map(b=>[b.target,b]));
            tr.className = g.summary ? "repo" : "rel";
            if (!tr.cells.length) {
                const name=tr.insertCell(), count=tr.insertCell(), data=tr.insertCell();
                name.className="name";
                count.className="prog";
                count.append(element("span",undefined,"num"));
                if (g.summary) {
                    const caret = button("",()=>toggle(g.repo),"caret fold");
                    name.append(caret,anchor("",url("repository",g.repo)),element("span"));
                    name.children[1].append(element("b",repositoryName(g.repo)));
                    name.lastChild.style.color="var(--mute)";
                    data.append(element("div",undefined,"pipe"));
                } else {
                    const label = anchor("",url("release",...g.key.split("/")));
                    label.append(repositoryName(g.repo)+" ",element("b",g.key.split("/")[1],"num"));
                    name.append(label);
                    data.append(element("div",undefined,"cells"));
                }
            }
            const [name,count,data]=tr.cells;
            g.count=count.firstChild;
            name.onmouseenter=name.querySelector("a").onfocus=e=>breakdown(name,g.counts || {},e);
            name.onmouseleave=name.querySelector("a").onblur=()=>{ $("tip").hidden=true; };
            if (g.summary) {
                const caret=name.firstChild;
                writeText(caret,expanded.has(g.repo) ? "▾" : "▸");
                attribute(caret,"aria-expanded",expanded.has(g.repo));
                attribute(caret,"aria-label","Expand or collapse "+g.repo);
                writeText(name.lastChild," · "+g.versionCount+(g.versionCount===1 ? " version" : " versions"));
                g.bar=data.firstChild;
            } else {
                syncRows(data.firstChild,ordered,target=>builds.get(target)?.id || target,target=>{
                    const b=builds.get(target);
                    return b ? anchor("",buildURL(b.id),"c tl-cell") : element("div",undefined,"c none");
                },(link,target)=>{
                    const b=builds.get(target);
                    if (b) {
                        const cell={link,b};
                        link.onmouseenter=link.onfocus=e=>selectCell(cell,e);
                        link.onmouseleave=link.onblur=()=>{ $("tip").hidden=true; };
                        matrixCells.push(cell);
                    } else { link.title="No item for this target"; }
                });
            }
            gridRows.push(g);
        },keepOrder);
    }
    const percent = (t) => (100 * (t - left)) / Math.max(1, right - left);
    function drawTime() {
        const axis = $("tsvg"),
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
            y = (n) => 30 - (26 * n) / Math.max(1, cap);
        let path = "M0 34 L0 " + y(count);
        for (const [t, change] of points.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
            path += " H" + x(t);
            count += change;
            path += " V" + y(count);
        }
        path += " H" + w + " V34 Z";
        attribute(axis,"viewBox", "0 0 " + w + " 34");
        const duration = Math.max(1, upper-lower);
        $("zoom-thumb").style.left = 100*(left-lower)/duration+"%";
        $("zoom-thumb").style.width = Math.min(100,100*(right-left)/duration)+"%";
        if (!axis.firstChild) {
            axis.append(svg("path",{fill:"var(--build)","fill-opacity":.25}),svg("g"),
                svg("g",{id:"history-start"}),svg("line",{id:"tcur",y1:0,y2:34,stroke:"var(--ink)","stroke-width":2}));
            $("history-start").append(svg("line",{y1:0,y2:34,stroke:"var(--mute)","stroke-dasharray":"2 2"}),
                svg("text",{y:12,"font-size":10,fill:"var(--mute)"},"Build-state history starts here"),
                svg("title",{},"Build-state history starts here"));
        }
        const marker=$("history-start");
        marker.style.display=stateStart>=left && stateStart<=right ? "" : "none";
        if (!marker.style.display) {
            const nearEnd=x(stateStart)>w/2;
            attribute(marker,"transform","translate("+Math.min(w-1,Math.max(1,x(stateStart)))+",0)");
            attribute(marker.children[1],"text-anchor",nearEnd ? "end" : "start");
            attribute(marker.children[1],"x",nearEnd ? -4 : 4);
        }
        attribute(axis.firstChild,"d",path);
        syncRows(axis.children[1],[...publications.values()].filter(p=>x(p.completed_at ?? asOf)>x(p.dispatched_at)),
            p=>p.id,()=>svg("rect",{y:31,height:3,fill:colors["To publish"]}),(rect,p)=>{
                attribute(rect,"x",x(p.dispatched_at));
                attribute(rect,"width",Math.max(1,x(p.completed_at ?? asOf)-x(p.dispatched_at)));
            });
    }
    function drawLanes() {
        const slots = Array.from({length:$("dl").hidden ? 0 : cap},()=>[]);
        for (const job of slots.length ? bars : []) {
            const slot = slots.find(jobs=>!jobs.length || jobs.at(-1).end!=null && jobs.at(-1).end<=job.start);
            if (slot) { slot.push(job); }
        }
        syncRows($("lanes"),slots,position,()=>{
            const lane=container("div",element("span",undefined,"job"),element("span",undefined,"lb"),element("span",undefined,"rem num"));
            lane.children[1].append(element("i"));
            return lane;
        },(lane,jobs)=>{ lane.jobs=jobs; });
    }
    function paint() {
        const axisCursor=$("tcur");
        if (axisCursor) {
            const x = (($("tsvg").viewBox.baseVal.width || 1) * percent(cursor)) / 100;
            attribute(axisCursor,"x1", x);
            attribute(axisCursor,"x2", x);
        }
        const t=Math.floor(cursor);
        if (lastDraw!==t || dirty) { paintStates(t); }
    }
    function attemptActions(host,b,t) {
        const item = byId.get(b.id), shown = b.attempts.find(a=>a.id===factAt(b,t)?.attempt);
        const revision = scope.startsWith("build/") && splitRoute()[4];
        const current = factAt(b,t);
        const names = stateAt(b,t)==="Blocked" ? ["acknowledge"] : ["retry","acknowledge"];
        syncRows(host,names,identity,createTag("button"),(node,name)=>{
            const enabled = live && current && current.id===b.changes.at(-1)?.id && item?.actions.includes(name) &&
                (!revision || Number(revision)===item.revision) && (name==="acknowledge" || shown?.number===item.attempt);
            writeText(node,name==="retry" ? "Retry" : "Acknowledge");
            node.className="mini-btn";
            node.disabled=!enabled;
            attribute(node,"aria-disabled",!enabled);
            node.title = enabled ? "" : "acts on the current "+(name==="retry" ? "attempt" : "state")+" — return to Live";
            node.onclick = ()=>{
                if (enabled) {
                    const subject = name==="acknowledge" ? {state_change:current.id} : {request:item.request,attempt:item.attempt};
                    action(name,{item:b.id,...subject});
                }
            };
        });
    }
    function attentionGroups(issues,t) {
        const groups = new Map(), open = new Set(issues);
        for (const item of issues) {
            let root = item, fact = factAt(root,t);
            const visited = new Set([root.id]);
            while (fact.reason==="prerequisite failed" && fact.blocker && !visited.has(fact.blocker)) {
                const producer = buildRows.get(fact.blocker), state = producer && factAt(producer,t);
                if (!state) { break; }
                root = producer;
                fact = state;
                visited.add(root.id);
            }
            const reason = fact.reason, subject = fact.cycleMembers ?? fact.blocking_subject;
            const failed = recordedState(fact)==="Failed";
            let label = failed ? root.id : reason;
            if (reason==="target missing") { label+=" · "+root.target; }
            else if (reason==="dependency lacks openwrt_register" && fact.blocker) { label+=" · "+fact.blocker.split("/")[0]; }
            else if (subject!=null) { label+=" · "+(Array.isArray(subject) ? subject.join(" / ") : subject); }
            else if (!failed) { label+=" · "+root.id; }
            if (!groups.has(label)) {
                const heading = failed && open.has(root) ? {key:root.id,item:root} : {key:"group/"+label,label,root:failed ? root : null};
                groups.set(label,[heading]);
            }
            if (!failed || item!==root) { groups.get(label).push({key:item.id,item,child:true}); }
        }
        for (const members of groups.values()) {
            members[0].members=members.flatMap(entry=>entry.item ? [entry.item] : []);
        }
        return [...groups.values()].flat();
    }
    const pageSelections = new Map();
    function attentionList(entries,t,page,states) {
        const route = location.hash.split("?")[0], list = $("attRows");
        if (!pageSelections.has(route)) { pageSelections.set(route,{pairs:new Map(),anchor:null}); }
        const selection = pageSelections.get(route), pairs = selection.pairs;
        const eligible = new Map();
        const revision = page==="build" && Number(splitRoute()[4]);
        for (const {item} of entries) {
            if (item && byId.get(item.id)?.actions.includes("acknowledge") && (!revision || item.revision===revision)) {
                eligible.set(item.id,item.changes.at(-1)?.id);
            }
        }
        if (live) {
            for (const id of pairs.keys()) { if (!eligible.has(id)) { pairs.delete(id); } }
            if (!eligible.has(selection.anchor)) { selection.anchor=null; }
        }
        function choose(ids,toggle,extend) {
            if (live && ids.length) {
                let targets=ids;
                if (extend && selection.anchor) {
                    const order=[...eligible.keys()], a=order.indexOf(selection.anchor), b=order.indexOf(ids.at(-1));
                    targets=order.slice(Math.min(a,b),Math.max(a,b)+1);
                }
                const remove=toggle && targets.every(id=>pairs.has(id));
                if (!toggle) { pairs.clear(); }
                for (const id of targets) {
                    if (remove) { pairs.delete(id); }
                    else if (!pairs.has(id)) { pairs.set(id,eligible.get(id)); }
                }
                if (!extend) { selection.anchor=ids[0]; }
                refreshChecks();
            }
        }
        function refreshChecks() {
            for (const box of list.querySelectorAll("input")) {
                const selected=box.items.filter(id=>pairs.has(id)).length;
                box.checked=selected>0 && selected===box.items.length;
                box.indeterminate=selected>0 && !box.checked;
                box.disabled=!live || !box.items.length;
                if (box.dataset.key==="item") { attribute(box.closest(".brow"),"aria-selected",box.checked); }
            }
            writeText($("ack-selected"),"Acknowledge selected ("+pairs.size+")");
            $("ack-selected").disabled=$("select-none").disabled=!live || !pairs.size;
            $("select-all").disabled=!live || !eligible.size;
        }
        $("select-all").onclick=()=>choose([...eligible.keys()],false,false);
        $("select-none").onclick=()=>{ pairs.clear(); selection.anchor=null; refreshChecks(); };
        $("ack-selected").onclick=()=>{
            if (live && pairs.size) {
                action("acknowledge",{items:[...pairs].map(([item,state_change])=>({item,state_change}))});
            }
        };
        list.onkeydown=e=>{
            if (live && (e.key==="Escape" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="a"))) {
                e.preventDefault();
                $(e.key==="Escape" ? "select-none" : "select-all").click();
            }
        };
        syncRows(list,entries,e=>e.key,()=>container("div",element("span",undefined,"checks"),element("span",undefined,"what"),element("span")),(row,e)=>{
            const b=e.item, group=e.members, ids=b ? [b.id] : (group || []).map(item=>item.id);
            row.className=b || group ? "brow fail" : "empty";
            const label=e.root ? buildFact(e.root.id,e.root.id+(acknowledged(factAt(e.root,t),t) ? " · acknowledged" : "")) : e.label;
            fields(row.children[1],b ? [buildFact(b.id,(e.child ? "↳ " : "")+b.id),factAt(b,t).reason || states.get(b.id)] : [label]);
            const checks=[];
            if (group) { checks.push(["group",group.map(item=>item.id)]); }
            if (b) { checks.push(["item",[b.id]]); }
            syncRows(row.firstChild,checks,check=>check[0],()=>element("input"),(box,[kind,items])=>{
                box.type="checkbox";
                box.items=items.filter(id=>eligible.has(id));
                attribute(box,"aria-label","Select "+(kind==="group" ? "group " : "")+(b?.id ?? e.label));
                box.onclick=event=>choose(box.items,!event.shiftKey,event.shiftKey);
            });
            row.onclick=event=>{
                if (!event.target.closest("a,button,input")) {
                    choose(ids.filter(id=>eligible.has(id)),event.ctrlKey || event.metaKey,event.shiftKey);
                    list.focus({preventScroll:true});
                }
            };
            if (!page && b) { attemptActions(row.lastChild,b,t); }
        });
        refreshChecks();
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
    function pageFacts(t,states,counts,occupants) {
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
        const restoring=occupants.some(b=>b.kind==="restore"), busy=occupants.length;
        const next=live ? [...byId.values()].filter(i=>i.stage==="built" && !publishing.has(i.id)).length :
            [...buildRows.values()].filter(b=>stateAt(b,t)==="To publish" && !(writer && plan.has(b.id))).length;
        const writerLabel=writer ? "Publishing №"+writer.number+" ("+plan.size+" builds)" : restoring ? "Restoring" : "Writer idle";
        writeText($("lsum"),busy+"/"+cap+" slots busy · "+writerLabel.toLowerCase()+" · next "+next);
        const count = state=>counts.get(state) || 0;
        const supported = rows.length-count("Unsupported"), published = count("Published"), unknown = count("unavailable");
        const issues = rows.filter(b=>["Failed","Blocked"].includes(states.get(b.id)) &&
            !acknowledged(factAt(b,t),t) && (!live || byId.get(b.id)?.attention!==false));
        const failures = issues.filter(b=>states.get(b.id)==="Failed");
        const held = !page || release || build ? blockers(t,key) : [];
        const dispatch = Object.values(snapshot.dispatch_changes).filter(d=>d.changed_at==null || d.changed_at<=t).at(-1);
        const dispatchSince=dispatch?.changed_at ? " since "+clock(dispatch.changed_at)+" by "+(dispatch.changed_by ?? "unavailable") : "";
        const paused = dispatch?.paused ? "Dispatch paused"+(dispatchSince || " since unavailable by "+(dispatch.changed_by ?? "unavailable")) : "";
        const dispatchLabel = paused || "Dispatch enabled";
        const allUnknown = unknown>0 && unknown===rows.length;
        let title = page ? key : "Wave running", rest = allUnknown ? "" : published+" of "+supported+" published";
        if (!page) {
            if (allUnknown) { title="Build state unknown"; }
            else if (failures.length) { title=failures.length+(failures.length===1 ? " build failed and needs attention" : " builds failed and need attention"); }
            else if (paused) { title=paused; }
            else if (supported===published) { title="All "+supported+" builds published"; rest="nothing to do"; }
            if (held.length) {
                const [id,n] = held[0], left = rows.filter(b=>b.release===id && !["Published","Unsupported"].includes(states.get(b.id))).length;
                rest+=" · "+n.length+" builds wait on "+id.replace("/"," ")+" ("+left+" targets left)";
            }
            writeText($("busy"),busy+"/"+cap);
            writeText($("writer-state"),writer ? "Publishing" : writerLabel+" · next");
            writeText($("writer-number"),writer ? "№"+writer.number : "");
            writeText($("next-label"),writer ? "· "+plan.size+" builds · next" : "");
            writeText($("next-size"),next);
            writeText($("dispatch-measure"),dispatchLabel);
            if (title==="Wave running") {
                title+=" · "+published+" of "+supported+" published";
                rest=held.length ? rest.slice(rest.indexOf(" · ")+3) : "nothing waits on a dependency";
            }
            writeText($("dsum"),paused || dispatchLabel+dispatchSince);
            $("dispatch-measure").title=$("dsum").title=when(dispatch?.changed_at,t,"unavailable",fullClock);
            record(section($("dbody"),"dispatch-state"),[["Dispatch",{...linkFact($("dsum").textContent+" · history",url("dispatch")),title:$("dsum").title}],
                ["Daemon",{text:"core-ci "+snapshot.daemon_version+" · online since "+clock(snapshot.daemon_started_at),title:fullClock(snapshot.daemon_started_at)}],["Slots",cap]]);
            if ($("dd").open) {
                const waves = [...pageHistory.waveEvents.values()].filter(event=>event.at<=t);
                table(section($("dbody"),"wave-history","Waves"),["Started","Cause"],waves,event=>event.id,event=>[
                    timeFact(event.at),event.label]);
            }
        } else if (release) {
            const n = held[0]?.[1].length || 0;
            rest+=" · holds up "+n+" builds";
            record(section($("dbody"),"release-record","Release record"),[["Tag","v"+release.id.split("/")[1]],["Commit",release.commit],
                ["Admitted",when(release.admitted_at,t,"unavailable",timeFact)],["Admitted by",release.admitted_at>t ? "—" : release.admitted_by || "unavailable"]]);
        } else if (page==="build" && build) {
            const item = byId.get(key), state = recordedState(current);
            title = buildLabel(build.id);
            rest = state+(acknowledged(current,t) ? " · acknowledged" : "");
            if (live && item && (!revision || item.revision===revision) && state!=="Published") { rest+=" · "+explain(item); }
            else if (current?.blocker) { rest+=" · waits on "+current.blocker; }
            else if (state==="Published") { rest+=" at "+when(current.at); }
            else if (state==="Building" && attempt) { rest+=" · "+duration(t-attempt.dispatched_at); }
            if (writer && plan.has(key)) { rest+=" · in publication №"+writer.number; }
            attemptActions($("build-actions"),build,t);
            const dispatched = attempt && build.changes.findIndex(c=>c.attempt===attempt.id && c.state==="processing");
            const queue = state==="Queued" ? current : dispatched>0 ? build.changes[dispatched-1] : null;
            const beforeHistory = !current && !(t<build.enrolled_at);
            const stamp = (at,legacy=false)=>when(at,t,beforeHistory || legacy ? "unavailable" : "—",timeFact);
            const past = build.attempts.findLast(a=>a.outcome==="built" && a.completed_at<=t);
            const previous = live ? (snapshot.last_build_seconds?.[parts[0]+"/"+build.target]) : past?.claimed_at ? past.completed_at-past.claimed_at : null;
            syncRows($("tl-counts"),[["Admitted",stamp(releaseRows.get(build.release)?.admitted_at,true)],["Queued",stamp(recordedState(queue)==="Queued" ? queue.at : null,Boolean(attempt))],
                ["Dispatched",stamp(attempt?.dispatched_at)],["Claimed",stamp(attempt?.claimed_at)],["Finished",stamp(attempt?.completed_at)],
                ["Published",stamp(build.changes.findLast(c=>recordedState(c)==="Published" && c.at<=t)?.at)],
                ["Last successful",previous==null ? (beforeHistory ? "unavailable" : "—") : duration(previous)]],([label])=>label,([label])=>container("span",element("span",label),element("b",undefined,"num")),(node,[label,value])=>{
                node.className="tl";
                writeText(node.lastChild,value.text ?? value);
                node.title=label+" "+(value.title ?? value);
            });
        } else if (page==="publication") {
            title = writer ? "Publishing №"+writer.number : "Writer idle";
            rest = last ? "Last publication №"+last.number+" · "+when(last.settled_at) : "No settled publication";
            const changes = [...writerChanges.values()].filter(c=>c.at<=t).sort((a,b)=>a.id-b.id);
            table(section($("dbody"),"writer-history","Writer history"),["Time","Operation","State","Reason"],changes,c=>c.id,c=>[
                timeFact(c.at),readable(c.kind)+" №"+c.number,readable(c.state),c.reason || "—"]);
            const selected = writer || last;
            record(section($("dbody"),"publication-record","Publication record"),[["Publication",selected?.number],["State",writer ?
                (writer.claimed_at && writer.claimed_at<=t ? "Running" : "Awaiting runner") : "Idle"],["Commit",last?.commit],
                ["GitHub run",selected?.run ? linkFact("Run log",selected.run) : "—"],["Next",rows.filter(b=>states.get(b.id)==="To publish" && !plan.has(b.id)).length]]);
        }
        if (page!=="build" && page!=="publication") {
            if (count("Unsupported")) { rest+=" · "+count("Unsupported")+" unsupported"; }
            syncRows($("tl-counts"),pipeline,identity,
                ()=>container("button",element("span"),element("span"),element("b",undefined,"num")),(node,state)=>{
                    node.className = "k"+(filter===state ? " on" : "");
                    node.dataset.filter=stateNames.indexOf(state);
                    node.firstChild.className="dot d"+stateNames.indexOf(state);
                    writeText(node.firstChild,state==="Unsupported" ? "–" : "");
                    node.title=state==="Unsupported" ? "Tag outside the declaration's releases range" : "Show only "+state.toLowerCase()+" builds in the grid";
                    node.hidden=state==="unavailable" && !unknown;
                    writeText(node.children[1],state);
                    writeText(node.lastChild,count(state));
                    attribute(node,"aria-pressed",filter===state);
                    node.onclick = ()=>{ filter=filter===state ? "" : state; save({filter}); dirty=true; paint(); };
                });
        }
        let restTime=page==="publication" ? last?.settled_at : build && states.get(build.id)==="Published" ? current?.at : null;
        if (unknown) {
            const first = rows.filter(b=>!factAt(b,t)).map(b=>b.changes[0]?.at).filter(Number.isFinite);
            restTime=first.length ? Math.min(...first) : null;
            rest+=(rest ? " · " : "")+unknown+" unknown (no history before "+when(restTime)+")";
        }
        writeText($("hlText"),title);
        $("hl").className = "hl "+(failures.length ? "act" : (build ? states.get(build.id)==="Published" : supported===published) ? "ok" : "run");
        writeText($("hlRest"),rest ? "· "+rest : "");
        $("hlRest").title=restTime!=null ? rest.replace(clock(restTime),fullClock(restTime)) : rest;
        $("hlText").title=title===paused && dispatch.changed_at!=null ? title.replace(clock(dispatch.changed_at),fullClock(dispatch.changed_at)) : title;
        if (page!=="publication") {
            const entries = attentionGroups(page==="build" ? issues.filter(b=>b===build) : issues,t);
            if (!entries.length) { entries.push({key:"empty",label:page==="build" ? "No failure." : "Nothing needs attention."}); }
            attentionList(entries,t,page,states);
            let relations = [];
            if (!page) {
                relations = held.map(([id,waiting])=>{
                    const builds=rows.filter(b=>b.release===id && states.get(b.id)!=="Unsupported");
                    const done=builds.filter(b=>states.get(b.id)==="Published").length;
                    return {...linkFact(id.replace("/"," "),url("release",...id.split("/"))),detail:" · "+(builds.length-done)+" of "+builds.length+
                        " targets not published · holds up ",held:waiting.length,count:done+"/"+builds.length+" published"};
                });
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
                    relations=Array.from(up,id=>buildFact(id,(attempt ? "↑ built with " : "↑ waits on ")+id));
                    if (!up.size) { relations.push({text:"↑ no dependencies"}); }
                    relations.push({text:"↓ holds up ",held:holding.size,after:" of "+outgoing.size+" downstream builds",
                        links:[...outgoing].map(id=>buildFact(id))});
                    writeText($("relTitle"),"Relations");
                } else {
                    for (const [prefix,keys] of [["↑",up],["↓",down.map(b=>b.id)]]) {
                        const releases = new Set(Array.from(keys,id=>id.split("/").slice(0,2).join("/")));
                        relations.push(...Array.from(releases,id=>linkFact(prefix+" "+id,url("release",...id.split("/")))));
                    }
                }
            }
            syncRows($("relRows"),relations.length ? relations : [null],r=>r?.href || r?.text || "empty",
                r=>r ? container("div",element("span",undefined,"what"),element("span"),element("span",undefined,"num")) : element("div"),
                (node,r)=>{
                    node.className=r ? "brow" : "empty";
                    if (r) {
                        const pieces=[r,r.detail,r.held==null ? null : {number:r.held},r.after || (r.held==null ? "" : " builds")];
                        for (const [i,link] of (r.links || []).entries()) { pieces.push(i ? ", " : ": ",link); }
                        syncRows(node.firstChild,pieces.filter(Boolean),(v,i)=>v.href || i,
                            v=>v.href ? container("a",element("b")) : element(v.number!=null ? "b" : "span"),
                            (part,v)=>{
                                if (v.href) { attribute(part,"href",v.href); writeText(part.firstChild,v.text); }
                                else { part.className=v.number!=null ? "num" : ""; writeText(part,v.number ?? v.text ?? v); }
                            });
                        writeText(node.lastChild,r.count || "");
                    } else { writeText(node,page ? "None recorded." : "Nothing waits on a dependency."); }
                });
            writeText($("gsum"),allUnknown ? unknown+" unknown" : held.length ? held[0][0].replace("/"," ")+" gates "+held[0][1].length+" waiting builds; per-target readiness on every dependency" : "every dependency of the waiting builds is published");
        }
        return plan;
    }
    function paintStates(t) {
        dirty = false;
        lastDraw = t;
        if (document.activeElement !== $("tl-time")) {
            $("tl-time").value = localDate(t);
        }
        $("clock").title=fullClock(t);
        writeText($("clock").firstChild,clock(t)+(live ? " · live" : ""));
        writeText($("play"),playing ? "Pause" : "Run");
        attribute($("play"),"aria-label",playing ? "Pause" : "Run");
        $("liveTag").hidden = !live;
        $("speed").hidden = live;
        const states = new Map(rows.map((b) => [b.id, stateAt(b, t)])),
            counts = new Map();
        for (const value of states.values()) {
            counts.set(value, (counts.get(value) || 0) + 1);
        }
        const running=b=>b.start<=t && (b.end==null || b.end>t);
        const plan = pageFacts(t,states,counts,bars.filter(running));
        for (const g of gridRows) {
            const dist = distribution(g.builds,states);
            g.counts = dist;
            const accepted=g.builds.filter(b=>acknowledged(factAt(b,t),t)).length;
            const chain=scope.startsWith("build/");
            const progress = dist.unavailable===g.builds.length ? dist.unavailable+" unknown" :
                chain ? states.get(g.builds[0]?.id) : (dist.Published || 0)+"/"+(g.builds.length-(dist.Unsupported || 0));
            syncRows(g.count,[[progress,""],
                ...(!chain && dist.Failed ? [["✕"+dist.Failed,"flag"]] : []),...(!chain && dist.Blocked ? [["⊘"+dist.Blocked,"flag"]] : []),
                ...(accepted ? [["✓"+accepted,"flag"]] : [])],
                position,createTag("span"),(node,[value,cls])=>{ writeText(node,value); node.className=cls; });
            if (scope.startsWith("build/")) { g.count.closest("tr").classList.toggle("hot",g.builds.some(b=>scope==="build/"+b.id)); }
            g.count.title = (dist.Failed || 0)+" failed · "+(dist.Blocked || 0)+" blocked"+(accepted ? " · "+accepted+" acknowledged" : "");
            if (g.bar) {
                g.bar.classList.toggle("in-plan",scope==="publication" && g.builds.some(b=>plan.has(b.id)));
                syncRows(g.bar,pipeline.filter(s=>s!=="Unsupported" && dist[s]),identity,createTag("i"),(seg,state)=>{
                    attribute(seg,"data-state",state);
                    seg.style.flexGrow=dist[state];
                    seg.style.backgroundColor = ["Waiting","Blocked"].includes(state) ? "" : colors[state];
                    seg.classList.toggle("faded",Boolean(filter && filter!==state));
                });
            }
        }
        let selected;
        for (const cell of matrixCells) {
            const {link,b}=cell;
            if (b.id===selection) { selected=cell; }
            const state = states.get(b.id);
            if (link.dataset.state!==state) {
                link.classList.remove("s"+stateNames.indexOf(link.dataset.state));
                link.classList.add("s"+stateNames.indexOf(state));
                link.dataset.state=state;
            }
            const accepted = acknowledged(factAt(b,t),t);
            writeText(link,accepted ? "✓" : state==="Unsupported" ? "–" : "");
            link.classList.toggle("dim",Boolean(filter && state!==filter));
            link.classList.toggle("in-plan",plan.has(b.id));
            attribute(link,"aria-label",b.id+" · "+state+(accepted ? " · acknowledged" : ""));
        }
        for (const { g, stateBar } of graphNodes) {
            const dist = distribution(g.builds,states);
            const node=stateBar.parentNode;
            node.classList.toggle("failed",Boolean(dist.Failed));
            const summary = ["Failed","Blocked"].filter(s=>dist[s]).map(s=>dist[s]+" "+s.toLowerCase());
            const accepted = g.builds.filter(b=>acknowledged(factAt(b,t),t)).length;
            if (accepted) { summary.push(accepted+" acknowledged"); }
            writeText(node.children[2],summary.join(" · "));
            syncRows(stateBar,[["var(--rule)",72],["var(--done)",72*(dist.Published || 0)/Math.max(1,g.builds.length)]],
                position,()=>svg("rect",{height:5,rx:2}),(rect,[fill,width])=>{ attribute(rect,"fill",fill); attribute(rect,"width",width); });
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
            writeText(label,edge.pkg+" "+(t<stateStart ? edge.pairs.size+" unknown" : k+"/"+n));
            attribute(line,"class", "edge gate " + (n && n === k ? "open" : k ? "part" : "closed"));
        }
        for (const lane of $("lanes").children) {
            const job=lane.jobs.findLast(running), id=job?.build?.id || job?.item;
            const pub=job?.publication, href=id ? buildURL(id) : job?.kind==="publish" || job?.kind==="restore" ? url("publication") : "";
            const name=id ? buildLabel(id) : pub ? "Publication №"+pub.number+" · "+pub.plan.length+" builds" : job?.kind || "idle";
            lane.className="lane"+(!job ? " idle" : job.kind!=="build" ? " writer" : job.build ? "" : " other");
            lane.title=job ? name+" · "+fullClock(job.start) : name;
            fields(lane.firstChild,[{text:name,href,title:lane.title}]);
            const previous=id && snapshot.last_build_seconds[id.split("/")[0]+"/"+id.split("/")[2]];
            const expected=job?.end ?? (previous ? job.start+previous : null);
            lane.children[1].firstChild.style.width=(job && expected>job.start ? Math.min(100,100*(t-job.start)/(expected-job.start)) : 0)+"%";
            writeText(lane.lastChild,job ? expected==null ? "—" : duration(Math.max(0,expected-t)) : "");
        }
        if (selected) { selectCell(selected); }
    }
    function structure(keepOrder=false) {
        groupRows();
        if (!$("dg").hidden) { drawGraph(); } else { graphNodes=[]; graphEdges=[]; }
        drawMatrix(keepOrder);
        drawLanes();
        drawTime();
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
            cursor = Math.min(right, cursor + ((stamp - previous) * Number($("speed").value)) / 1000);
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
        upper = Math.max(upper, asOf);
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
    function timeUnderPointer(axis,e) {
        const fraction=Math.min(1,Math.max(0,point(axis,e).x/axis.viewBox.baseVal.width));
        return left+fraction*(right-left);
    }
    function scrub(axis,e) {
        const time=timeUnderPointer(axis,e);
        if (time>=right-.005*(right-left) && right>=upper) { modeLive(); } else { seek(time); }
    }
    function point(host,e) {
        return new DOMPoint(e.clientX,e.clientY).matrixTransform(host.getScreenCTM().inverse());
    }
    function bind() {
        mounted = true;
        attribute($("tl-time"),"aria-label","Cursor time ("+browserZone+")");
        attribute($("since-time"),"aria-label","Since ("+browserZone+")");
        const graphEl = $("gsvg"),
            axis = $("tsvg");
        $("liveTag").onclick = modeLive;
        $("speed").onchange = ({target})=>{
            if (target.value==="live") { target.value=speed; modeLive(); }
            else {
                speed=target.value;
                try { sessionStorage.setItem("speed/"+scope,speed); } catch { /* optional storage */ }
            }
        };
        $("dg").ontoggle = ()=>{ if (recording && $("dg").open) { structure(); } };
        $("back").onclick = () => step(-1);
        $("fwd").onclick = () => step(1);
        $("play").onclick = play;
        $("tl-time").onchange = () => {
            const t = seconds($("tl-time").value, cursor);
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
        $("zfit").onclick = graphEl.ondblclick = fit;
        $("zin").onclick = () => zoom(1.25);
        $("zout").onclick = () => zoom(0.8);
        const navigate = (a,b) => {
            stop();
            live=false;
            range(a,b);
        };
        const fitTrack = () => navigate(lower,upper);
        const zoomTrack = (factor,focus) => navigate(focus-(focus-left)/factor, focus+(right-focus)/factor);
        const startHistory = () => {
            navigate(lower,lower+right-left);
            seek(lower);
        };
        $("first").onclick = startHistory;
        axis.ondblclick = fitTrack;
        graphEl.addEventListener("wheel",e=>{
            e.preventDefault();
            const p=point(graphEl,e);
            zoomGraph(Math.exp(-e.deltaY*.0015),p.x,p.y);
        },{passive:false});
        axis.addEventListener("wheel",e=>{
            const zooming=e.ctrlKey || e.metaKey;
            if (zooming || e.shiftKey || Math.abs(e.deltaX)>Math.abs(e.deltaY)) {
                e.preventDefault();
                const units=e.deltaMode===1 ? 16 : e.deltaMode===2 ? axis.clientWidth : 1;
                if (zooming) {
                    zoomTrack(Math.exp(Math.max(-1,Math.min(1,-e.deltaY*units*.002))),timeUnderPointer(axis,e));
                } else {
                    const delta=(e.deltaX || e.deltaY)*units*(right-left)/axis.clientWidth;
                    navigate(left+delta,right+delta);
                }
            }
        },{passive:false});
        let gesture;
        const bar=$("zoom-bar");
        for (const host of [axis,bar]) {
            host.onpointerdown=e=>{
                if (e.button===0 && (host===axis || $("zoom-thumb").contains(e.target))) {
                    host.setPointerCapture(e.pointerId);
                    gesture={x:e.clientX,y:e.clientY,left,right,drag:false,edge:e.target.dataset.edge,scrub:e.target.id==="tcur"};
                }
            };
            host.onpointermove=e=>{
                if (host===axis) {
                    axis.parentElement.title=fullClock(left)+" – "+fullClock(right)+" · "+fullClock(timeUnderPointer(axis,e));
                }
                if (gesture && host.hasPointerCapture(e.pointerId)) {
                    const dx=e.clientX-gesture.x;
                    gesture.drag ||= Math.hypot(dx,e.clientY-gesture.y)>=4;
                    if (gesture.scrub) { scrub(axis,e); }
                    else if (gesture.drag) {
                        const span=host===bar ? upper-lower : gesture.left-gesture.right;
                        const delta=dx*span/host.clientWidth;
                        if (gesture.edge==="start") { navigate(Math.max(lower,Math.min(gesture.right-1,gesture.left+delta)),gesture.right); }
                        else if (gesture.edge==="end") { navigate(gesture.left,Math.min(upper,Math.max(gesture.left+1,gesture.right+delta))); }
                        else { navigate(gesture.left+delta,gesture.right+delta); }
                    }
                }
            };
            host.onpointerup=e=>{
                if (gesture && host===axis && !gesture.drag) { scrub(axis,e); }
                gesture=null;
            };
            host.onlostpointercapture=host.onpointercancel=()=>{ gesture=null; };
        }
        let origin;
        graphEl.onpointerdown=e=>{
            origin={x:e.clientX,y:e.clientY,g:{...graph}};
            dragging=false;
        };
        graphEl.onpointermove=e=>{
            if (origin && e.buttons) {
                const dx=e.clientX-origin.x, dy=e.clientY-origin.y;
                if (Math.abs(dx)+Math.abs(dy)>3) {
                    dragging=true;
                    graphEl.setPointerCapture(e.pointerId);
                }
                if (dragging) {
                    const scale=graphEl.getScreenCTM().a;
                    graph.x=origin.g.x+dx/scale;
                    graph.y=origin.g.y+dy/scale;
                    storeGraph();
                }
            }
        };
        graphEl.onpointerup=graphEl.onpointercancel=()=>{ origin=null; };
        graphEl.addEventListener("click",e=>{
            if (dragging) {
                e.preventDefault();
                e.stopPropagation();
                dragging=false;
            }
        },true);
        const windowChanged = () => {
            const choice = $("window-choice").value;
            $("since-time").hidden = choice !== "since";
            if (choice === "since" && !$("since-time").value) {
                $("since-time").value = localDate(asOf - 7 * 86400);
            }
            const since = seconds($("since-time").value, Number(windowValue));
            if (choice !== "since" || Number.isFinite(since)) {
                save({ window: choice === "since" ? since : choice, range: null, t: null });
                open(scope);
            }
        };
        $("window-choice").onchange = $("since-time").onchange = windowChanged;
        window.addEventListener("keydown", (e) => {
            if (
                !$("timeline").hidden &&
                recording &&
                !e.target.closest("input,select,textarea") &&
                !(e.key === " " && e.target.closest("button,a")) &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey
            ) {
                const keyZoom = factor => {
                    if ($("dg").matches(":hover, :focus-within")) { zoom(factor); }
                    else { zoomTrack(factor,cursor); }
                };
                const keys = {
                    ArrowLeft: () => step(-1),
                    ArrowRight: () => step(1),
                    " ": play,
                    Home: startHistory,
                    Z: () => { if (e.shiftKey) { fitTrack(); } },
                    End: modeLive,
                    "+": () => keyZoom(1.25),
                    "=": () => keyZoom(1.25),
                    "-": () => keyZoom(0.8),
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
                reserveHeight($("kpi"));
            }
        }).observe($("timeline"));
    }
    function loadHistory(history) {
        buildRows = mapRows(history.builds);
        releaseRows = mapRows(history.releases);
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
    let pendingHistory;
    function merge() {
        if (pendingHistory?.token===serial && pendingHistory.data.version<=snapshot.version) {
            rowStore.apply(pendingHistory.data.rows,true);
            projectRows();
            show(pendingHistory.w);
            pendingHistory=null;
        }
        if (scope && recording) {
            const full = left <= lower && right >= upper;
            const followFirstBuild = !rows.length && !parameter("t");
            loadHistory(pageHistory);
            asOf = snapshot.generated_at;
            index();
            live ||= followFirstBuild && active;
            if (live) {
                const span = right - left;
                cursor = upper;
                right = Math.max(lower + 1, upper);
                left = full ? lower : Math.max(lower, right - span);
            }
            $("timeline-notice").textContent = rows.length ? "" : "No builds in this window.";
            cap = snapshot.capacity ?? cap;
            structure(true);
        }
    }
    function openingWave(waveRows) {
        let latest, firstRunning = Infinity;
        const include = (id,end,running)=>{
            const at = rowStore.tables.wave_events.get(id).at;
            if (!latest || at>latest.at || (at===latest.at && id>latest.id)) {
                latest = {id,at,end:at,running:false};
            }
            if (latest.id===id) { latest.end = Math.max(latest.end,end ?? at); }
            if (running) { firstRunning = Math.min(firstRunning,at); }
        };
        const admitted = new Set(releases.map(r=>r.release_id));
        for (const r of releaseRows.values()) {
            if (scope==="repository/"+r.repository) { admitted.add(r.release_id); }
        }
        for (const event of rowStore.tables.wave_events.values()) {
            if (scope==="overview" || admitted.has(event.release_id)) {
                include(event.id,null,false);
            }
        }
        const writers = new Map();
        // Include writer retries up to the first successful publication of this attempt.
        for (const p of [...publications.values()].sort((a,b)=>a.number-b.number || b.attempt-a.attempt)) {
            for (const entry of p.plan) {
                const previous = writers.get(entry.attempt);
                if (!previous || (previous.job.number!==p.number && previous.result!=="published")) {
                    writers.set(entry.attempt,{job:p,result:entry.result});
                }
            }
        }
        for (const build of waveRows) {
            if (build.pending_event_id) { include(build.pending_event_id,null,false); }
            for (const attempt of build.attempts) {
                const writer = writers.get(attempt.id)?.job;
                const end = writer?.settled_at ?? writer?.completed_at ?? attempt.completed_at;
                const running = [attempt,writer].some(job=>job && ["dispatched","claimed"].includes(job.run_state));
                for (const id of attempt.waves) { include(id,end,running); }
            }
        }
        return Number.isFinite(firstRunning) ? {at:firstRunning,end:upper,running:true} : latest;
    }
    function show(w) {
        loadHistory(pageHistory);
        cap=snapshot.capacity;
        asOf=snapshot.generated_at;
        const wave = openingWave(index(true));
        const t = parameter("t"),
            view = parameter("range")?.split(",").map(Number),
            g = parameter("graph")?.split(",").map(Number);
        expanded.clear();
        for (const repo of (parameter("expanded") || "").split(",").filter(Boolean)) { expanded.add(repo); }
        if (!parameter("expanded") && (scope==="publication" || !windowed())) {
            for (const r of releases) { expanded.add(r.repository); }
        }
        filter = parameter("filter") || "";
        speed = "1000";
        try { speed = sessionStorage.getItem("speed/"+scope) || speed; } catch { /* Session storage may be disabled. */ }
        $("speed").value = ["1","10","100","1000","10000"].includes(speed) ? speed : "1000";
        graph = g?.length === 3 && g.every(Number.isFinite) ? { k: g[0], x: g[1], y: g[2] } : { k: 1, x: 0, y: 0 };
        live = t === "live" || (!t && (wave?.running ?? active));
        if (live) { upper = Math.max(upper,currentTime()); }
        left = wave?.at ?? lower;
        right = Math.max(left + 1, live ? upper : wave?.end ?? upper);
        if (view?.length === 2 && view.every(Number.isFinite) && view[0] < view[1]) {
            left = Math.max(lower, Math.min(upper, view[0]));
            right = Math.max(left + 1, Math.min(upper, view[1]));
        }
        const sharedCursor = t==null ? NaN : Number(t);
        if (!view && Number.isFinite(sharedCursor) && (sharedCursor<left || sharedCursor>right)) {
            const span = right-left;
            left = Math.max(lower,Math.min(sharedCursor,upper-span));
            right = left+span;
        }
        if (live && right < upper) {
            left += upper - right;
            right = upper;
        }
        cursor = live || t == null ? Math.min(right, upper) : Math.min(right, Math.max(left, Number(t) || lower));
        $("window-choice").value = ["all", "active"].includes(w) ? w : "since";
        $("since-time").hidden = $("window-choice").value !== "since";
        if (!$("since-time").hidden) {
            $("since-time").value = localDate(Number(w));
        }

        $("timeline-notice").textContent = rows.length ? "" : "No builds in this window.";

        recording = true;
        structure();
        const matrix = $("tl-matrix").parentElement;
        if (!matrix.style.height) { [matrix,$("kpi")].forEach(reserveHeight); }
    }
    async function fetchHistory(token, w) {
        $("timeline-window").hidden = !windowed();

        $("timeline-notice").textContent = "Loading Timeline…";
        try {
            const response = await fetch(
                "/api/dashboard/timeline/" + encodeURIComponent(scope) + "?window=" + encodeURIComponent(w),
            );
            if (!response.ok) {
                throw Error("Timeline unavailable (" + response.status + ")");
            }
            const data = await response.json();
            if (token===serial && data.run===snapshot.run) {
                // Older history fills missing rows. Commits already received keep their values.
                if (data.version>snapshot.version) {
                    pendingHistory={data,token,w};
                } else {
                    rowStore.apply(data.rows,true);
                    projectRows();
                    show(w);
                    render();
                }
            }
        } catch (e) {
            if (token === serial) {
                $("timeline-notice").textContent = e.message;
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
            $("tl-matrix").parentElement.style.height = "";
            recording = false;
            pendingHistory=null;
            selection = null;
            for (const id of ["ack-selected","select-all","select-none"]) { $(id).disabled=true; }
            const host = $("timeline");
            host.hidden = !scope;
            if (!scope) {
                $("tl-matrix").tBodies[0].replaceChildren();
                $("gsvg").replaceChildren();
            } else {
                await fetchHistory(token, w);
            }
        }
    }
    function tick() {
        if (recording && live && (rows.length || bars.length)) {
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
                paint();
            }
        }
    }
    return { open, merge, tick, reload() { if (scope) { recording=false; pendingHistory=null; fetchHistory(++serial,windowValue); } }, refresh() { if (recording) { dirty=true; paint(); } } };
})();
