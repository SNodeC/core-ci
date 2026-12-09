import assert from "node:assert/strict";

// Feed a short committed history to the dashboard so that every event has a distinct second.
export async function checkTimeline(evaluate, waitFor, setWidth) {
    const setup = () => {
        events.close();
        const release = (id) => ({ id, repository: id.split("/")[0], admitted_at: 100, admitted_by: "operator" });
        const build = (id, state) => ({
            id,
            release: id.split("/").slice(0, 2).join("/"),
            target: id.split("/").at(-1),
            distribution: "Linux",
            architecture: "amd64",
            state,
            reason: "",
            revision: 1,
            enrolled_at: 100,
            published_at: null,
            attempts: [],
            outputs: [],
            pending: [],
        });
        const attempt = (id, number, dispatched_at, claimed_at, completed_at, outcome, bound = []) => ({
            id,
            number,
            revision: 1,
            dispatched_at,
            claimed_at,
            completed_at,
            outcome,
            bound,
            reason: "",
        });
        const producer = build("library/1/native", "published"),
            consumer = build("package/1/native", "processing");
        producer.attempts = [attempt(1, 1, 110, 111, 120, "built")];
        producer.outputs = [
            {
                id: 1,
                revision: 1,
                published_at: 145,
                effective: true,
                changes: [
                    { at: 130, available: true },
                    { at: 140, available: false },
                    { at: 145, available: true },
                ],
            },
        ];
        producer.published_at = 145;
        const bound = [{ producer: producer.id, output: 1, published_at: 145, direct: true }];
        const failed = attempt(2, 1, 150, 151, 160, "failed", bound);
        failed.retry = { acted_at: 170, acted_by: "operator" };
        consumer.attempts = [failed, attempt(3, 2, 180, 181, null, "dispatched", bound)];
        const otherProducer = build("library/1/secondary", "published");
        const otherConsumer = build("package/1/secondary", "queued");
        otherProducer.revision = 2;
        otherProducer.attempts = [
            attempt(4, 1, 112, 113, 117, "built"),
            { ...attempt(5, 1, 121, 122, 128, "built"), revision: 2 },
        ];
        otherProducer.outputs = [1, 2].map((revision, index) => ({
            id: revision + 1,
            revision,
            effective: true,
            published_at: [118, 135][index],
            changes: [{ at: [118, 135][index], available: true }],
        }));
        otherConsumer.pending = [{ producer: otherProducer.id, revision: 2, output: null }];
        const historyOf = (b,values)=> {
            b.changes=values.map(([at,state,attempt=null,blocker=null],i)=>({id:i+1,at,state,attempt,blocker,reason:""}));
        };
        historyOf(producer,[[100,"queued"],[110,"processing",1],[120,"built",1],[130,"published",1],[140,"built",1],[145,"published",1]]);
        historyOf(consumer,[[100,"waiting",null,producer.id],[145,"queued"],[150,"processing",2],[160,"failed",2],[170,"queued"],[180,"processing",3]]);
        consumer.pending=[{producer:producer.id,revision:1,output:1}];
        historyOf(otherProducer,[[101,"queued"],[112,"processing",4],[117,"built",4],[118,"published",4],
            [121,"processing",5],[128,"built",5],[135,"published",5]]);
        historyOf(otherConsumer,[[100,"waiting"],[135,"queued"]]);
        const history = {
            version: 1,
            generated_at: 185,
            slots: 3,
            releases: [release(producer.release), release(consumer.release)],
            builds: [producer, consumer, otherProducer, otherConsumer],
            links: [
                { producer: producer.id, consumer: consumer.id },
                { producer: otherProducer.id, consumer: otherConsumer.id },
            ],
            other: [],
            publications: [{id:9,number:1,dispatched_at:113,completed_at:116,plan:[]}],
        };
        byId.set(consumer.id,{id:consumer.id,attempt:2,revision:1,actions:["retry","acknowledge"],stage:"failed"});
        const original = window.fetch;
        window.historyRequests = 0;
        window.fetch = (url, ...options) => {
            let result;
            if (String(url).startsWith("/api/dashboard/timeline/")) {
                window.historyRequests++;
                result = Promise.resolve(Response.json(history));
            } else {
                result = original(url, ...options);
            }
            return result;
        };
        window.finishTimelineBuild = () => {
            consumer.attempts[1].outcome = "built";
            consumer.attempts[1].completed_at = 190;
            consumer.state = "built";
            consumer.parents = [producer.id];
            const edit = { id: consumer.id, state: "built", stage: "built", timeline: consumer };
            events.dispatchEvent(
                new MessageEvent("patch", {
                    lastEventId: String(sequence + 1),
                    data: JSON.stringify({
                        version: snapshot.version + 1,
                        generated_at: 190,
                        items: { 2: edit },
                        timeline_changes:{[consumer.id]:{7:{id:7,at:190,state:"built",attempt:3}}},
                    }),
                }),
            );
        };
        window.history.replaceState(null, "", location.pathname + location.hash);
        return Timeline.open("release/library/1");
    };
    await evaluate("(" + setup.toString() + ")()", true);
    const cell = (packageName) => "document.querySelector('.tl-cell[href*=\"/" + packageName + "/\"]')";
    const state = (name) => evaluate(cell(name) + '.getAttribute("aria-label").split(" · ").at(-1)');
    const click = (id) => evaluate("document.getElementById(" + JSON.stringify(id) + ").click()");
    const seek = (t) =>
        evaluate(
            '(()=>{const e=$("tl-time"),d=new Date(' +
                t +
                '*1000);e.value=d.toISOString().slice(0,19);e.dispatchEvent(new Event("change"));})()',
        );
    await click("first");
    assert.equal(await evaluate('document.querySelector(' + JSON.stringify('.tl-cell[href="#/build/library/1/secondary"]') + ').dataset.state'),"unavailable");
    assert.match(await evaluate('$("hlRest").textContent'),/1 unknown/);
    assert.equal(await state("library"), "Queued");
    assert.equal(await state("package"), "Waiting");
    await click("fwd");
    assert.equal(await state("library"), "Queued");
    await click("fwd");
    assert.equal(await state("library"), "Building");
    await click("back");
    assert.equal(await state("library"), "Queued");
    for (const [t, status, ready] of [
        [120, "To publish", "0/2"],
        [130, "Published", "1/2"],
        [140, "To publish", "1/2"],
        [145, "Published", "2/2"],
    ]) {
        await seek(t);
        assert.equal(await state("library"), status);
        assert(await evaluate('$("gsvg").textContent.includes("library ' + ready + '")'));
    }
    for (const [t, status] of [
        [150, "Building"],
        [160, "Failed"],
        [170, "Queued"],
        [180, "Building"],
    ]) {
        await seek(t);
        assert.equal(await state("package"), status);
        if (t===160) {
            assert.deepEqual(await evaluate('Array.from($("attention").querySelectorAll("button"),b=>[b.getAttribute("aria-disabled"),b.title])'),
                Array(2).fill(["true","acts on the current attempt — return to Live"]));
        }
    }
    await evaluate(cell("package") + ".focus()");
    const summary = await evaluate('$("tip").innerText');
    for (const fact of ["#1", "failed", "retry", "operator", "#2", "Producer library/1/native"]) {
        assert(summary.includes(fact), fact);
    }
    assert.equal(await evaluate('document.querySelectorAll(".tl-cell.producer").length'), 1);
    await seek(114);
    const slots = () => evaluate('Array.from($("lanes").children,l=>l.firstChild.textContent)');
    await evaluate('window.originalLanes=Array.from($("lanes").children)');
    const running=await slots();
    assert.equal(running.length,3);
    assert.match(running[2],/Publication №1/);
    await seek(118);
    assert.equal((await slots())[2],"idle");
    for (const t of [152,183]) {
        await seek(t);
        assert.match((await slots())[0],/package 1 · native/);
    }
    assert(await evaluate('originalLanes.every((row,i)=>row===$("lanes").children[i] && row.firstChild.className==="job")'));
    await evaluate('document.querySelector(".fold").click()');
    assert.match(await evaluate('$("tl-matrix").innerText'), /1 versions?/);
    await click("zin");
    await evaluate(
        '(()=>{const el=$("tsvg"),r=el.getBoundingClientRect();el.dispatchEvent(new WheelEvent("wheel",{clientX:r.x+r.width/2,clientY:r.y+10,deltaY:-150,cancelable:true}));})()',
    );
    const view = await evaluate(
        '({query:location.search,graph:$("gview").getAttribute("transform"),time:$("tl-time").value,fold:document.querySelector(".fold").getAttribute("aria-expanded")})',
    );
    assert(/range=/.test(view.query) && /graph=/.test(view.query) && /expanded=/.test(view.query));
    await evaluate('Timeline.open("")', true);
    await evaluate('Timeline.open("release/library/1")', true);
    assert.deepEqual(
        await evaluate(
            '({query:location.search,graph:$("gview").getAttribute("transform"),time:$("tl-time").value,fold:document.querySelector(".fold").getAttribute("aria-expanded")})',
        ),
        view,
    );
    await evaluate('document.querySelector(".fold").click()');
    assert.equal(await evaluate('document.querySelector(".fold").getAttribute("aria-expanded")'), "true");
    const shifted=await evaluate(`(()=>{const track=$("tsvg"), rect=track.getBoundingClientRect();
        track.dispatchEvent(new WheelEvent("wheel",{shiftKey:true,deltaY:-150,clientX:rect.x+10,clientY:rect.y+10,cancelable:true}));
        return new URL(location).searchParams.get("range");})()`);
    assert.notEqual(shifted,new URLSearchParams(view.query).get("range"));
    await evaluate('$("tsvg").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
    await evaluate('$("speed").value="live";$("speed").dispatchEvent(new Event("change"))');
    await evaluate("window.focusedTarget="+cell("package")+";focusedTarget.focus();window.historyBeforePatch=historyRequests;finishTimelineBuild()");
    assert(await evaluate("document.activeElement===focusedTarget && focusedTarget.isConnected"));
    await waitFor(cell("package") + '.getAttribute("aria-label").endsWith("To publish")');
    assert.equal(await evaluate("historyRequests"), await evaluate("historyBeforePatch"));
    await seek(185);
    await evaluate('$("speed").value="10000";$("play").click()');
    await waitFor('!$("liveTag").hidden');
    assert.equal(await evaluate('$("play").getAttribute("aria-label")'),"Run");
    await evaluate('location.hash="#/build/package/1/native"');
    await waitFor('$("hlText").textContent==="package 1 · native" && $("tl-counts").querySelector("span[data-key=Queued]")');
    await seek(100);
    const value = label => evaluate(`document.querySelector('.tm [data-key="${label}"] b').textContent`);
    assert.equal(await value("Queued"),"—");
    await seek(150);
    assert.match(await value("Queued"),/\d{2}:\d{2} UTC$/);
    for (const label of ["Claimed","Finished","Published"]) { assert.equal(await value(label),"—"); }
    await evaluate('location.hash="#/build/library/1/secondary"');
    await waitFor('$("hlText").textContent==="library 1 · secondary" && $("tl-counts").querySelector("span[data-key=Queued]")');
    await seek(100);
    assert.equal(await value("Queued"),"unavailable");

    await evaluate('location.hash="#/build/library/1/native"');
    await waitFor('$("hlText").textContent==="library 1 · native" && $("tl-counts").children.length===7');
    for (const width of [1440,900,760]) {
        await setWidth(width);
        await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))",true);
        let baseline;
        for (const second of [100,110,111,120,130,140,145]) {
            await seek(second);
            const geometry=await evaluate(`(()=>{
                const row=$("tl-counts"), box=row.getBoundingClientRect();
                return {height:box.height, reserve:$("kpi").getBoundingClientRect().height,
                    tiles:Array.from(row.children,tile=>{
                        const r=tile.getBoundingClientRect(), label=tile.firstChild, value=tile.lastChild;
                        return [r.x-box.x,r.y-box.y,r.width,r.height,getComputedStyle(label).fontSize,
                            getComputedStyle(value).fontSize,getComputedStyle(value).fontWeight,
                            label.getBoundingClientRect().bottom<=value.getBoundingClientRect().top];
                    })};
            })()`);
            if (second===100) {
                baseline=geometry;
                assert.equal(await value("Dispatched"),"—");
                assert.equal(await value("Published"),"—");
                assert.equal(geometry.tiles.length,7);
                assert.equal(new Set(geometry.tiles.map(tile=>tile[1])).size,width===760 ? 2 : 1);
                for (const tile of geometry.tiles) {
                    assert.equal(tile[2],104);
                    assert.deepEqual(tile.slice(4),["11px","13px","600",true]);
                }
            } else { assert.deepEqual(geometry,baseline,`${width} px at ${second}`); }
        }
        for (const label of ["Admitted","Queued","Dispatched","Claimed","Finished","Published"]) {
            assert.match(await value(label),/\d{2}:\d{2} UTC$/);
        }
        console.log(`Build lifetime at ${width} px: timing grid ${baseline.height} px, reserve ${baseline.reserve} px, shift 0 px`);
    }
}
