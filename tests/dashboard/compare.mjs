import {writeFile} from "node:fs/promises";
import {join} from "node:path";

// Render each revision's own assets against the same restored database. No production writes.
export async function compare({tab,command,evaluate,route,capture,routes,screenshots,benchmark}) {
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
    await writeFile(join(screenshots,"comparison.json"),JSON.stringify(samples,null,2)+"\n");
}
