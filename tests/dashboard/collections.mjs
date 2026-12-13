import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";

// Isolated browser projections. No fixture command ever uses a historical production identity.
export async function collections({open,route,evaluate,command,capture,close,screenshots,routes}) {
    const tab=await open("#/",1440,true);
    const read=fn=>evaluate(tab,"("+fn.toString()+")()");
    const measures=[], matrices=[];
    async function compareMatrices(page) {
        await read(()=>{ $("content").querySelectorAll(".distribution").forEach(box=>box.open=true); render(); });
        for (const width of [390,768,900,901,1440]) {
            tab.width=width;
            await command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
            await evaluate(tab,'new Promise(resolve=>requestAnimationFrame(()=>{render();resolve(true)}))',true);
            const sample=await read(()=>{
                const tables=[...$("content").querySelectorAll(".matrix")].filter(t=>t.checkVisibility());
                const centers=[], sizes=[], heights=[], offsets=[], steps=[], identities=new Set(), errors=[];
                const span=list=>list.length ? Math.max(...list)-Math.min(...list) : 0;
                for (const grid of tables) {
                    const headers=[...grid.tHead.rows[0].cells];
                    const column=headers.map(th=>th.getBoundingClientRect().x+th.offsetWidth/2);
                    for (let i=1;i<headers.length;i++) {
                        (centers[i-1]??=[]).push(column[i]);
                        const range=document.createRange();
                        range.selectNodeContents(headers[i]);
                        const label=range.getBoundingClientRect();
                        offsets.push(Math.abs(label.x+label.width/2-column[i]));
                        if (i>1) { steps.push(column[i]-column[i-1]); }
                    }
                    for (const row of grid.tBodies[0].rows) {
                        const rect=row.getBoundingClientRect();
                        heights.push(rect.height);
                        for (const a of row.querySelectorAll(".cell")) {
                            const r=a.getBoundingClientRect(), i=a.parentElement.cellIndex;
                            sizes.push(r.width,r.height);
                            offsets.push(Math.abs(r.x+r.width/2-column[i]),Math.abs(r.y+r.height/2-rect.y-rect.height/2));
                            const b=pageHistory.builds.find(x=>a.title.startsWith(x.id+" · "));
                            if (!b || !headers[i].textContent.includes(b.architecture) || !decodeURIComponent(a.hash).startsWith("#/build/"+b.id)) { errors.push(a.title); }
                            identities.add(a.hash);
                        }
                    }
                }
                return {tables:tables.length,records:sizes.length/2,targets:identities.size,errors,centers:centers.map(c=>c[0]),square:sizes[0],
                    rowHeight:heights[0],pitch:steps[0],gap:steps[0]-sizes[0],verticalGap:heights[0]-sizes[0],
                    deviation:Math.max(...centers.map(span),...offsets,span(heights),span(steps),span(sizes)),overflow:document.documentElement.scrollWidth>innerWidth};
            });
            assert(sample.tables>=2 && sample.records && !sample.errors.length && sample.deviation<=1 && !sample.overflow,page+" "+width+" "+JSON.stringify(sample).slice(0,800));
            matrices.push({page,width,...sample});
            if (page==="release" || width===1440) { await capture(tab,"aligned-"+page+"-"+width,true); }
        }
        assert.equal(new Set(matrices.filter(m=>m.page===page).map(m=>m.targets)).size,1,page);
    }
    async function sample(page,width,hash) {
        tab.width=width;
        await command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
        if (hash) { await evaluate(tab,`history.replaceState(null,"",location.pathname+${JSON.stringify(hash)}); navigate()`,true); }
        await evaluate(tab,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{window.scrollTo(0,0);resolve(true)})))',true);
        const metrics=await read(()=>{
            const visible=selector=>Array.from(document.querySelectorAll(selector)).filter(n=>n.checkVisibility());
            const count=selector=>visible(selector).length;
            return {height:document.documentElement.scrollHeight,content:$("content-section").offsetHeight,
                history:$("history-section").offsetHeight,relations:$("relations").offsetHeight,
                groups:count("main details>summary"),records:count("main tbody tr,.failure,.node,.relation,.lane,.repository-summary,.cells .cell,.frozen-inputs a"),
                targetCells:count(".matrix .cell"),scrollWidth:document.documentElement.scrollWidth};
        });
        assert(metrics.scrollWidth<=width,page+" "+JSON.stringify(metrics));
        measures.push({page,width,...metrics});
        await capture(tab,"default-"+page+"-"+width,true);
    }
    const largest=await read(()=>snapshot.tries.filter(t=>t.publication_id).sort((a,b)=>b.publishes.length-a.publishes.length)[0].publication_id);
    for (const [page,hash] of routes) {
        for (const width of [1440,768,390]) { await sample(page,width,page==="publication" ? "#/publication/"+largest : hash); }
        if (page==="release") {
            assert(await read(()=>$("hlRest").innerText.includes("25 of 25 published") &&
                $("content").querySelectorAll(":scope > details").length===5 && !$("content").querySelector("details[open]")));
        }
        if (page==="wave") {
            console.log("Recorded branch sizes",await read(()=>[...document.querySelectorAll(".cause-tree ul")].map(u=>u.children.length).sort((a,b)=>b-a).slice(0,10)));
        }
        if (page==="publication") {
            assert(await read(()=>$("content").querySelectorAll(".operation details").length===4 &&
                !$("content").querySelector(".cell") && $("kpi").innerText.includes("Unknown")));
            assert(await read(()=>!$("history-section").open && ![...$("history").querySelectorAll("tbody tr")].some(n=>n.checkVisibility())));
            await read(()=>{ $("content").querySelector(".operation summary").click(); render(); });
            assert(await read(()=>$("content").querySelector(".cell").checkVisibility() && document.documentElement.scrollWidth<=innerWidth));
            assert(await read(()=>$("content").querySelector('.operation td[aria-label="No entry in this group"]').checkVisibility()));
            await capture(tab,"operation-expanded",true);
            await read(()=>{ document.querySelectorAll(".operation details").forEach(box=>box.open=true); render(); });
            assert.equal(await read(()=>$("content").querySelectorAll(".cell.unknown").length),37);
        }
        if (["release","repository","publication"].includes(page)) { await compareMatrices(page); }
    }
    await writeFile(join(screenshots,"matrices.json"),JSON.stringify(matrices,null,2)+"\n");
    await route(tab,"#/release/core-ci/2.2.1");
    const rows=JSON.parse(await readFile(new URL("wave6.json",import.meta.url)));
    // Wave 6, 2026-12-13 13:10:12 CET. Use recorded dispatch, claim, completion and publication times only.
    await evaluate(tab,`(()=>{
        events.close();
        const t=1797163812, name="core-ci/2.3.1", wave={id:6,kind:"admission",at:1797162405,release_id:33,running:true,attempts:[],items:[],state_changes:[]};
        const targets=${JSON.stringify(rows)};
        const builds=targets.map(([target,item_id,id,number,distribution,platform,architecture,start,claim,end,published])=>{
            const meta={id,item_id,number,waves:[6],kind:"build"};
            const current={id,try:number,dispatched_at:start,claimed_at:claim,completed_at:end<=t?end:null,waves:[6],kind:"build"};
            const stage=published && published<=t ? "published" : end<=t ? "built" : "build_running";
            const b={id:name+"/"+target,package:"core-ci",repo:"SNodeC/core-ci",version:"2.3.1",release:name,release_id:33,
                item_id,target_id:pageHistory.targets.find(o=>o.name===target).id,target,distribution,platform,architecture,stage,current,tries:[meta],changes:[],actions:[]};
            pageHistory.directory.set(id,meta);
            pageHistory.items.set(item_id,b);
            pageHistory.attempts.set(id,current);
            wave.items.push(item_id);
            wave.attempts.push(id);
            return b;
        });
        pageHistory.releases.push({id:name,release_id:33,package:"core-ci",version:"2.3.1",repository:"SNodeC/core-ci"});
        snapshot.waves[6]=wave;
        pageHistory.waves.push(wave);
        pageHistory.builds.push(...builds);
        pageHistory.slots=builds.filter(b=>b.stage==="build_running").map(b=>b.current);
        snapshot.generated_at=t;
        receivedAt=performance.now();
        history.replaceState(null,"","#/release/"+name);
        $("content").replaceChildren();
        route=parseRoute();
        render();
        document.querySelector(".live").prepend("Wave 6 replay ·");
    })()`);
    assert(await read(()=>$("hlRest").textContent.includes("20 of 25 published")));
    for (const width of [1440,768,390]) { await sample("wave6",width); }
    const release=await read(()=>{
        const cells=[...$("content").querySelectorAll(".cell")];
        const facts=$("content").querySelector(".exceptions");
        return {unique:new Set(cells.map(c=>c.hash)).size,visible:cells.filter(c=>c.checkVisibility()).length,
            outstanding:cells.filter(c=>c.checkVisibility() && !c.matches(".published")).map(c=>c.hash.split("/")[4]).sort(),
            linked:cells.every(c=>c.hash.endsWith("/try/1") && c.ariaLabel.includes("wave №6")),
            shared:[...document.querySelectorAll('main a[href="#/wave/6"]')].filter(a=>a.checkVisibility()).length,
            work:facts.innerText,aboveFold:facts.getBoundingClientRect().bottom<=innerHeight};
    });
    assert.equal(release.unique,12);
    const all=await read(()=>{
        const boxes=[...document.querySelectorAll("#content details:not([open])")];
        boxes.forEach(b=>b.open=true);
        render();
        const cells=[...$("content").querySelectorAll(".cell")];
        boxes.forEach(b=>b.open=false);
        render();
        return new Set(cells.filter(c=>c.hash.endsWith("/try/1") && c.ariaLabel.includes("wave №6")).map(c=>c.hash)).size;
    });
    assert.equal(all,25);
    assert.equal(release.visible,12);
    assert(release.linked && release.aboveFold && release.shared===1,JSON.stringify(release));
    assert.deepEqual(release.outstanding,["debian-forky-armhf","debian-forky-riscv64","debian-sid-armhf","debian-sid-riscv64","debian-trixie-armhf"]);
    assert(release.work.includes("Building") && release.work.includes("sid · riscv64") && release.work.includes("To publish"));
    // A changed presentation projection only. No action gets sent to the daemon.
    const transition=await read(()=>{
        const box=$("content").querySelector("details[open]"), summary=box.firstChild;
        summary.click();
        summary.focus();
        const b=pageHistory.builds.find(x=>x.release==="core-ci/2.3.1" && x.stage==="build_running");
        Object.assign(b,{stage:"failed",attention:true,reason:"Compiler error",actions:["retry"]});
        render();
        const stable=!box.open && document.activeElement===summary && summary.innerText.includes("needs attention");
        const visible=!$("attention").hidden && $("attRows").querySelector("a").checkVisibility();
        const focus=$("attRows").querySelector("a").hash;
        summary.click();
        render();
        return {stable,visible,focus,open:box.open,failed:box.querySelector(".failed.cell").checkVisibility()};
    });
    assert.deepEqual(transition,{stable:true,visible:true,focus:"#/build/core-ci/2.3.1/debian-sid-riscv64",open:true,failed:true});
    const sparse=await read(()=>{
        const siblings=pageHistory.builds.filter(b=>b.release==="core-ci/2.3.1" && b.distribution==="Debian");
        siblings[0].stage="unsupported";
        $("unsupported").open=true;
        pageHistory.builds=pageHistory.builds.filter(b=>b!==siblings[1]);
        render();
        return {absent:$("content").querySelectorAll('td[aria-label="No target configured"]').length,
            unsupported:$("content").querySelectorAll(".cell.unsupported").length,
            supported:$("hlRest").innerText.includes("of 23 published"),other:$("unsupported").querySelectorAll(".cell.unsupported").length};
    });
    assert.deepEqual(sparse,{absent:1,unsupported:1,supported:true,other:1});
    // This tab has no event stream. Never submit the projected states to a server.
    const impact=await read(()=>{
        const root=pageHistory.builds.find(b=>b.release==="core-ci/2.3.1" && b.attention);
        Object.assign(root,{actions:["retry","acknowledge"],changes:[{id:98000}]});
        for (let i=1;i<=100;i++) {
            const b={...root,stage:"blocked",item_id:98000+i,id:"core-ci/2.3.1/lab-"+i,blocker:root.id,
                actions:["acknowledge"],reason:"Waiting for the failed build",changes:[{id:98000+i}],current:null,tries:[]};
            pageHistory.builds.push(b);
            pageHistory.items.set(b.item_id,b);
        }
        render();
        const group=$("attRows").querySelector(".failure-group"), toggle=group.querySelector("summary");
        const result={roots:$("attRows").children.length,initial:group.querySelectorAll(".failure").length,
            summary:toggle.innerText.includes("100 blocked targets")};
        toggle.click();
        render();
        result.open=group.querySelectorAll(".consequence").length;
        result.selected=selectedFailures.size;
        group.querySelector(".consequence input").click();
        toggle.click();
        render();
        result.folded=toggle.innerText.includes("1 selected") && document.querySelectorAll(".selection a").length===1;
        group.querySelector(":scope>label input").click();
        result.review=document.querySelectorAll(".selection a").length;
        pageHistory.items.get(98001).changes.push({id:99000});
        render();
        result.changed=selectedFailures.size===100 && !selectedFailures.has(98001) && !document.querySelector('.selection a[href*="lab-1/"]');
        return result;
    });
    assert.deepEqual(impact,{roots:1,initial:1,summary:true,open:100,selected:0,folded:true,review:101,changed:true});
    await writeFile(join(screenshots,"selection.json"),JSON.stringify(impact,null,2)+"\n");
    await writeFile(join(screenshots,"collections.json"),JSON.stringify(measures,null,2)+"\n");
    await close(tab);
}
