import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";

// Render each revision's own assets against the same restored database. No production writes.
export async function compare({tab,openGuide,closeGuide,command,evaluate,route,capture,click,checkRows,routes,screenshots,benchmark}) {
    const samples=[];
    const read=fn=>evaluate(tab,"("+fn.toString()+")()");
    const sample=async (page,width)=>{
        const stats=await read(()=>{
            const main=document.querySelector("main");
            const count=sel=>[...main.querySelectorAll(sel)].filter(n=>n.checkVisibility()).length;
            const tracks=[...main.querySelectorAll(".repository-summary .pipeline,.coverage-row .pipeline")].filter(n=>n.checkVisibility());
            const spread=k=>tracks.length ? Math.max(...tracks.map(e=>e.getBoundingClientRect()[k]))-Math.min(...tracks.map(e=>e.getBoundingClientRect()[k])) : null;
            const cells=".cell,tbody tr,.failure,.node,.lane,.repository-summary,.version-summary";
            const visible=count(cells);
            const layout=()=>document.documentElement.scrollHeight;
            const measure=fn=>{
                const t=performance.now();
                fn();
                layout();
                return +(performance.now()-t).toFixed(2);
            };
            const old=$("content-section").offsetHeight;
            const data={content:old,pageHeight:layout(),dom:main.querySelectorAll("*").length,hidden:main.querySelectorAll("*").length-count("*"),
                visible,hiddenRecords:main.querySelectorAll(cells).length-visible,groups:count("details>summary"),cells:count(".matrix .cell"),
                tracks:tracks.length,leftSpread:spread("left"),rightSpread:spread("right")};
            data.initial=measure(()=>{ $("content").replaceChildren(); $("history").replaceChildren(); render(); });
            data.updates=Array.from({length:5},()=>measure(()=>{ snapshot.generated_at++; render(); }));
            const controls=main.querySelectorAll(".repository-summary button,summary.repository-summary,#content details>summary,summary#history-title");
            const toggle=[...controls].find(n=>n.checkVisibility() && !n.parentElement.open);
            if (toggle) {
                data.control=toggle.parentElement.className || toggle.parentElement.id;
                data.expand=measure(()=>{ toggle.click(); render(); });
                data.collapse=measure(()=>{ toggle.click(); render(); });
            }
            return data;
        });
        await command("HeapProfiler.collectGarbage",{},tab.sid);
        const heap=await command("Runtime.getHeapUsage",{},tab.sid);
        samples.push({page,width,...stats,heap:heap.usedSize});
    };
    await read(()=>events.close());
    for (const width of [390,768,1440]) {
        // The first click on an old Wave left an explicit collapsed preference after
        // measuring its cost. Each width must start with the actual defaults.
        await read(()=>expanded.clear());
        tab.width=width;
        await command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
        for (const [page,hash] of routes) {
            await route(tab,page==="publication" ? "#/publication/202" : hash);
            if (page==="repository" || page==="wave") { await capture(tab,benchmark+"-"+page+"-"+width,true); }
            await sample(page,width);
        }
    }
    if (benchmark==="working") {
        await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"}]},tab.sid);
        for (const width of [1440,768,390]) {
            tab.width=width;
            await command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
            for (const [page,hash] of routes) {
                await route(tab,page==="publication" ? "#/publication/202" : hash);
                await checkRows(tab,page+" dark");
                await capture(tab,"dark-"+page+"-"+width,true);
                const reader=await openGuide(tab,page);
                await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"}]},reader.sid);
                await capture(reader,"reader-"+page+"-"+width,true);
                await closeGuide(reader);
            }
        }
        await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"light"}]},tab.sid);
        tab.width=1440;
        await command("Emulation.setDeviceMetricsOverride",{width:1440,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
    }
    await route(tab,"#/");
    for (const size of [60,360]) {
        await evaluate(tab,`(()=>{
            const {repositories,builds}=pageHistory, first=repositories[0];
            const base=builds.find(b=>b.stage==="published");
            for (let i=repositories.length;i<${size};i++) {
                const name="lab/automation-"+i;
                repositories.push({...first,id:9000+i,name,declaration:{title:name}});
                builds.push({...base,id:name+"/1.0.0/amd64",item_id:9000+i,release:name+"/1.0.0",repo:name});
            }
            render();
        })()`);
        await sample("repositories-"+size,1440);
    }
    if (benchmark==="working") {
        assert(samples.slice(-2).every(m=>m.visible<10));
        await capture(tab,"settled-360",true);
        await click(tab,"#locate");
        await command("Input.insertText",{text:"automation-359"},tab.sid);
        assert.equal(await read(()=>document.querySelectorAll(".repository-summary").length),1);
        await capture(tab,"found-359",true);
        const userAction=async (selector,expected)=>{
            const start=performance.now();
            await click(tab,selector);
            const rendered=await evaluate(tab,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(document.querySelectorAll(".repository-summary").length))))',true);
            assert.equal(rendered,expected);
            return +(performance.now()-start).toFixed(2);
        };
        const revealAll=await userAction("#all-repos",360);
        const fold=await userAction("#all-repos",1);
        await writeFile(join(screenshots,"interaction.json"),JSON.stringify({revealAll,fold},null,2)+"\n");
        await read(()=>{
            const {builds,repositories}=pageHistory;
            const template=builds.find(b=>b.stage==="published");
            // Exercise the estimates as well as the empty runner tracks observed on the restore.
            const present=currentTime();
            const jobs=builds.filter(b=>b.current && b.stage==="published").slice(0,2);
            snapshot.last_build_seconds=Object.fromEntries(jobs.map(b=>[b.package+"/"+b.target,1200]));
            pageHistory.slots=jobs.map((b,i)=>({...b.current,kind:"build",dispatched_at:present-1010,
                claimed_at:present-(i ? 999 : 9),completed_at:null}));
            repositories.length=2;
            pageHistory.builds=Array.from({length:1001},(_,i)=>({...template,repo:repositories[Number(i===1000)].name,
                release:"tool/1",stage:i===1000 ? "published" : "built",item_id:19000+i}));
        });
        const digits=[];
        for (const width of [320,375,390,600,601,760,761,768,900,901,1100,1440]) {
            await command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
            tab.width=width;
            const positions=await read(()=>{
                const rect=n=>n.getBoundingClientRect();
                return [9,10,99,100,999,1000].map(n=>{
                    for (const [i,slot] of pageHistory.slots.entries()) { slot.claimed_at=currentTime()-(i ? 1 : n); }
                    pageHistory.builds.forEach((b,i)=>{ b.stage=i<n || i===1000 ? "published" : "built"; });
                    render();
                    const row=document.querySelector(".repository-summary"), count=row.querySelector(".cnt");
                    const track=rect(row.querySelector(".pipeline")), name=rect(row.querySelector(".name"));
                    const range=document.createRange();
                    range.selectNodeContents(count);
                    const runners=[...document.querySelectorAll(".lane .lb")].filter(n=>n.checkVisibility());
                    return {ratio:count.innerText,lanes:runners.length,geometry:[rect(row).height,name.x,track.x,track.right,track.width,
                        rect(count).x,rect(count).right,rect(range).right,rect(row.querySelector(".results")).x,
                        ...runners.flatMap(n=>[rect(n).left,rect(n).right,rect(n).width,rect(n.nextElementSibling).right])],
                        overflow:count.scrollWidth-count.clientWidth};
                });
            });
            assert.deepEqual(positions.map(x=>x.ratio),[9,10,99,100,999,1000].map(n=>n+"/1000"));
            const delta=Math.max(...positions.flatMap(row=>row.geometry.map((x,i)=>Math.abs(x-positions[0].geometry[i]))));
            assert(delta<=1 && positions.every(p=>p.overflow<=1 && p.lanes===2),JSON.stringify({width,positions}));
            await checkRows(tab,"digits");
            digits.push({width,delta,positions});
        }
        await writeFile(join(screenshots,"digits.json"),JSON.stringify(digits,null,2)+"\n");
    }
    await writeFile(join(screenshots,"comparison.json"),JSON.stringify(samples,null,2)+"\n");
}
