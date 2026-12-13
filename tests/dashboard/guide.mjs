import assert from "node:assert/strict";

// Exercise the reader through its visible controls, without calling its navigation functions.
export async function guideChecks({open,command,click,evaluate,route,waitFor,capture,routes,close}) {
    const report={entries:[],examples:[],links:0,requests:0};
    const shown='document.querySelector("#guide").matches(":popover-open")';
    const current='document.querySelector("#reading article:not([hidden])")?.id';
    for (const width of [390,768,1440]) {
        const tab=await open("#/",width,true);
        const read=expr=>evaluate(tab,expr);
        const press=async (key,code)=>{
            for (const type of ["keyDown","keyUp"]) {
                await command("Input.dispatchKeyEvent",{type,key,windowsVirtualKeyCode:code},tab.sid);
            }
        };
        const activate=selector=>click(tab,selector);
        const dark=width===768;
        await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:dark?"dark":"light"}]},tab.sid);
        for (const [page,hash] of routes) {
            await route(tab,hash);
            assert(!(await read(shown)),page+" retained help after route change");
            assert.equal(await read('document.querySelectorAll(".top #help").length'),1);
            const before=await read("[location.href,history.length,scrollY]");
            const start=tab.requests.size;
            await activate("#help");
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
            assert.deepEqual(await read("[location.href,history.length,scrollY]"),before);
            report.requests+=tab.requests.size-start;
            report.entries.push({page,width,dark});
        }
        const original=await read('[location.href,history.length,scrollY]');
        const count=tab.requests.size;
        const topics=await read('[...document.querySelectorAll("#topics [data-to]")].map(b=>b.dataset.to)');
        assert(topics.length>=18 && new Set(topics).size===topics.length);
        for (const id of topics) {
            await activate("#contents");
            await activate('#topics [data-to="'+id+'"]');
            assert.equal(await read(current),id);
            assert(await read('$("reading").scrollWidth<=$("reading").clientWidth && $("guide").scrollWidth<=$("guide").clientWidth'),id+" overflow "+width);
        }
        report.chapters=topics.length;
        const topic=async id=>{
            await activate("#contents");
            await activate('#topics [data-to="g-'+id+'"]');
            assert.equal(await read(current),"g-"+id);
        };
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
                for (const stage of ["published","build_running","built","waiting","failed","acknowledged","superseded","unsupported"]) {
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
        const unchanged=await read(`(()=>{
            const data=()=>JSON.stringify([snapshot,Object.values(rowStore.tables).map(t=>[...t]),[...selectedFailures],[...pending],location.href]);
            const before=data();
            for (const b of document.querySelectorAll("#example-grid button,#reading summary")) { b.click(); }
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
            assert(audit.count>topics.length);
            report.links=audit.count;
        }
        assert.deepEqual(await read('[location.href,history.length,scrollY]'),original);
        report.requests+=tab.requests.size-count;
        await activate("#close-guide");
        assert(!(await read(shown)));
        await activate("#help");
        assert.equal(await read(current),"g-publication");
        await press("Escape",27);
        assert(!(await read(shown)));
        if (width===1440) {
            const drag=async (x,y,dx,dy)=>{
                const event=(type,point)=>command('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point},tab.sid);
                await event('mousePressed',{x,y});
                await event('mouseMoved',{buttons:1,x:x+dx,y:y+dy});
                await event('mouseReleased',{x:x+dx,y:y+dy});
            };
            const rect=() => read('(()=>{const r=$("guide").getBoundingClientRect();return [r.left,r.top,r.right,r.bottom,r.width,r.height]})()');
            await activate("#help");
            const [x,y]=await rect();
            await drag(x+54,y+20,-240,20);
            const [left,top,right,bottom,w,h]=await rect();
            assert(left<x-200 && top>y);
            await drag(right-4,bottom-4,-110,-80);
            await waitFor(tab,'$("guide").offsetWidth<'+w+' && $("guide").offsetHeight<'+h);
            assert.equal(await read(current),"g-publication");
            report.window={moved:[left-x,top-y],resized:(await rect()).slice(-2)};
            await route(tab,"#/");
            await activate("#help");
            await activate(".repository-summary button");
            assert(await read(shown+' && document.querySelector(".version-summary")'));
            await activate(".repository-summary a");
            await waitFor(tab,'route.page==="repository" && !loading && !'+shown);
            await activate("#help");
            await activate("#content .cell");
            await waitFor(tab,'route.page==="build" && !loading && !'+shown);
            await activate("#help");
            await activate("#crumb a");
            await waitFor(tab,'!route.page && !loading && !'+shown);
            for (const [direction,page] of [["back","build"],["forward",""]]) {
                await activate("#help");
                await read('history.'+direction+'()');
                await waitFor(tab,'route.page==="'+page+'" && !loading && !'+shown);
            }
            await route(tab,routes.find(([p])=>p==="wave")[1]);
            await activate("#first");
            await activate("#help");
            const start=await read("Timeline.time()");
            await press("End",35);
            assert(await read("Timeline.playback() && Timeline.time()==="+start));
            await activate("#fwd");
            assert(await read(shown+" && Timeline.time()>"+start));
            await read('$("speed").value="10"; $("speed").dispatchEvent(new Event("change"))');
            const cursor=await read("Timeline.time()");
            await activate("#play");
            await waitFor(tab,'Timeline.time()>'+cursor+' && '+shown);
            await activate("#play");
            await activate("#contents");
            await activate("#topics [data-to=g-playback]");
            await capture(tab,"guide-with-playback",true);
            report.wave="Local End isolated, dashboard step and Run advanced with Help open";
        } else if (width===390) {
            await command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2},tab.sid);
            const tap=async selector=>{
                const [x,y,w,h]=await read('(()=>{const n=document.querySelector("'+selector+'"); n.scrollIntoView({block:"center"});const r=n.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.width,r.height]})()');
                assert(w>=44 && h>=44,selector);
                assert(await read('document.querySelector("'+selector+'").contains(document.elementFromPoint('+x+','+y+'))'),selector+" touch target obscured");
                await command("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]},tab.sid);
                await command("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},tab.sid);
            };
            await tap("#help");
            await waitFor(tab,shown);
            await tap("#contents");
            await waitFor(tab,'!$("topics").hidden');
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
            await tap("#move-guide");
            await waitFor(tab,'$("guide").getBoundingClientRect().top===0');
            for (const size of [320,375,600,601,760,901]) {
                await command('Emulation.setDeviceMetricsOverride',{width:size,height:700,deviceScaleFactor:1,mobile:false},tab.sid);
                assert(await read(shown+' && $("reading").clientWidth===$("reading").scrollWidth && $("guide").getBoundingClientRect().right<=innerWidth'),size);
            }
            await tap("#close-guide");
            await waitFor(tab,"!"+shown);
            report.touch={restoredScroll:scroll,move:true,minimumHitArea:44};
        }
        await close(tab);
    }
    assert.equal(report.requests,0);
    return report;
}
