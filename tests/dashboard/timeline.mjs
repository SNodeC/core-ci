import assert from "node:assert/strict";

// Feed a short committed history to the dashboard so that every event has a distinct second.
export async function loadTimelineFixture(evaluate) {
    const setup = () => {
        events.close();
        const keys = rowStore.keys, rows = {};
        const insert = (table, key, fields) => (rows[table] ||= []).push([Array.isArray(key) ? key : [key], fields]);
        for (const [id, name] of [[1,"library"],[2,"package"]]) {
            insert("repositories",id,{name});
            insert("packages",id,{name,repository_id:id});
            insert("releases",id,{version:"1",package_id:id,admitted_at:99,admitted_by:"operator"});
        }
        for (const [id,name] of [[1,"native"],[2,"secondary"]]) {
            insert("targets",id,{name,environment:{distribution:name,distribution_label:"Linux",arch:"amd64"}});
        }
        let changeId=0;
        const change = (item_id,at,value,attempt_id=null,blocker_id=null) => {
            const disposition=["waiting","queued"].includes(value) ? value : null;
            insert("item_state_changes",++changeId,{item_id,at,state:disposition ? "enrolled" : value,disposition,attempt_id,blocker_id,reason:""});
        };
        for (const [id,release_id,target_id,selected_revision,attempt_id,history] of [
            [1,1,1,1,1,[[100,"queued"],[110,"processing",1],[120,"built",1],[130,"published",1],[140,"built",1],[145,"published",1]]],
            [2,2,1,1,3,[[100,"waiting",null,1],[145,"queued"],[150,"processing",2],[160,"failed",2],[170,"queued"],[180,"processing",3]]],
            [3,1,2,2,5,[[101,"queued"],[112,"processing",4],[117,"built",4],[118,"published",4],[121,"processing",5],[128,"built",5],[135,"published",5]]],
            [4,2,2,1,null,[[100,"waiting"],[135,"queued"]]]
        ]) {
            for (const record of history) {
                change(id,...record);
                if (record[1]==="failed") {
                    insert("state_acknowledgements",changeId,{acknowledged_at:165,acknowledged_by:"operator"});
                }
            }
            insert("items",id,{release_id,target_id,selected_revision,attempt_id,enrolled_at:100,state:history.at(-1)[1]});
        }
        for (const [id,item_id,revision] of [[1,1,1],[2,2,1],[4,3,1],[5,3,2]]) {
            insert("documents",id,{kind:"build",operation:"build-"+id});
            insert("requests",id,{item_id,revision,identity:"build-"+id,event_id:id===2 ? 1 : null});
        }
        insert("wave_events",1,{at:145,kind:"catalog or registration change",catalog_commit:"c".repeat(40)});
        insert("wave_event_targets",[1,1],{});
        insert("wave_event_registrations",[1,2],{registered:true});
        insert("wave_events",2,{at:146,kind:"catalog or registration change",catalog_commit:"d".repeat(40)});
        insert("wave_event_registrations",[2,1],{registered:false});
        insert("documents",9,{kind:"publish",operation:"publication-1"});
        insert("publications",1,{document_id:9,status:"published",settled_at:116});
        for (const [id,document_id,number,dispatched_at,claimed_at,completed_at,outcome] of [
            [1,1,1,110,111,120,"built"],[2,2,1,150,151,160,"failed"],[3,2,2,180,181,null,null],
            [4,4,1,112,113,117,"built"],[5,5,1,121,122,128,"built"],[9,9,1,113,114,116,"published"]
        ]) {
            insert("attempts",id,{document_id,number,dispatched_at,claimed_at,completed_at,outcome,
                run_state:completed_at ? "completed" : "claimed",settled:Boolean(completed_at)});
        }
        insert("attempt_actions",[2,"retry"],{acted_at:170,acted_by:"operator"});
        let membership=0;
        for (const [id,request_id,intervals] of [[1,1,[[130,true],[140,false],[145,true]]],[2,4,[[118,true]]],[3,5,[[135,true]]]]) {
            insert("outputs",id,{request_id,effective:true,published_at:intervals.at(-1)[0]});
            for (const [at,available] of intervals) { insert("availability_changes",++membership,{output_id:id,at,available}); }
        }
        insert("edges",[2,1],{});
        insert("edges",[4,3],{});
        insert("frozen_bindings",[2,1],{position:0});
        insert("prerequisite_selections",1,{item_id:2,prerequisite:"library",producer_id:1,output_id:1,bound_at:100});
        insert("prerequisite_selections",2,{item_id:4,prerequisite:"library",producer_id:3,output_id:3,bound_at:100});
        const original = window.fetch;
        window.historyRequests = 0;
        window.fetch = (url, ...options) => {
            let result;
            if (String(url).startsWith("/api/dashboard/timeline/")) {
                window.historyRequests++;
                result = Promise.resolve(Response.json({run:"fixture",version:snapshot.version,rows:{},keys}));
            } else {
                result = original(url,...options);
            }
            return result;
        };
        window.finishTimelineBuild = () => receive(new MessageEvent("patch",{lastEventId:"fixture:2",data:JSON.stringify({
            version:2,generated_at:190,rows:{
                attempts:[[[3],{outcome:"built",completed_at:190,run_state:"completed",settled:true}]],
                items:[[[2],{state:"built"}]],
                item_state_changes:[[[changeId+1],{item_id:2,at:190,state:"built",attempt_id:3}]]
            }
        })}));
        receive(new MessageEvent("snapshot",{data:JSON.stringify({keys,rows,actions:{},capacity:3,run:"fixture",version:1,
            generated_at:185,daemon_started_at:99,discovery_ready:true})}));
        window.history.replaceState(null, "", location.pathname + location.hash);
        return Timeline.open("release/library/1");
    };
    await evaluate("(" + setup.toString() + ")()", true);
}
export async function checkTimeline(evaluate, waitFor, setWidth) {
    await loadTimelineFixture(evaluate);
    const cell = (packageName) => "document.querySelector('.tl-cell[href*=\"/" + packageName + "/\"]')";
    const state = (name) => evaluate(cell(name) + '.getAttribute("aria-label").split(" · ").at(-1)');
    const click = (id) => evaluate("document.getElementById(" + JSON.stringify(id) + ").click()");
    const seek = (t) =>
        evaluate(
            '(()=>{const e=$("tl-time"),d=new Date(' +
                t +
                '*1000);e.value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,19);e.dispatchEvent(new Event("change"));})()',
        );
    const waveRange = () => evaluate(`(()=>{
        const axis=$("tsvg");
        axis.dispatchEvent(new PointerEvent("pointermove",{clientX:axis.getBoundingClientRect().left}));
        return axis.parentElement.title.split(" · ")[0];
    })()`);
    assert((await waveRange()).startsWith(await evaluate('fullClock(145)+" – "')));
    assert(await evaluate('!$("liveTag").hidden'));
    await evaluate('window.history.replaceState(null,"","?window=1000"+location.hash);Timeline.open("repository/library")',true);
    assert.equal(await evaluate('document.querySelectorAll(".tl-cell").length'),0);
    assert((await waveRange()).startsWith(await evaluate('fullClock(145)+" – "')));
    await evaluate('window.history.replaceState(null,"",location.pathname+location.hash);Timeline.open("release/library/1")',true);
    await click("first");
    const unknownCounts = await evaluate('[...$("gbody").rows].map(row=>row.cells[1].textContent.trim())');
    assert(unknownCounts.length > 0);
    assert(unknownCounts.every(count=>count==="2 unknown"), JSON.stringify(unknownCounts));
    assert.match(await evaluate('$("hlRest").textContent'),/4 unknown/);
    await click("fwd");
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
        [165, "acknowledged"],
        [170, "Queued"],
        [180, "Building"],
    ]) {
        await seek(t);
        assert.equal(await state("package"), status);
        if (t===160) {
            assert.deepEqual(await evaluate('Array.from($("attRows").querySelectorAll("button"),b=>[b.getAttribute("aria-disabled"),b.title])'),
                [["true","acts on the current attempt — return to Live"],["true","acts on the current state — return to Live"]]);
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
        '(()=>{const el=$("tsvg"),r=el.getBoundingClientRect();el.dispatchEvent(new WheelEvent("wheel",{clientX:r.x+r.width/2,clientY:r.y+10,ctrlKey:true,deltaY:-150,cancelable:true}));})()',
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
    await evaluate('window.history.replaceState(null,"",location.pathname+location.hash);location.hash="#/build/package/1/native"');
    await waitFor('$("hlText").textContent==="package 1 · native" && $("tl-counts").querySelector("span[data-key=Queued]")');
    const cause = "wave №1 · catalog or registration change · Packages "+"c".repeat(40)+" · target native, registered package";
    assert((await evaluate('document.querySelector(".build-record").textContent')).includes(cause));
    assert.equal(await waveRange(), await evaluate('fullClock(145)+" – "+fullClock(190)'));
    assert(await evaluate('!$("liveTag").hidden'));
    await seek(100);
    const value = label => evaluate(`document.querySelector('.tm [data-key="${label}"] b').textContent`);
    assert.equal(await value("Queued"),"—");
    await seek(150);
    assert.match(await value("Queued"),/\d{2}:\d{2} \S+$/);
    for (const label of ["Claimed","Finished","Published"]) { assert.equal(await value(label),"—"); }
    await evaluate('location.hash="#/build/library/1/secondary"');
    await waitFor('$("hlText").textContent==="library 1 · secondary" && $("tl-counts").querySelector("span[data-key=Queued]")');
    await seek(100);
    assert.equal(await value("Queued"),"unavailable");
    assert.match(await evaluate('document.querySelector(".build-record").textContent'),/unknown cause/);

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
            assert.match(await value(label),/\d{2}:\d{2} \S+$/);
        }
        console.log(`Build lifetime at ${width} px: timing grid ${baseline.height} px, reserve ${baseline.reserve} px, shift 0 px`);
    }

    // One four-member cycle, a transitive consumer and two consumers lacking the same registration.
    await evaluate(`(()=>{
        const rows={}, insert=(table,id,fields)=>(rows[table] ||= []).push([[id],fields]);
        for (const [id,name] of [[11,"a"],[12,"b"],[13,"c"],[14,"d"],[15,"leaf"],[16,"one"],[17,"two"]]) {
            insert("repositories",id,{name});
            insert("packages",id,{name,repository_id:id});
            insert("releases",id,{version:"1",package_id:id,admitted_at:100});
            insert("items",id,{release_id:id,target_id:1,state:"enrolled",disposition:"blocked",enrolled_at:100});
            insert("item_state_changes",id+100,{item_id:id,at:191,state:"enrolled",disposition:"blocked",
                reason:id<=14 ? "cycle" : id===15 ? "prerequisite failed" : "dependency lacks openwrt_register",
                blocker_id:id===15 ? 11 : id>15 ? 1 : null,blocking_subject:id<=14 ? [11,12,13,14] : null});
        }
        insert("state_acknowledgements",115,{acknowledged_at:195,acknowledged_by:"operator"});
        insert("item_state_changes",125,{item_id:15,at:200,state:"enrolled",disposition:"blocked",reason:"no producer in range",blocking_subject:"new-package"});
        receive(new MessageEvent("patch",{lastEventId:"fixture:3",data:JSON.stringify({version:3,generated_at:201,actions:Object.fromEntries([11,12,13,14,15,16,17].map(id=>[id,["acknowledge"]])),rows})}));
        location.hash="#/";
    })()`);
    await waitFor('$("gcount").textContent==="Published" && $("tl-matrix").textContent.includes("leaf")');
    const removal = "Packages "+"d".repeat(40)+" · unregistered library";
    await evaluate('$("dd").open=true');
    await waitFor('document.querySelector(".wave-history")!==null');
    await seek(145);
    assert(!(await evaluate('document.querySelector(".wave-history").textContent')).includes(removal));
    await seek(146);
    assert((await evaluate('document.querySelector(".wave-history tbody tr:last-child").textContent')).includes(removal));
    await seek(192);
    const groups = await evaluate(`Array.from($("attention").lastChild.children,r=>[r.dataset.key,r.textContent])`);
    assert.deepEqual(groups.filter(([key])=>key.startsWith("group/")).map(([key])=>key).sort(),
        ["group/cycle · a/1/native / b/1/native / c/1/native / d/1/native","group/dependency lacks openwrt_register · library"]);
    const start=groups.findIndex(([key])=>key==="group/cycle · a/1/native / b/1/native / c/1/native / d/1/native");
    assert.deepEqual(groups.slice(start+1,start+6).map(([key])=>key).sort(),["a","b","c","d","leaf"].map(n=>n+"/1/native"));
    assert.deepEqual(groups.filter(([key])=>["one/1/native","two/1/native"].includes(key)).map(([,label])=>label.includes("Retry")),[false,false]);
    await seek(195);
    assert(!await evaluate('$("attention").textContent.includes("leaf/1/native")'));
    await seek(200);
    assert(await evaluate('$("attention").textContent.includes("leaf/1/native") && $("attention").textContent.includes("no producer in range · new-package")'));
    assert(await evaluate('$("ack-selected").disabled && [...$("attRows").querySelectorAll("input")].every(box=>box.disabled)'));
    await evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))');
    await evaluate('location.hash="#/dispatch"');
    await waitFor('$("timeline").hidden');
    await evaluate('location.hash="#/"');
    await waitFor('!$("liveTag").hidden && $("attRows").querySelector("input[data-key=group]")');
    const selectionChecks = await evaluate(`(async()=>{
        const list=$("attRows"), boxes=()=>[...list.querySelectorAll('input[data-key="item"]:not(:disabled)')];
        const positions=()=>[...document.querySelectorAll('h1,h2,#zoom-bar,#gridbox')].map(e=>e.getBoundingClientRect().top);
        const initial=positions(), fullListHeight=list.clientHeight;
        const allVisible=list.clientHeight===list.scrollHeight && list.children.length>2;
        const group=list.querySelector('input[aria-label^="Select group cycle"]');
        group.click();
        const groupCount=$("ack-selected").textContent;
        const chosen=[];
        window.fetch=(url,options)=>{
            chosen.push(JSON.parse(options.body));
            return Promise.resolve(Response.json({message:"4 acknowledged, 0 skipped (state changed)"}));
        };
        $("ack-selected").click();
        await Promise.resolve();
        const items=boxes(), start=items[1], end=items.at(-1);
        start.closest(".brow").dispatchEvent(new MouseEvent("click",{bubbles:true}));
        end.closest(".brow").dispatchEvent(new MouseEvent("click",{bubbles:true,shiftKey:true}));
        const range=boxes().map(b=>b.checked);
        end.closest(".brow").dispatchEvent(new MouseEvent("click",{bubbles:true,metaKey:true}));
        const toggled=!end.checked;
        list.focus();
        list.dispatchEvent(new KeyboardEvent("keydown",{key:"a",ctrlKey:true,bubbles:true}));
        const all=boxes().every(b=>b.checked);
        const selectionShift=Math.max(...positions().map((n,i)=>Math.abs(n-initial[i])));
        receive(new MessageEvent("patch",{lastEventId:"fixture:4",data:JSON.stringify({version:4,generated_at:202,rows:{
            item_state_changes:[[[126],{item_id:15,at:202,state:"enrolled",disposition:"blocked",reason:"target missing"}]],
            state_acknowledgements:[[[116],{acknowledged_at:202,acknowledged_by:"operator"}]]
        },actions:{16:[]}})}));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const afterPatch=$("ack-selected").textContent, afterRemoval=list.clientHeight;
        $("ack-selected").click();
        list.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
        receive(new MessageEvent("patch",{lastEventId:"fixture:5",data:JSON.stringify({version:5,generated_at:203,rows:{
            item_state_changes:[[[127],{item_id:16,at:203,state:"enrolled",disposition:"blocked",reason:"target missing"}]]
        },actions:{16:["acknowledge"]}})}));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        return {groupCount,chosen,range,toggled,all,afterPatch,none:$("ack-selected").disabled,allVisible,
            shrank:afterRemoval<fullListHeight,scrolls:list.clientHeight===afterRemoval && list.scrollHeight>afterRemoval,
            selectionShift,focus:document.activeElement===list};
    })()`,true);
    assert.equal(selectionChecks.groupCount,"Acknowledge selected (4)");
    assert.deepEqual(selectionChecks.chosen[0].items.map(pair=>pair.state_change),[111,112,113,114]);
    assert.deepEqual(selectionChecks.range,[false,true,true,true,true,true,true]);
    assert(selectionChecks.toggled && selectionChecks.all && selectionChecks.none && selectionChecks.focus);
    assert.equal(selectionChecks.afterPatch,"Acknowledge selected (6)");
    assert.equal(selectionChecks.chosen[1].items.find(pair=>pair.item==="leaf/1/native").state_change,125);
    assert.equal(selectionChecks.selectionShift,0);
    assert(selectionChecks.allVisible && selectionChecks.shrank && selectionChecks.scrolls,
        "An attention list must open in full, shrink after removal and scroll on growth");

}
