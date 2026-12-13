import assert from "node:assert/strict";

// Exercise the reader through its visible controls, without calling its navigation functions.
export async function guideChecks({open,openGuide,closeGuide,command,click,evaluate,route,waitFor,capture,routes,close}) {
    const report={entries:[],examples:[],links:0,requests:0};
    const shown='window===top && $("guide").checkVisibility()';
    const current='document.querySelector("#reading article:not([hidden])")?.id';
    for (const width of [390,768,1440]) {
        const dashboard=await open("#/",width,true);
        const dash=expr=>evaluate(dashboard,expr);
        let tab;
        const read=expr=>evaluate(tab,expr);
        const press=async (key,code)=>{
            for (const type of ["keyDown","keyUp"]) {
                await command("Input.dispatchKeyEvent",{type,key,windowsVirtualKeyCode:code},tab.sid);
            }
        };
        const activate=selector=>click(tab,selector);
        const dark=width===768;
        for (const [page,hash] of routes) {
            await route(dashboard,hash);
            if (tab) {
                assert(await read(shown+" && "+current+'==="g-intro"'));
                await closeGuide(tab);
            }
            assert.equal(await dash('document.querySelectorAll(".top #help").length'),1);
            assert(await dash('!$("guide")'));
            const before=await dash("[location.href,history.length,scrollY]");
            const start=dashboard.requests.size;
            tab=await openGuide(dashboard,page);
            await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:dark?"dark":"light"}]},tab.sid);
            assert(await read(shown));
            assert.equal(await read(current),"g-"+page);
            assert(await read('!document.querySelector(":modal") && $("guide").getBoundingClientRect().right<=innerWidth && $("guide").getBoundingClientRect().bottom<=innerHeight'));
            await capture(tab,"guide-"+page+"-"+width,true);
            await activate("#contents");
            assert.equal(await read('document.querySelector("#topics [aria-current=page]").dataset.to'),"g-"+page);
            await activate('#topics [data-to="g-intro"]');
            await activate("#following");
            await activate("#previous");
            assert.equal(await read(current),"g-intro");
            await activate("#back-guide");
            assert.equal(await read(current),"g-targets");
            await activate("#forward-guide");
            assert.equal(await read(current),"g-intro");
            assert.deepEqual(await dash("[location.href,history.length,scrollY]"),before);
            report.requests+=dashboard.requests.size-start;
            report.entries.push({page,width,dark});
        }
        const original=await read('[location.href,history.length,scrollY]');
        const count=tab.requests.size;
        const topics=await read('[...document.querySelectorAll("#topics [data-to]")].map(b=>b.dataset.to)');
        assert(topics.length===25 && new Set(topics).size===topics.length);
        report.figures=await read('document.querySelectorAll("#reading figure").length');
        assert.equal(report.figures,21);
        for (const id of topics) {
            await activate("#contents");
            await activate('#topics [data-to="'+id+'"]');
            assert.equal(await read(current),id);
            if (width>=768) { await capture(tab,"chapter-"+id+"-"+width,true); }
            const layout=await read(`(()=>{
                const article=$("${id}"), rows=[...article.querySelectorAll(".ledger>div")];
                const deviation=values=>values.length ? Math.max(...values)-Math.min(...values) : 0;
                const coordinates=rows.map(row=>[row.offsetHeight,...[...row.children].map(c=>c.offsetLeft)]);
                const tracks=[...article.querySelectorAll(".ledger .phase")].map(p=>p.getBoundingClientRect());
                const errors=[...article.querySelectorAll("figure :is(button,b,strong,.ledger>div,span)")].filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1);
                return {errors:errors.map(e=>e.outerHTML),delta:Math.max(...(coordinates[0]||[]).map((_,i)=>deviation(coordinates.map(r=>r[i]))),
                    ...["left","width","right"].map(k=>deviation(tracks.map(r=>r[k]))))};
            })()`);
            assert.deepEqual(layout.errors,[],id+" overflow "+width+" "+layout.errors);
            assert(layout.delta<=1,id+" alignment "+width+" "+layout.delta);
            report.maxDeviation=Math.max(report.maxDeviation || 0,layout.delta);
            assert(await read('$("reading").scrollWidth<=$("reading").clientWidth && $("guide").scrollWidth<=$("guide").clientWidth'),id+" overflow "+width);
        }
        report.chapters=topics.length;
        const topic=async id=>{
            await activate("#contents");
            await activate('#topics [data-to="g-'+id+'"]');
            assert.equal(await read(current),"g-"+id);
        };
        await activate("#contents");
        await command("Input.insertText",{text:"lab"},tab.sid);
        assert.equal(await read('document.querySelectorAll("#topics button:not([hidden])").length'),8);
        await activate("#topics [data-to=g-failure] small");
        assert.equal(await read(current),"g-failure");
        await activate("#contents");
        await command("Input.insertText",{text:"frozen inputs"},tab.sid);
        assert(await read('!document.querySelector("#topics [data-to=g-inputs]").hidden && document.querySelector("#topics [data-to=g-pause]").hidden'));
        await capture(tab,"guide-search-"+width,true);
        await activate("#topics [data-to=g-inputs]");
        await read('document.querySelector("#g-inputs [data-to=g-binding]").focus()');
        await press("Enter",13);
        assert(await read('$("g-binding").open && $("g-binding").checkVisibility()'));
        for (const id of ["symbols","failure","causes","tries","availability","restore","playback"]) {
            await topic(id);
            if (id==="symbols") {
                for (const stage of ["published","build_running","built","waiting","failed","acknowledged","superseded","unsupported","absent"]) {
                    await activate("#example-grid button."+stage);
                    assert(await read('$("example-state").value===document.querySelector("#example-grid [aria-pressed=true]").title'));
                }
                assert(await read('new Set([...$("example-grid").tBodies[0].rows].map(r=>r.offsetHeight)).size===1 && $("example-bar").children.length===7'));
                await activate("#example-grid .acknowledged");
            } else if (id==="playback") {
                await read('$("example-time").focus()');
                for (const phrase of ["executing","artifact exists","writer","available"]) {
                    await press("ArrowDown",40);
                    assert((await read('$("example-event").value')).includes(phrase));
                }
            } else {
                await read('document.querySelectorAll("#reading article:not([hidden]) details").forEach(d=>d.open=true)');
                await read('$("reading").scrollTop=0');
            }
            assert(await read('$("reading").scrollWidth<=$("reading").clientWidth'),id);
            await capture(tab,"guide-example-"+id+"-"+width,true);
            report.examples.push({id,width});
        }
        // Exercise the labs in the live guide. Use the same input paths as a reader.
        const labText=id=>read('$("'+id+'-lab").innerText');
        const labShot=async id=>{
            await read('$("'+id+'-lab").querySelector("output").scrollIntoView({block:"end"})');
            const unexplained=await read('[...$("'+id+'-lab").querySelectorAll(":disabled")].filter(b=>!b.title || b.ariaDescription!==b.title).map(b=>b.outerHTML)');
            assert.deepEqual(unexplained,[],id+" disabled control");
            await capture(tab,"lab-"+id+"-"+width,true);
        };
        const advance=id=>activate("#"+id+"-lab .advance");
        const reset=id=>activate("#"+id+"-lab .reset");
        const step=id=>activate("#"+id+"-lab .transport button:nth-child(2)");
        const play=id=>activate("#"+id+"-lab .transport button:nth-child(3)");
        await topic("tries");
        await activate("#try-lab button");
        assert.match(await labText("try"),/Wave №7[\s\S]*Revision 1[\s\S]*× Failed/);
        await activate("#try-lab button:last-child");
        assert.match(await labText("try"),/Wave №8[\s\S]*Revision 1[\s\S]*↑ Built/);
        await topic("inputs");
        await activate("#binding-lab .trail button:nth-child(2)");
        assert.equal(await read('document.querySelector("#binding-lab .downstream").innerText'),"Editor");
        await advance("binding");
        assert.match(await labText("binding"),/Conflict/);
        await labShot("binding");
        await advance("binding");
        await advance("binding");
        const bindings=await read('[...$("binding-lab").querySelectorAll(".ledger>div")].map(r=>[...r.children].map(c=>c.textContent))');
        assert.deepEqual(bindings.slice(1),[["Editor r1","Ink r1","Library r1"],["Editor r2","Ink r2","Library r2"]]);
        await reset("binding");
        assert.match(await labText("binding"),/Publish Ink r2/);
        await topic("causes");
        await activate("#overlap-lab summary");
        await activate("#overlap-lab .pair button:last-child");
        assert(await read('$("overlap-lab").querySelector(".advance").disabled'));
        await activate("#overlap-lab .pair button:first-child");
        await advance("overlap");
        assert.match(await labText("overlap"),/One execution recorded in both Waves/);
        await labShot("overlap");
        await reset("overlap");
        await activate("#overlap-lab input");
        await activate("#overlap-lab .pair button:first-child");
        await advance("overlap");
        assert.match(await labText("overlap"),/One execution recorded in Wave №4/);
        await topic("availability");
        const served=()=>read('[...$("feed-lab").querySelectorAll(".ledger>div:has(.published) b")].map(n=>n.innerText)');
        assert.deepEqual(await served(),["Library","Tools"]);
        await advance("feed");
        assert.deepEqual(await served(),["Library","Editor"]);
        await advance("feed");
        assert.deepEqual(await served(),["Library","Tools"]);
        assert.match(await labText("feed"),/Dispatch stays paused/);
        await labShot("feed");
        await reset("feed");
        await activate("#feed-lab label:last-child input");
        await advance("feed");
        assert.deepEqual(await served(),["Library","Tools","Editor"]);
        await topic("failure");
        const consumers=()=>read('[...$("failure-lab").querySelectorAll(".pair strong")].map(n=>n.className)');
        await advance("failure");
        assert.deepEqual(await consumers(),["blocked","blocked"]);
        await activate("#failure-lab .review");
        assert.deepEqual(await consumers(),["blocked","blocked"]);
        assert.match(await labText("failure"),/Two alerts/);
        await activate("#failure-lab .newer");
        assert.deepEqual(await consumers(),["queued","blocked"]);
        assert.match(await labText("failure"),/Failed[\s\S]*Acknowledged[\s\S]*Superseded/);
        assert(await read('$("failure-lab").querySelector(".sources .published").checkVisibility() && $("failure-lab").querySelector("path:last-child").getBoundingClientRect().width>0'));
        await labShot("failure");
        await reset("failure");
        for (const [result,consumer] of [["failed","blocked"],["build_running","waiting"],["built","waiting"],["published","queued"],
            ["build_running","queued"],["built","queued"],["published","queued"]]) {
            await advance("failure");
            assert.equal(await read('$("failure-lab").querySelector(".original strong").className'),result);
            assert.deepEqual(await consumers(),[consumer,consumer]);
        }
        assert.match(await labText("failure"),/Revision 2 is published/);
        await topic("runners");
        await step("capacity");
        assert.match(await labText("capacity"),/Runner wait/);
        await activate("#capacity-lab .hold");
        await step("capacity");
        assert.match(await labText("capacity"),/Already dispatched/);
        await step("capacity");
        assert.match(await labText("capacity"),/No dispatched jobs/);
        await activate("#capacity-lab .hold");
        await step("capacity");
        assert.match(await labText("capacity"),/2 outputs/);
        const lengths=[];
        for (const runners of [1,2,3]) {
            await activate("#capacity-lab .transport button:last-child");
            await read('$("capacity-lab").querySelector("select").focus()');
            for (let i=1;i<runners;i++) { await press("ArrowDown",40); }
            let ticks=0;
            while (ticks<9 && !await read('$("capacity-lab").querySelector(".transport button:nth-child(2)").disabled')) {
                await step("capacity");
                ticks++;
                if (runners===2 && ticks===1) { await capture(tab,"lab-parallel-"+width,true); }
            }
            assert.match(await labText("capacity"),/Editor reached the feed/);
            lengths.push(ticks);
        }
        // First step dispatches. A single runner needs six work intervals and two
        // or more need four. In either case the last step reports the final writer.
        assert.deepEqual(lengths,[7,5,5]);
        const chart=await read('[...$("capacity-lab").querySelectorAll(".occupancy")].map(r=>r.textContent)');
        assert.deepEqual(chart,["▶····","▶····","··▶··","·▶·▶·"]);
        await labShot("capacity");
        await topic("playback");
        if (width===768) {
            await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"},{name:"prefers-reduced-motion",value:"reduce"}]},tab.sid);
            assert.equal(await read('getComputedStyle(document.querySelector(".timeplot>i")).transitionDuration'),"0s");
        }
        await activate("#time-lab .transport button:last-child");
        await step("time");
        assert.equal(await read('$("example-time").selectedIndex'),1);
        await activate("#time-lab .transport button:first-child");
        assert.equal(await read('$("example-time").selectedIndex'),0);
        if (width===1440) {
            await play("time");
            await waitFor(tab,'$("example-time").selectedIndex===1');
            await play("time");
            assert.equal(await read('$("time-lab").querySelector(".transport button:nth-child(3)").innerText'),"Play");
            await play("time");
            await activate("#following");
            assert.equal(await read('$("time-lab").querySelector(".transport button:nth-child(3)").textContent'),"Play");
            await activate("#previous");
        }
        await read('$("example-time").focus()');
        await press("End",35);
        assert.match(await labText("time"),/Served/);
        // The text updates immediately. Capture only when the cursor has reached the same instant.
        await waitFor(tab,'Math.abs(document.querySelector(".timeplot>i").getBoundingClientRect().left-document.querySelector(".timeplot").getBoundingClientRect().right)<=1');
        await labShot("time");
        report.labs??=[];
        report.labs.push({width,lengths,sharedExecution:true,restored:true,rebuild:true});
        const unchanged=await read(`(()=>{
            const data=()=>JSON.stringify([snapshot,rowStore,events,[...selectedFailures],[...pending],location.href]);
            const before=data();
            for (const b of document.querySelectorAll("#example-grid button,#reading summary,#reading figure button,#reading figure input")) { b.click(); }
            for (const option of $("example-time").options) {
                $("example-time").value=option.value;
                $("example-time").dispatchEvent(new Event("change",{bubbles:true}));
            }
            return data()===before;
        })()`);
        assert(unchanged,"an illustration changed dashboard state within a single event loop turn");

        if (width===1440) {
            const audit=await read(`(()=>{
                const links=[...document.querySelectorAll("#reading [data-to]")], errors=[];
                for (const link of links) {
                    const dest=document.getElementById(link.dataset.to);
                    if (!dest || !dest.closest("article")) { errors.push(link.outerHTML); }
                    else {
                        link.click();
                        if (!dest.checkVisibility()) { errors.push(link.outerHTML); }
                    }
                }
                return {errors,count:links.length};
            })()`);
            assert.deepEqual(audit.errors,[]);
            assert(audit.count>=104);
            report.links=audit.count;
        }
        assert.deepEqual(await read('[location.href,history.length,scrollY]'),original);
        report.requests+=tab.requests.size-count;
        await closeGuide(tab);
        tab=await openGuide(dashboard,"publication");
        assert.equal(await read(current),"g-publication");
        await closeGuide(tab,true);
        if (width===1440) {
            tab=await openGuide(dashboard,"publication");
            const rect=()=>read('[innerWidth,innerHeight,$("guide").clientWidth,$("guide").clientHeight]');
            await command("Emulation.setDeviceMetricsOverride",{width:1100,height:480,deviceScaleFactor:1,mobile:false},tab.sid);
            assert.deepEqual(await rect(),[1100,480,1100,480]);
            report.window={topLevel:true,resized:await rect()};
            await topic("symbols");
            if (!await read('$("example-grid").checkVisibility()')) { await activate("#g-symbols summary"); }
            await activate("#example-grid .acknowledged");
            const state=()=>read('[window===top,$("reading").ariaLabel,$("reading").scrollTop,$("example-state").value,$("example-grid").checkVisibility(),$("back-guide").disabled,$("forward-guide").disabled]');
            await read('$("reading").scrollTop=72');
            const place=await state(), geometry=await rect();
            assert(place[2]>0 && place[4]);
            const unchanged=async ()=>{
                assert.deepEqual(await rect(),geometry);
                assert.deepEqual(await state(),place);
                assert.equal(await read('document.querySelectorAll("#guide").length'),1);
            };
            await route(dashboard,"#/");
            await unchanged();
            assert(await read('document.activeElement.matches("#guide *")'));
            await click(dashboard,".repository-summary");
            await waitFor(dashboard,'document.querySelector(".version-summary")');
            await click(dashboard,".repository-summary a");
            await waitFor(dashboard,'route.page==="repository" && !loading');
            await unchanged();
            await click(dashboard,".distribution>summary");
            await waitFor(dashboard,'document.querySelector("#content .cell")?.checkVisibility()');
            await click(dashboard,"#content .cell");
            await waitFor(dashboard,'route.page==="build" && !loading');
            await unchanged();
            const address=await dash("location.href");
            const created=await read("performance.timeOrigin");
            assert.equal(await openGuide(dashboard,"build"),tab);
            assert.equal(await openGuide(dashboard,"build"),tab);
            assert.equal(await read(current),"g-build");
            assert.equal(await read("performance.timeOrigin"),created);
            assert.equal(await read('$("reading").scrollTop'),0);
            await activate("#back-guide");
            assert.deepEqual((await state()).slice(0,6),place.slice(0,6));
            assert.equal(await dash("location.href"),address);
            await activate("#forward-guide");
            assert.equal(await read(current),"g-build");
            await activate("#back-guide");
            place[6]=false;
            await click(dashboard,"#crumb a");
            await waitFor(dashboard,'!route.page && !loading');
            await unchanged();
            for (const [direction,page] of [["back","build"],["forward",""]]) {
                await dash('history.'+direction+'()');
                await waitFor(dashboard,'route.page==="'+page+'" && !loading');
                await unchanged();
            }
            await route(dashboard,routes.find(([p])=>p==="wave")[1]);
            await unchanged();
            report.independent={geometry,scroll:place[2],movement:0,backForward:true};
            await click(dashboard,"#first");
            await unchanged();
            assert.equal(await openGuide(dashboard,"wave"),tab);
            const start=await dash("Timeline.time()");
            await press("End",35);
            assert(await dash("Timeline.playback() && Timeline.time()==="+start));
            await click(dashboard,"#fwd");
            assert(await dash("Timeline.time()>"+start));
            await dash('$("speed").value="10"; $("speed").dispatchEvent(new Event("change"))');
            const cursor=await dash("Timeline.time()");
            await click(dashboard,"#play");
            await waitFor(dashboard,'Timeline.time()>'+cursor);
            await click(dashboard,"#play");
            await activate("#contents");
            await activate("#topics [data-to=g-playback]");
            await capture(tab,"guide-with-playback",true);
            report.wave="Local End isolated, dashboard step and Run advanced with Help open";
        } else if (width===390) {
            const touch=async (target,selector)=>{
                const [x,y,w,h]=await evaluate(target,'(()=>{const n=document.querySelector("'+selector+'"); n.scrollIntoView({block:"center"});const r=n.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.width,r.height]})()');
                assert(w>=44 && h>=44,selector);
                assert(await evaluate(target,'document.querySelector("'+selector+'").contains(document.elementFromPoint('+x+','+y+'))'),selector+" touch target obscured");
                await command("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]},target.sid);
                await command("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},target.sid);
            };
            const enable=t=>command("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:2},t.sid);
            await enable(dashboard);
            tab=await openGuide(dashboard,"publication",touch);
            await enable(tab);
            const tap=selector=>touch(tab,selector);
            await tap("#contents");
            await waitFor(tab,'$("topics").checkVisibility()');
            await tap("#topics [data-to=g-symbols]");
            await waitFor(tab,current+'==="g-symbols"');
            if (!await read('$("example-grid").checkVisibility()')) {
                await tap("#g-symbols summary");
                await waitFor(tab,'$("example-grid").checkVisibility()');
            }
            await tap("#example-grid .superseded");
            await waitFor(tab,'$("example-state").value.includes("superseded")');
            const scroll=await read('$("reading").scrollTop');
            assert(scroll>0);
            await tap("#following");
            await waitFor(tab,current+'==="g-controls"');
            await tap("#back-guide");
            await waitFor(tab,current+'==="g-symbols"');
            assert.equal(await read('$("reading").scrollTop'),scroll);
            await tap("#contents");
            await tap("#topics [data-to=g-failure]");
            await tap("#failure-lab .reset");
            await tap("#failure-lab .advance");
            await tap("#failure-lab .review");
            await waitFor(tab,'$("failure-lab").querySelector("output").value.includes("Two alerts")');
            await tap("#contents");
            await tap("#topics [data-to=g-symbols]");
            for (const size of [320,375,600,601,685,686,760,901]) {
                await command('Emulation.setDeviceMetricsOverride',{width:size,height:700,deviceScaleFactor:1,mobile:false},tab.sid);
                assert(await read(shown+' && $("reading").clientWidth===$("reading").scrollWidth && $("guide").getBoundingClientRect().right<=innerWidth'),size);
            }
            report.touch={restoredScroll:scroll,minimumHitArea:44};
        }
        await close(dashboard);
        if (width!==768) {
            const previous=await read(current);
            await activate("#following");
            assert.notEqual(await read(current),previous);
            await closeGuide(tab);
            report.survivesDashboardClose=true;
        }
    }
    assert.equal(report.requests,0);
    return report;
}
