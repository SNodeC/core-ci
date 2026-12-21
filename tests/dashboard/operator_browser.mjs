// Disposable loopback reader. No external service, credentials or command endpoint.
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

const data=process.env.CORECI_OPERATOR_ROWS;
const example=JSON.parse(readFileSync(new URL("../../docs/dashboard-api/writer.json",import.meta.url))).after;
const full=data?JSON.parse(readFileSync(join(data,"baseline.json"))):example;
const snapshot={...example,...full,run:"fixture",version:1};
const pub=data?520:1,wave=data?26:2;
const release=scopeId();
function scopeId() {
    const counts=new Map();
    for(const [,item] of snapshot.rows.items) {
        counts.set(item.release_id,(counts.get(item.release_id)||0)+1);
    }
    return [...counts].sort((a,b)=>b[1]-a[1])[0][0];
}
const scope=structuredClone(snapshot);
snapshot.rows.publications=snapshot.rows.publications.filter(([[n]])=>n!==pub);
snapshot.publication_ids.push(...Array.from({length:6},(_,n)=>5000+n));
const profile=mkdtempSync(join(tmpdir(),"operator-"));
const chrome=spawn(process.env.CHROME_BIN||"google-chrome",["--headless","--disable-background-networking","--no-first-run",
    "--user-data-dir="+profile,"--remote-debugging-pipe","about:blank"],{stdio:["ignore","ignore","ignore","pipe","pipe"]});
let serial=0,buffer="",sessionId,stream,version=1;
const pending=new Map(),errors=[],reads=[],metrics=[];
chrome.stdio[4].setEncoding("utf8").on("data",chunk=>{
    const messages=(buffer+chunk).split("\0");
    buffer=messages.pop();
    for(const text of messages) {
        const message=JSON.parse(text);
        if(message.method==="Runtime.exceptionThrown") {
            errors.push(message.params.exceptionDetails.exception?.description);
        }
        if(pending.has(message.id)) {
            pending.get(message.id)(message.result);
            pending.delete(message.id);
        }
    }
});

function command(method,params={}) {
    const id=++serial;
    chrome.stdio[3].write(JSON.stringify({id,method,params,sessionId})+"\0");
    return new Promise(resolve=>pending.set(id,resolve));
}

async function evaluate(expression) {
    const result=await command("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    assert(!result.exceptionDetails,result.exceptionDetails?.exception?.description);
    return result.result.value;
}

async function wait(condition) {
    let ok=false;
    for(let n=0;n<150&&!ok;n++) {
        await delay(40);
        ok=await evaluate(condition);
    }
    assert(ok,condition+" "+errors.join());
}

const frame=(event,body)=>"event: "+event+"\nid: fixture:"+body.version+"\ndata: "+JSON.stringify(body)+"\n\n";
const server=createServer((req,res)=>{
    const file=req.url==="/"?"index.html":req.url.slice(1);
    assert.equal(req.method,"GET");
    if(file==="events") {
        stream=res;
        res.writeHead(200,{"Content-Type":"text/event-stream"});
        res.write(frame("snapshot",snapshot));
    } else if(["index.html","rows.js","timeline.js","app.js","style.css","geist-latin.woff2"].includes(file)) {
        res.setHeader("Content-Type",file.endsWith(".js")?"text/javascript":file.endsWith("css")?"text/css":file.endsWith("woff2")?"font/woff2":"text/html");
        res.end(process.env.CORECI_TEST_HEAD&&file.endsWith(".js")?execFileSync("git",["show","HEAD:app/dashboard/"+file]):
            readFileSync(new URL("../../app/dashboard/"+file,import.meta.url)));
    } else if(/^sample-(baseline|A|B)$/.test(file)&&data) {
        res.end(readFileSync(join(data,(file==="sample-baseline"?"sample":file.slice(7))+".json")));
    } else if(file.startsWith("api/")) {
        reads.push(file);
        const name=file.split("?")[0].slice(4).replace("/","");
        const found=data&&["waves26","publications520","dispatch-changes"].includes(name);
        const missing=name.startsWith("publications500");
        const response=name==="dispatch-changes"?{keys:{dispatch_changes:["id"]},rows:{}}:{keys:scope.keys,rows:scope.rows};
        const body=found?readFileSync(join(data,name+".json")):missing?"{}":JSON.stringify(response);
        setTimeout(()=>res.writeHead(missing?404:200,{"Content-Type":"application/json"}).end(body),180);
    } else {
        res.writeHead(404).end();
    }
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
const size=width=>command("Emulation.setDeviceMetricsOverride",{width,height:840,deviceScaleFactor:1,mobile:false});
const route=hash=>evaluate("location.hash="+JSON.stringify(hash));
const check=async (label,expression)=>{
    const pass=await evaluate(expression);
    console.log(pass?"PASS":"FAIL",label);
    if(!pass) { errors.push(label); }
};

try {
    const target=(await command("Target.getTargets")).targetInfos.find(t=>t.type==="page");
    sessionId=(await command("Target.attachToTarget",{targetId:target.targetId,flatten:true})).sessionId;
    await command("Runtime.enable");
    await size(1440);
    await command("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/#home"});
    await wait("typeof M!=='undefined'&&M?.run==='fixture'&&!!$('h1')");
    await check("home title","document.title==='core-ci · Overview'");
    for(const [hash,text] of [["publication/"+pub,"Publication #"+pub],["wave/"+wave+"/play","Wave #"+wave]]) {
        await route(hash);
        await wait("!!$('h1')&&$('h1').innerText.includes('Loading')");
        await evaluate("getSelection().selectAllChildren($('h1'))");
        for(let n=0;n<12;n++) {
            stream.write(frame("patch",{version:++version,capacity:10+n,generated_at:example.generated_at+n}));
            await delay(25);
        }
        await delay(400);
        await check("held route "+hash,"$('h1').innerText.includes("+JSON.stringify(text)+")&&!document.title.includes('Loading')&&M.version==="+version);
        await evaluate("getSelection().removeAllRanges();render(false,true)");
    }
    await wait("!!$('#cursor')");
    await check("Back label","$('[data-act=\"history:-1\"]').title.includes('Publication #"+pub+"')");
    await evaluate("$('#cursor').value=$('#cursor').max;$('#cursor').dispatchEvent(new Event('input',{bubbles:true}))");
    await check("direct end","playback.pos===playback.ticks.length-1&&+$('#cursor').value===playback.pos");
    await evaluate("handle('first');handle('next');handle('prev');handle('play')");
    await delay(580);
    await check("auto play","playback.pos>0&&playback.playing");
    await route("publications");
    await wait("page==='publications'");
    await check("return live and pinned hash","!playback&&location.hash==='#publications/5005'");
    await evaluate("getSelection().selectAllChildren($('h1'))");
    stream.write(frame("patch",{version:++version,publication_ids:[5006],generated_at:example.generated_at+80}));
    await delay(350);
    await check("page immobile","!$('[data-key=pub5006]')&&!!$('[data-key=pub5005]')");
    await check("live during hold","$('footer').innerText.includes(tm(displayTime(),false))&&transport==='live'");
    await evaluate("getSelection().removeAllRanges();render(false,true)");
    await check("applied page still pinned","!$('[data-key=pub5006]')&&!!$('[data-key=pub5005]')");
    await evaluate("history.back()");
    await wait("!!playback");
    await check("restored paused cursor","playback.pos>0&&!playback.playing");
    for(const width of [1440,390]) {
        await size(width);
        for(const hash of ["publications","outputs","release/"+release,"home"]) {
            await route(hash);
            await wait("page==="+JSON.stringify(hash.split("/")[0])+"&&!requestedFrame");
            await delay(300);
            if(hash.startsWith("release/")) {
                await evaluate("document.querySelectorAll('[data-spot]').item(rlist(H('releases',id)).length-1).focus()");
                await delay(150);
                await evaluate("document.dispatchEvent(new Event('scroll'))");
                await delay(130);
                await check("matrix focus after scroll "+width,"document.activeElement.matches('[data-spot]')&&!$('#tip').hidden&&$('#tip').textContent.includes('Build #'+document.activeElement.dataset.spot)");
            }
            metrics.push(await evaluate("({width:innerWidth,page,cells:document.querySelectorAll('[data-spot]').length,rows:document.querySelectorAll('main .row').length,dom:$('main').querySelectorAll('*').length,height:$('main').scrollHeight,overflow:document.documentElement.scrollWidth-innerWidth})"));
        }
    }
    if(process.env.CORECI_TEST_PROJECTIONS) {
        await route("controls");
        await wait("page==='controls'");
        await evaluate("navTrail.forEach(e=>e.view=null)");
        const samples=[];
        for(const name of ["baseline","A","B","B","A","baseline","A","baseline","B","B","baseline","A","baseline","B","A"]) {
            const timings=await evaluate(`(async()=>{
                const body=await fetch("/sample-${name}").then(r=>r.text());
                const text="event: snapshot\\nid: fixture:1\\ndata: "+body+"\\n\\n";
                const start=performance.now();
                if(!receive(text)){throw Error(streamError)}
                const installed=performance.now();
                bind();
                const bound=performance.now();
                const html=feedPane();
                const feed=performance.now();
                const batches=publications();
                const list=performance.now();
                return {install:installed-start,bind:bound-installed,feed:feed-bound,list:list-feed,chars:html.length+batches.length};
            })()`);
            await command("HeapProfiler.collectGarbage");
            const heap=await command("Runtime.getHeapUsage");
            samples.push({name,...timings,heap:heap.usedSize});
        }
        console.log("MEASURE",JSON.stringify(samples));
    }
    assert.equal(reads.filter(r=>r==="api/publications/"+pub).length,1);
    assert.equal(reads.filter(r=>r==="api/dispatch-changes").length,1);
    assert.equal(reads.filter(r=>r.startsWith("api/builds/")).length,0);
    assert(metrics.every(m=>m.overflow<=1));
    assert.deepEqual(errors,[]);
} finally {
    console.log(JSON.stringify({reads,metrics,errors}));
    server.closeAllConnections();
    server.close();
    chrome.kill();
    await once(chrome,"exit");
    rmSync(profile,{recursive:true,force:true});
}
