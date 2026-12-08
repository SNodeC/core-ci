import assert from "node:assert/strict";

// Feed a short committed history to the dashboard so that every event has a distinct second.
export async function checkTimeline(evaluate, waitFor) {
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
            inputs_ready_at: bound.length ? 145 : null,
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
        const history = {
            version: 1,
            generated_at: 185,
            slots: 2,
            releases: [release(producer.release), release(consumer.release)],
            builds: [producer, consumer, otherProducer, otherConsumer],
            links: [
                { producer: producer.id, consumer: consumer.id },
                { producer: otherProducer.id, consumer: otherConsumer.id },
            ],
            other: [],
            publications: [],
        };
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
                '*1000);e.value=new Date(d-d.getTimezoneOffset()*60000).toISOString().slice(0,19);e.dispatchEvent(new Event("change"));})()',
        );
    await click("tl-first");
    assert.equal(await state("library"), "Queued");
    assert.equal(await state("package"), "Waiting");
    await click("tl-next");
    assert.equal(await state("library"), "Building");
    await click("tl-back");
    assert.equal(await state("library"), "Queued");
    for (const [t, status, ready] of [
        [120, "To publish", "0/2"],
        [130, "Published", "1/2"],
        [140, "To publish", "1/2"],
        [145, "Published", "2/2"],
    ]) {
        await seek(t);
        assert.equal(await state("library"), status);
        assert(await evaluate('$("tl-graph").textContent.includes("library ' + ready + '")'));
    }
    for (const [t, status] of [
        [150, "Building"],
        [160, "Failed"],
        [170, "Queued"],
        [180, "Building"],
    ]) {
        await seek(t);
        assert.equal(await state("package"), status);
    }
    await evaluate(cell("package") + ".focus()");
    const summary = await evaluate('$("tl-detail").textContent');
    for (const fact of ["#1", "failed", "retry", "operator", "#2", "Producer library/1/native"]) {
        assert(summary.includes(fact), fact);
    }
    assert.equal(await evaluate('document.querySelectorAll(".tl-cell.producer").length'), 1);
    assert.equal(
        await evaluate(
            '[...document.querySelectorAll(".tl-track i")].filter(b=>b.title.includes("package/1/native")).length',
        ),
        2,
    );
    await evaluate('$("tl-repos").firstChild.click()');
    assert.match(await evaluate('$("tl-matrix").innerText'), /1 versions?/);
    await click("tl-zoom-in");
    await evaluate(
        '(()=>{const el=$("tl-axis"),r=el.getBoundingClientRect();el.dispatchEvent(new WheelEvent("wheel",{clientX:r.x+r.width/2,clientY:r.y+10,deltaY:-150,cancelable:true}));})()',
    );
    const view = await evaluate(
        '({query:location.search,graph:$("tl-scene").getAttribute("transform"),range:$("tl-range").textContent,time:$("tl-time").value,fold:$("tl-repos").firstChild.getAttribute("aria-expanded")})',
    );
    assert(/range=/.test(view.query) && /graph=/.test(view.query) && /fold=/.test(view.query));
    await evaluate('Timeline.open("")', true);
    await evaluate('Timeline.open("release/library/1")', true);
    assert.deepEqual(
        await evaluate(
            '({query:location.search,graph:$("tl-scene").getAttribute("transform"),range:$("tl-range").textContent,time:$("tl-time").value,fold:$("tl-repos").firstChild.getAttribute("aria-expanded")})',
        ),
        view,
    );
    await evaluate('$("tl-repos").firstChild.click()');
    assert.equal(await evaluate('$("tl-repos").firstChild.getAttribute("aria-expanded")'), "true");
    await click("tl-fit");
    await click("tl-live");
    await evaluate("window.focusedTarget="+cell("package")+";focusedTarget.focus();window.historyBeforePatch=historyRequests;finishTimelineBuild()");
    assert(await evaluate("document.activeElement===focusedTarget && focusedTarget.isConnected"));
    await waitFor(cell("package") + '.getAttribute("aria-label").endsWith("To publish")');
    assert.equal(await evaluate("historyRequests"), await evaluate("historyBeforePatch"));
}
