import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";

// Compare identities in rendered cards with their committed rows and directory.
function measure() {
    const main=document.querySelector("main");
    const visible=selector=>[...main.querySelectorAll(selector)].filter(n=>n.getClientRects().length);
    const boxes=selector=>visible(selector).map(e=>e.getBoundingClientRect());
    const tracks=boxes('[data-key="matrix"] .dataline .repoTrack');
    const distributions=boxes(".distributionPane .dataline .repoTrack");
    const cells=visible("[data-spot]");
    const span=(rects,key)=>rects.length ? Math.max(...rects.map(r=>r[key]))-Math.min(...rects.map(r=>r[key])) : 0;
    const squares=cells.map(e=>e.getBoundingClientRect());
    const dev=Math.max(...["left","width","right"].map(k=>Math.max(span(tracks,k),span(distributions,k))),span(squares,"width"),span(squares,"height"));

    return {page,width:innerWidth,overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
        visible:visible(".dataline,.row,.trackrow,[data-spot]").length,dom:main.querySelectorAll("*").length,
        groups:visible("details>summary").length,tracks:tracks.length,deviation:dev,cells:cells.length,
        invalid:cells.filter(e=>e.hash!=="#build/"+e.dataset.spot || !e.dataset.tip || !e.ariaLabel).map(e=>e.dataset.spot),
        targets:cells.map(e=>e.dataset.spot).sort(),scroll:scrollY};
}

// Only measure a hydrated view. Keep the synthetic cardinality probe synchronous
// so no synthetic row can reach navigation, the stream or an operator command.
function costs(size) {
    const main=document.querySelector("main");
    const saved=client.db;
    const time=fn=>{
        const start=performance.now();
        fn();
        main.getBoundingClientRect();

        return performance.now()-start;
    };
    const stats={content:main.scrollHeight,pageHeight:document.documentElement.scrollHeight};
    try {
        if (size) {
            client.db={...saved};
            for (const table of ["repositories","packages","releases","items"]) {
                client.db[table]=new Map(saved[table]);
            }
            const i=R("items").find(row=>row.state==="published" && !rel(D,row).check_number);
            const l=rel(D,i);
            for (let n=R("repositories").length;n<size;n++) {
                const id=-1-n,name="probe-"+n;
                const copies={repositories:{...repo(D,l),name:"lab/"+name},packages:{...pkg(D,l),repository_id:id,name},
                    releases:{...l,package_id:id},items:{...i,release_id:id}};
                for (const [table,row] of Object.entries(copies)) {
                    client.db[table].set(rowKey([id]),{...row,id});
                }
            }
        }
        stats.initial=time(()=>{ main.replaceChildren(); render(true,true); });
        stats.updates=Array.from({length:5},()=>time(()=>render(false,true)));
        stats.tracks=main.querySelectorAll('[data-key="matrix"] .dataline .repoTrack').length;
        const toggle=[...main.querySelectorAll("details:not([open])>summary")].find(n=>n.checkVisibility());
        if (toggle) {
            stats.expand=time(()=>toggle.click());
            stats.collapse=time(()=>toggle.click());
        }
    } finally {
        if (size) {
            client.db=saved;
            render(true,true);
        }
    }

    return stats;
}

export async function collections({tab,routes,route,click,key,command,evaluate,waitFor,capture,report,mode,benchmark,screenshots}) {
    const read=fn=>evaluate(tab,"("+fn.toString()+")()");
    const samples=[],comparison=[];
    const resize=async width=>{
        tab.width=width;
        await command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
        await evaluate(tab,"new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",true);
    };

    const benchmarkView=async (sample,size=0)=>{
        const stats=await evaluate(tab,"("+costs.toString()+")("+size+")");
        const heap=await command("Runtime.getHeapUsage",{},tab.sid);
        if (size) { assert.equal(stats.tracks,size); }
        comparison.push({...sample,...stats,heap:heap.usedSize});
    };

    for (const width of [1440,901,900,768,390]) {
        await resize(width);
        const pages=[900,901].includes(width)?routes.slice(0,3):routes;
        for (const [page,hash] of pages) {
            const start=tab.requests.size;
            await route(tab,hash);
            const sample=await read(measure);
            const reads=[...tab.requests.values()].slice(start).filter(r=>r.url.includes("/api/"));
            report.navigation.push({page,width,paths:reads.map(r=>r.url.slice(r.url.indexOf("/api/"))),bytes:reads.reduce((n,r)=>n+r.bytes,0)});
            assert(reads.every(r=>r.method==="GET" && /\/api\/(builds|tries|publications|waves)\//.test(r.url)),page);
            assert.equal(sample.scroll,0);
            assert.equal(sample.overflow,0,JSON.stringify(sample));
            assert.deepEqual(sample.invalid,[]);
            assert(sample.deviation<=1,JSON.stringify(sample));
            if (page==="overview") {
                assert.equal(sample.tracks,await read(()=>R("repositories").length));
                assert(await read(()=>!$("#help") && !document.querySelector('[data-act="simulation"]')));
            } else if (page==="release" || page==="repository") {
                const expected=await read(()=>rlist(page==="release"?H("releases",id):latestRel(D,id)).map(i=>String(i.id)).sort());
                assert(expected.length);
                assert.deepEqual(sample.targets,expected);
            } else if (page==="build") {
                assert(await read(()=>M.tries.filter(t=>t.item_id===id).every(t=>document.querySelector('main a[href="#try/'+t.id+'"]'))));
            } else if (page==="wave") {
                assert(await read(()=>M.waves[id].attempts.every(n=>document.querySelector('details[data-key="wat'+n+'"]'))));
            } else if (page==="publication") {
                const entries=await read(()=>publicationFacts(H("publications",id)).entries.length);
                assert.equal(await read(()=>document.querySelectorAll('main [data-key^="entry"]').length),entries);
                if (mode==="live") { assert.equal(entries,1); }
            }

            samples.push(sample);
            if (benchmark==="working") { await benchmarkView(sample); }
            if (mode==="measure") { await capture(tab,page+"-"+width,true); }
        }
    }
    await writeFile(join(screenshots,"collections.json"),JSON.stringify(samples,null,2)+"\n");
    if (mode==="live") {
        await route(tab,"#home");
        assert(await read(()=>roots().some(g=>g.open && g.children.length===2 && next(g.root).includes("Compiler failed"))));
        const compact=await evaluate(tab,"matchMedia('(max-width:1050px)').matches");
        if(compact){await click(tab,'.global summary');}
        await click(tab,'[data-act="search"]');
        await waitFor(tab,'dialog.open && document.activeElement.id==="query"');
        await key(tab,"Escape",27);
        await waitFor(tab,compact?'!dialog.open && document.activeElement.matches(".global summary")':'!dialog.open && document.activeElement.dataset.act==="search"');
        await click(tab,'.navToggle');
        await waitFor(tab,'activeMenu==="menu" && document.querySelector("#primaryNavigation").contains(document.activeElement)');
        await key(tab,"Escape",27);
        await waitFor(tab,'!activeMenu && document.activeElement.matches(".navToggle")');

        await route(tab,"#attention");
        assert(await read(()=>document.querySelectorAll("[data-select]").length>=3));
        await click(tab,"[data-select]");
        const choice=await read(()=>json([...selected]));
        await route(tab,routes[3][1]);
        await evaluate(tab,"history.back()");
        await waitFor(tab,"page==='attention' && selected.size===1");
        assert.equal(await read(()=>json([...selected])),choice);

        await route(tab,routes[2][1]);
        assert.equal(await read(()=>rlist(H("releases",id)).filter(i=>stage(i)==="Unsupported").length),39);
        const point=await read(()=>{
            const a=document.querySelector("[data-spot]");
            a.scrollIntoView({block:"center"});
            const b=a.getBoundingClientRect();

            return {x:b.x+b.width/2,y:b.y+b.height/2,id:a.dataset.spot};
        });
        await command("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:1},tab.sid);
        await command("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:point.x,y:point.y}]},tab.sid);
        await command("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},tab.sid);
        await waitFor(tab,"page==='build' && id==="+point.id);
        await command("Emulation.setTouchEmulationEnabled",{enabled:false},tab.sid);
        await route(tab,routes[3][1]);
        const tries=await read(()=>M.tries.filter(t=>t.item_id===id).sort(by("number")));
        assert(tries.length>=5);
        await route(tab,"#try/"+tries[2].id);
        assert(await read(()=>H("attempts",id).outcome==="failed" && $("main").innerText.includes("seed compilation failed")));
        await route(tab,"#try/"+tries[3].id);
        assert.equal(await read(()=>frozenIds(D,H("attempts",id)).length),4);
        await click(tab,'details[data-key^="frozen"] summary');
        assert.equal(await read(()=>document.querySelectorAll('details[open] [data-key^="bind"] a').length),4);
        await route(tab,"#try/"+tries[4].id);
        assert(await read(()=>H("attempts",id).outcome==="built" && document.querySelector('details[data-key^="split"]')!==null));
        await route(tab,"#publications/"+await read(()=>publicationIndex()[0].id));
        assert(await read(()=>restoreIndex().some(r=>r.status==="restored")));
        const restored=await read(()=>restoreIndex().find(r=>r.status==="restored").id);
        assert(await read(()=>document.querySelector('a[href="#restore/'+restoreIndex().find(r=>r.status==="restored").id+'"]')!==null));
        await route(tab,"#restore/"+restored);
        await waitFor(tab,'H("restores",id)?.status==="restored"');
        assert(await read(()=>$("main").innerText.includes("Restored") && $("main").innerText.includes("Restore target")));
    }
    await resize(1440);
    if (benchmark==="working" || mode==="live") {
        await route(tab,"#home");
        const count=await read(()=>R("repositories").length);
        for (const size of [60,360]) {
            if (size>=count) { await benchmarkView({page:"repositories-"+size,width:1440},size); }
        }
        assert.equal(await read(()=>R("repositories").length),count);
        await writeFile(join(screenshots,"comparison.json"),JSON.stringify(comparison,null,2)+"\n");
    }
}
