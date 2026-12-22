import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {createHmac} from "node:crypto";
import {request} from "node:https";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const [origin,profile,screenshots,buildId,publicationId,waveId,certificateKey,mode,liveWaveId,clockFile]=process.argv.slice(2);
assert.equal(new URL(origin).hostname,mode==="reference" ? "localhost" : "127.0.0.1");
const chrome=spawn(process.env.CHROME_BIN || "google-chrome",[
    "--headless","--no-first-run","--disable-background-networking","--ignore-certificate-errors-spki-list="+certificateKey,
    "--disable-background-timer-throttling","--disable-renderer-backgrounding","--disable-backgrounding-occluded-windows",
    "--remote-debugging-pipe","--user-data-dir="+profile
],{stdio:["ignore","ignore","inherit","pipe","pipe"]});
const benchmark=mode==="measure" && process.env.CORECI_DASHBOARD_BENCH;
const historical=benchmark && benchmark!=="working";
const ready='document.readyState==="complete" && typeof M!=="undefined" && M?.run && M===client.m && transport==="live" && !!document.querySelector("main h1")';
const settled=ready+' && !pendingView && !requestedFrame && $("main").ariaBusy==="false" && !$("main").innerText.includes("Loading history")';
let number=0,buffered="";
const pending=new Map(),tabs=new Map(),report={navigation:[],cache:[],layout:[],appearance:[],errors:[]};
chrome.stdio[4].setEncoding("utf8").on("data",chunk=>{
    const messages=(buffered+chunk).split("\0"); buffered=messages.pop();
    for (const text of messages) {
        const message=JSON.parse(text);
        if (pending.has(message.id)) {
            const {resolve,reject}=pending.get(message.id); pending.delete(message.id);
            if (message.error) { reject(new Error(message.error.message)); } else { resolve(message.result); }
        } else {
            const tab=tabs.get(message.sessionId), p=message.params;
            // A script-closed page can detach before replying to the very input that closed it.
            if (message.method==="Target.detachedFromTarget") {
                for (const [id,request] of pending) {
                    if (request.sessionId===p.sessionId) {
                        pending.delete(id);
                        if (tabs.get(p.sessionId)?.closing && request.method.startsWith("Input.")) {
                            console.log("Guide closed before",request.method,"returned");
                            request.resolve();
                        } else { request.reject(new Error("Page detached during "+request.method)); }
                    }
                }
            }
            if (tab && message.method==="Page.windowOpen") { tab.windowRequest=p; }
            if (tab && message.method==="Network.requestWillBeSent") {
                tab.requests.set(p.requestId,{method:p.request.method,url:p.request.url,bytes:0,decodedBytes:0});
                if (p.request.method==="POST") { tab.posts.push(new URL(p.request.url).pathname); }
            }
            if (tab && message.method==="Network.loadingFailed") {
                const r=tab.requests.get(p.requestId);
                if (r) { r.error=p.errorText; r.finished=true; }
                if (report.liveNetworkFailures && (r?.url.includes("/api/") || r?.url.includes("/events"))) {
                    const failure={path:new URL(r.url).pathname,error:p.errorText};
                    console.log("NETWORK",Date.now(),failure);
                    report.liveNetworkFailures.push(failure);
                }
            }
            if (tab && message.method==="Network.responseReceived") {
                if (tab.requests.get(p.requestId)?.method==="POST") { tab.postStatus=p.response.status; }
                Object.assign(tab.requests.get(p.requestId) || {},{status:p.response.status,cached:p.response.fromDiskCache || p.response.fromPrefetchCache,headers:p.response.headers,encoding:p.response.headers["Content-Encoding"] || p.response.headers["content-encoding"]});
            }
            if (tab && message.method==="Network.requestServedFromCache") { const r=tab.requests.get(p.requestId); if (r) { r.cached=true; } }
            if (tab && message.method==="Network.loadingFinished") { const r=tab.requests.get(p.requestId); if (r) { r.bytes=p.encodedDataLength; r.finished=true; } }
            if (tab && message.method==="Network.dataReceived") { const r=tab.requests.get(p.requestId); if (r) { r.decodedBytes+=p.dataLength; if (r.url.endsWith("/events")) { r.bytes+=p.encodedDataLength; } } }
            if (tab && message.method==="Fetch.requestPaused") {
                if (tab.assets && p.responseStatusCode!==200) { command("Fetch.continueRequest",{requestId:p.requestId},tab.sid); }
                else if (tab.assets) {
                    const {body,type}=tab.assets.get(new URL(p.request.url).pathname);
                    command("Fetch.fulfillRequest",{requestId:p.requestId,responseCode:200,responseHeaders:[{name:"Content-Type",value:type+"; charset=utf-8"}],body},tab.sid);
                }
                tab.paused=p.requestId;
                tab.intercepted=p.request;
                tab.interceptedStatus=p.responseStatusCode;
                if (p.request.url.endsWith('/api/restore')) { tab.submitted=JSON.parse(p.request.postData).target; }
            }
            if (message.method==="Runtime.exceptionThrown") {
                report.errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
            }
        }
    }
});
function command(method,params={},sessionId) {
    const id=++number;
    return new Promise((resolve,reject)=>{
        pending.set(id,{resolve,reject,method,sessionId}); chrome.stdio[3].write(JSON.stringify({id,method,params,sessionId})+"\0");
    });
}
async function evaluate(tab,expression,awaitPromise=false) {
    const {result,exceptionDetails}=await command("Runtime.evaluate",{expression,returnByValue:true,awaitPromise},tab.sid);
    assert(!exceptionDetails,exceptionDetails?.exception?.description);
    return result.value;
}
async function waitFor(tab,expression) {
    const end=Date.now()+15000;
    let matched=false;
    while (!matched && Date.now()<end) { matched=await evaluate(tab,expression); if (!matched) { await delay(50); } }
    if (!matched) {
        const recent=[...tab.requests.values()].slice(-12);
        console.log("View at timeout",await evaluate(tab,"[location.hash,document.visibilityState,document.readyState,typeof M,!!document.querySelector('main h1')]"));
        console.log("Render at timeout",await evaluate(tab,"({pendingView,requestedFrame,busy:$('main').ariaBusy,sameModel:M===client.m,pending:[...client.readCache.values()].filter(r=>r.pending).length,focus:document.activeElement?.outerHTML.slice(0,200),pointer:[clickX,clickY]})"));
        console.log("Recent requests",recent.map(r=>[new URL(r.url).pathname,r.status,r.bytes,r.finished,r.error]));
        assert.fail(expression+"\n"+report.errors.join("\n")+"\n"+await evaluate(tab,"document.body?.innerText.slice(0,1400)"));
    }
}
async function attach(targetId,width) {
    const {sessionId:sid}=await command("Target.attachToTarget",{targetId,flatten:true});
    const tab={sid,targetId,width,requests:new Map(),posts:[]}; tabs.set(sid,tab);
    for (const method of ["Page.enable","Runtime.enable","Network.enable"]) { await command(method,{},sid); }
    await command("Emulation.setDeviceMetricsOverride",{width,height:700,deviceScaleFactor:1,mobile:false},sid);
    await command("Emulation.setFocusEmulationEnabled",{enabled:true},sid);
    return tab;
}
async function openGuide(dashboard,page) {
    await click(dashboard,"#help");
    const until=Date.now()+5000;
    let targets=[];
    while (!targets.length && Date.now()<until) {
        targets=(await command("Target.getTargets")).targetInfos.filter(t=>t.type==="page" && t.openerId===dashboard.targetId);
        if (!targets.length) { await delay(20); }
    }
    assert.equal(targets.length,1,"Help must open exactly one independent page");
    const id=targets[0].targetId;
    const existing=[...tabs.values()].find(t=>t.targetId===id);
    const reader=existing || await attach(id,dashboard.width);
    if (!existing) {
        const {windowFeatures,windowName,userGesture}=dashboard.windowRequest;
        assert(userGesture && windowName==="guide-design-preview");
        const parent=await command("Browser.getWindowForTarget",{targetId:dashboard.targetId});
        const child=await command("Browser.getWindowForTarget",{targetId:id});
        report.guideWindows??=[];
        report.guideWindows.push({page,windowFeatures,separateWindow:child.windowId!==parent.windowId});
        assert(windowFeatures.includes("width=1100") && windowFeatures.includes("height=800"),JSON.stringify(windowFeatures));
    }
    await waitFor(reader,'document.querySelector("#reader #chapter")?.innerText.toLowerCase()==="'+page+'"');
    assert(await evaluate(reader,'window===top && !document.querySelector("#help")'));
    await evaluate(reader,"document.fonts.ready",true);
    return reader;
}
async function closeGuide(reader) {
    reader.closing=true;
    await click(reader,"#reader button");
    const until=Date.now()+5000;
    const present=async ()=>(await command("Target.getTargets")).targetInfos.some(t=>t.targetId===reader.targetId);
    while (await present() && Date.now()<until) { await delay(20); }
    assert(!await present());
    tabs.delete(reader.sid);
}
async function open(hash,width,isolated=false) {
    const browserContextId=isolated ? (await command("Target.createBrowserContext")).browserContextId : undefined;
    const {targetId}=await command("Target.createTarget",{url:"about:blank",browserContextId});
    const tab=await attach(targetId,width), {sid}=tab;
    if (historical) {
        assert(["260e7bc","bbc8aa8","129e942"].includes(benchmark));
        tab.assets=new Map(["index.html","style.css","app.js","rows.js","timeline.js"].map(name=>{
            const type=name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html";
            const body=execFileSync("git",["show",benchmark+":app/dashboard/"+name]).toString("base64");
            return [name==="index.html" ? "/" : "/"+name,{body,type}];
        }));
        await command("Fetch.enable",{patterns:[...tab.assets.keys()].map(path=>({urlPattern:origin+path,requestStage:"Response"}))},sid);
    }
    await command("Page.navigate",{url:origin+"/"+hash},sid);
    await waitFor(tab,mode==='reference' ? 'document.querySelector("main .box")' : historical ? 'typeof snapshot!=="undefined" && snapshot?.discovery_ready && !loading && document.querySelector("#content-section")' : settled);
    await evaluate(tab,"document.fonts.ready",true);
    return tab;
}
async function appearance(tab) {
    return evaluate(tab,`Object.fromEntries(Object.entries({header:'.top',headline:'.hl',measures:'.kpi',panel:'.box',sectionTitle:'.box>h2',action:'.head .btn:not(.pri):not(.warn)',primaryAction:'.head .btn.pri',restoreAction:'.head .btn.warn',tryPicker:'.try-tabs select',track:'.track'}).flatMap(([name,selector])=>{
        const e=document.querySelector(selector); if (!e || !e.getClientRects().length) { return []; }
        const s=getComputedStyle(e),r=e.getBoundingClientRect();return [[name,{font:s.fontFamily,size:s.fontSize,weight:s.fontWeight,line:s.lineHeight,color:s.color,padding:s.padding,border:s.border,borderRadius:s.borderRadius,height:r.height,x:r.x}]];
    }))`);
}
async function click(tab,selector) {
    await command("Page.bringToFront",{},tab.sid);
    const point=await evaluate(tab,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:"center"}); const r=e.getBoundingClientRect();return {x:r.x+(e.matches("summary")?9:r.width/2),y:r.y+(e.matches("summary")?Math.min(22,r.height/2):r.height/2)};})()`);
    assert(await evaluate(tab,`document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(${point.x},${point.y}))`),selector+" "+JSON.stringify(point)+" "+await evaluate(tab,`document.elementFromPoint(${point.x},${point.y})?.outerHTML.slice(0,300)`));
    await command("Input.dispatchMouseEvent",{type:"mouseMoved",...point},tab.sid);
    await command("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,...point},tab.sid);
    await command("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,...point},tab.sid);
}
async function callback(tab,attempt,route,extra={}) {
    const values={attempt:attempt.number,run_id:attempt.run_id,run_attempt:1,...extra};
    const raw=new URLSearchParams(values).toString(), stamp=String(Math.floor(Date.now()/1000)+Number(await readFile(clockFile,"utf8")));
    const signature=createHmac("sha256","fixture-callback").update(stamp+"."+raw).digest("hex");
    const endpoint=new URL(`/api/v1/${attempt.kind==="publish" ? "publications" : "requests"}/${encodeURIComponent(attempt.request)}/${route}`,origin);
    // A worker callback has its own connection. Never reuse its socket across a virtual clock jump.
    const value=await new Promise((resolve,reject)=>{
        const req=request(endpoint,{agent:false,method:"POST",rejectUnauthorized:false,headers:{"Content-Type":"application/x-www-form-urlencoded","Content-Length":Buffer.byteLength(raw),"X-CoreCI-Timestamp":stamp,"X-CoreCI-Signature-256":"sha256="+signature}},res=>{
            let body=""; res.setEncoding("utf8").on("data",part=>{body+=part;}).on("end",()=>resolve({status:res.statusCode,body}));
        });
        req.on("error",reject); req.end(raw);
    });
    assert.equal(value.status,200,value.body);
}
async function operate(tab,name,body) {
    const value=await evaluate(tab,`fetch('/api/'+${JSON.stringify(name)},{method:'POST',headers:{'Content-Type':'application/json','X-CoreCI-Dashboard':'5'},body:JSON.stringify(${JSON.stringify(body)})}).then(async r=>({status:r.status,body:await r.text()}))`,true);
    assert.equal(value.status,200,value.body);
}
async function capture(tab,name,viewport=false) {
    if (!process.env.CORECI_FUNCTIONAL_ONLY) {
        const {cssContentSize}=await command('Page.getLayoutMetrics',{},tab.sid);
        const clip={x:0,y:0,width:tab.width,height:cssContentSize.height,scale:1};
        const options=viewport ? {captureBeyondViewport:false} : {captureBeyondViewport:true,clip};
        const {data}=await command('Page.captureScreenshot',{format:'png',...options},tab.sid);
        await writeFile(join(screenshots,name+'.png'),Buffer.from(data,'base64'));
    }
}

async function route(tab,hash) {
    await command("Page.bringToFront",{},tab.sid);
    await evaluate(tab,"location.hash="+JSON.stringify(hash));
    if (historical) {
        await waitFor(tab,'location.hash==='+JSON.stringify(hash)+' && !loading && !loadError');
    } else {
        const [name,number,suffix]=hash.slice(1).split("/");
        const target=JSON.stringify([name,Number(number)||0,suffix||null]);
        await waitFor(tab,ready+' && ![...client.readCache.values()].some(e=>e.pending) && JSON.stringify([page,id,sub])==='+JSON.stringify(target));
        await applyChanges(tab);
        await waitFor(tab,settled);
    }
}

async function close(tab) {
    await command("Target.closeTarget",{targetId:tab.targetId});
    tabs.delete(tab.sid);
}

async function reload(tab) {
    const start=await evaluate(tab,"performance.timeOrigin");
    await command("Page.reload",{},tab.sid);
    await waitFor(tab,"performance.timeOrigin!=="+start+" && "+settled);
}

async function key(tab,name,code) {
    for (const type of ["keyDown","keyUp"]) {
        await command("Input.dispatchKeyEvent",{type,key:name,windowsVirtualKeyCode:code},tab.sid);
    }
}

const action=name=>'button[data-act^="'+name+'"]:not([aria-disabled=true])';

async function applyChanges(tab) {
    await waitFor(tab,ready+" && !requestedFrame");
    if (await evaluate(tab,"pendingView")) {
        assert(await evaluate(tab,"$('#defer').checkVisibility()"));
        await click(tab,"#defer");
        await waitFor(tab,"!pendingView");
    }
}

async function confirm(tab,name) {
    const count=tab.posts.length;
    const selector=action(name);
    await applyChanges(tab);
    await waitFor(tab,"document.querySelector("+JSON.stringify(selector)+") && !pendingView");
    await click(tab,selector);
    await waitFor(tab,"dialog.open && modal");
    await evaluate(tab,"document.querySelector('dialog [data-act=confirm]').click()");
    await waitFor(tab,"!pendingCommand && (!dialog.open || $('.formerror').innerText)");
    assert(!await evaluate(tab,"dialog.open"),await evaluate(tab,"dialog.innerText"));
    assert.equal(await evaluate(tab,"commands[0]?.status"),200);
    assert.equal(tab.posts.length,count+1);
}

async function lostAck() {
    const tab=await open("#home",1024);
    await command("Fetch.enable",{patterns:[{urlPattern:"*/api/acknowledge",requestStage:"Response"}]},tab.sid);
    await click(tab,action("ack:"));
    await waitFor(tab,"dialog.open");
    await click(tab,"dialog [data-act=confirm]");
    const limit=Date.now()+10000;
    while (!tab.paused && Date.now()<limit) { await delay(20); }
    assert.equal(tab.interceptedStatus,200);
    await command("Fetch.failRequest",{requestId:tab.paused,errorReason:"ConnectionClosed"},tab.sid);
    await command("Fetch.disable",{},tab.sid);
    const recovered="issues[1]?.acknowledged && commands.some(c=>c.unknown && c.evidence?.length)";
    await waitFor(tab,'$("#toast").innerText.includes("Outcome unknown") && '+recovered);
    await evaluate(tab,"connect();void 0");
    await waitFor(tab,ready+" && "+recovered);
    await reload(tab);
    await waitFor(tab,recovered);
    assert.deepEqual(tab.posts,["/api/acknowledge"]);
    console.log("One acknowledgment POST, response discarded after 200, committed evidence recovered");
}

async function waveControls() {
    const first=await open("#wave/"+waveId,1440), second=await open("#wave/"+waveId,768);
    const terminal='document.body.innerText.includes("Canceled") && document.querySelectorAll(\'button[data-act^="wave:"][aria-disabled=true]\').length===3 && !document.querySelector(\'button[data-act^="wave:"]:not([aria-disabled=true])\')';
    let sequence=0;
    for (const [tab,state,next] of [[first,"paused","active"],[second,"active","paused"],[first,"canceled",null]]) {
        await confirm(tab,"wave:"+state+":");
        sequence++;
        for (const page of [first,second]) {
            await waitFor(page,'M.waves['+waveId+'].dispatch==='+JSON.stringify(state)+' && M.waves['+waveId+'].sequence==='+sequence);
            await applyChanges(page);
            await waitFor(page,next ? "document.querySelector("+JSON.stringify(action("wave:"+next+":"))+")" : terminal);
        }
    }
    await reload(second);
    await waitFor(second,terminal);
    assert.equal(first.posts.length+second.posts.length,3);
    console.log("Two live Wave pages reflected Pause, Continue, terminal Cancel and reload");
}

async function policies(tab) {
    const [b,c,d]=await evaluate(tab,"['b','c','d'].map(name=>R('repositories').find(p=>p.name==='owner/'+name).id)");
    const peer=await open("#rebuilds/"+d,390,true);
    const provider=await open("#rebuilds/"+b,390,true);
    await route(tab,"#rebuilds/"+d);
    const buttons=[b,c].map(p=>action("pair:"+d+":"+p));
    const state=JSON.stringify(buttons)+".map(s=>document.querySelector(s)?.innerText.trim())";
    const toggle="provider:"+b;
    const paused="document.querySelector("+JSON.stringify(buttons[0])+").closest('[data-key]').innerText.includes('Provider off')";
    for (const page of [tab,peer]) {
        assert.deepEqual(await evaluate(page,state),["Enabled","Enabled"]);
        assert(await evaluate(page,"document.documentElement.scrollWidth<=innerWidth"));
    }
    await confirm(provider,toggle);
    for (const page of [tab,peer]) {
        await waitFor(page,"H('repositories',"+b+").propagation_paused");
        await applyChanges(page);
        await waitFor(page,paused);
        assert.deepEqual(await evaluate(page,state),["Enabled","Enabled"]);
    }
    await capture(peer,"provider-paused-390",true);
    await reload(provider);
    assert.equal(await evaluate(provider,"document.querySelector("+JSON.stringify(action(toggle))+").innerText.trim()"),"Disabled");
    await confirm(tab,"pair:"+d+":"+b);
    await waitFor(peer,"!!H('disabled_rebuilds',"+d+","+b+")");
    await applyChanges(peer);
    await waitFor(peer,state+"[0]==='Disabled'");
    await reload(peer);
    await confirm(provider,toggle);
    for (const page of [tab,peer]) {
        await waitFor(page,"!H('repositories',"+b+").propagation_paused");
        await applyChanges(page);
        await waitFor(page,"!("+paused+")");
        assert.deepEqual(await evaluate(page,state),["Disabled","Enabled"]);
    }
    await confirm(peer,"pair:"+d+":"+b);
    await waitFor(tab,"!H('disabled_rebuilds',"+d+","+b+")");
    await applyChanges(tab);
    await waitFor(tab,state+"[0]==='Enabled'");
    await close(provider);
    await close(peer);
}

async function playbackChecks(tab) {
    await route(tab,"#wave/"+waveId+"/play");
    await waitFor(tab,"playback?.ticks?.length>1 && !playback.playing");
    assert(await evaluate(tab,"commandBlock().includes('Playback') && !document.querySelector('main [data-act^=wave]')"));
    const ticks=await evaluate(tab,"playback.ticks");
    assert.deepEqual(ticks,[...new Set(ticks)].sort((a,b)=>a-b));
    await click(tab,action("next"));
    await waitFor(tab,"playback.pos===1");
    await click(tab,action("prev"));
    await waitFor(tab,"playback.pos===0");
    await evaluate(tab,"document.querySelector('#cursor').focus()");
    await key(tab,"ArrowRight",39);
    await waitFor(tab,"playback.pos===1");
    await evaluate(tab,"document.querySelector('#cursor').focus()");
    await key(tab,"ArrowLeft",37);
    await waitFor(tab,"playback.pos===0");

    const result=await evaluate(tab,`(()=>{
        const z=playback, errors=[];
        const moments=z.ticks.map((t,i)=>{
            z.pos=i;
            const template=document.createElement('template');
            template.innerHTML=playbackPage();
            const row=k=>template.content.querySelector('[data-key="'+k+'"]');
            for(const a of z.ls){
                const track=row("track"+a.id), item=row("ra"+a.id);
                const visible=a.dispatched_at<=t;
                if (!!track!==visible || !!item!==visible) { errors.push([a.id,t,"visibility"]); }
                if (visible) {
                    const claimed=a.claimed_at!=null && a.claimed_at<=t;
                    const completed=a.completed_at!=null && a.completed_at<=t;
                    if (!!track?.querySelector(".executed")!==claimed) { errors.push([a.id,t,"claim"]); }
                    if (!completed && !item?.textContent.includes(claimed?"Executing":"External queue")) { errors.push([a.id,t,"execution"]); }
                    if (completed && a.outcome==="published" && z.writers.some(h=>h.attempt_id===a.id && h.at<=t && h.state==="published") &&
                        !item?.textContent.includes("Published")) { errors.push([a.id,t,"publication"]); }
                }
            }
            for(const h of z.writers){
                if (!!row("wr"+h.id)!==(h.at<=t)) { errors.push([h.id,t,"writer"]); }
            }

            return [t,template.content.querySelectorAll(".trackrow").length];
        });
        z.pos=0;

        return {moments,errors,tries:z.ls.length,writers:z.writers.length};
    })()`);
    assert.deepEqual(result.errors,[]);
    assert(result.tries>0 && result.writers>0 && result.moments.at(-1)[1]===result.tries);
    report.boundaries=result;
    await click(tab,action("last"));
    await waitFor(tab,"playback.pos===playback.ticks.length-1 && !playback.playing");
    await capture(tab,"settled-playback",true);
    await click(tab,action("first"));
    await waitFor(tab,"playback.pos===0");
}

async function anchor(tab,page) {
    await command("Emulation.setDeviceMetricsOverride",{width:tab.width,height:400,deviceScaleFactor:1,mobile:false},tab.sid);
    const point=await evaluate(tab,`(()=>{
        const links=[...document.querySelectorAll('main [data-key] a,main summary')].filter(a=>a.checkVisibility() && a.offsetWidth);
        const link=links.find(a=>a.matches('[data-spot]'))||links.find(a=>a.closest('.repoBars'))||links.at(-1);
        link.scrollIntoView({block:'center'});
        link.focus({preventScroll:true});
        window.tracked=link;
        const b=link.getBoundingClientRect();

        return {x:b.x+b.width/2,y:b.y+b.height/2,top:b.top,left:b.left,href:link.getAttribute("href")};
    })()`);
    await command("Input.dispatchMouseEvent",{type:"mouseMoved",x:point.x,y:point.y},tab.sid);
    tab.anchor=point;
    tab.sample={page,width:tab.width,point,maxShift:0,samples:0,deferred:0,focusKept:true,pointerKept:true,grew:0,shrank:0};
    report.layout.push(tab.sample);
    await sample(tab);
}

async function sample(tab) {
    const {x,y,top,left}=tab.anchor;
    const value=await evaluate(tab,`(()=>{
        const b=tracked.getBoundingClientRect();

        return {top:b.top,left:b.left,focus:document.activeElement===tracked,pointer:tracked.contains(document.elementFromPoint(`+x+","+y+`)),
            deferred:pendingView,version:M.version,open:Object.values(issues).filter(x=>x.attention).length};
    })()`);
    const r=tab.sample;
    if (r.open!==undefined) {
        if (value.open>r.open) { r.grew++; }
        if (value.open<r.open) { r.shrank++; }
    }
    r.open=value.open;
    r.first??=value.version;
    r.last=value.version;
    r.maxShift=Math.max(r.maxShift,Math.abs(value.top-top),Math.abs(value.left-left));
    r.focusKept&&=value.focus;
    r.pointerKept&&=value.pointer;
    r.samples++;
    r.deferred+=Number(value.deferred);
    if (!r.focusKept || !r.pointerKept || r.maxShift) {
        r.miss??=value;
    }
}

async function checkTag(tab) {
    console.log("SIM_CHECK_TAG");
    await waitFor(tab,`R("releases").some(r=>pkg(D,r).name==="a" && r.version==="2.0.0" && r.check_number===1)`);
    const [rep,release,build]=await evaluate(tab,`(()=>{
        const r=R("releases").find(r=>pkg(D,r).name==="a" && r.version==="2.0.0" && r.check_number===1);

        return [repo(D,r).id,r.id,rlist(r).find(i=>targ(D,i).name==="t1").id];
    })()`);
    await route(tab,"#repo/"+rep);
    assert.deepEqual(await evaluate(tab,"[...document.querySelectorAll('.stableList .row')].map(e=>e.dataset.key).sort()"),
        await evaluate(tab,"R('releases').filter(r=>repo(D,r).id===id&&!r.check_number).map(r=>'release'+r.id).sort()"));
    const link='.checkList a[href="#release/'+release+'"]';
    assert(await evaluate(tab,"document.querySelector("+JSON.stringify(link)+").innerText.includes('Check')"));
    await click(tab,link);
    await waitFor(tab,"page==='release' && id==="+release+" && document.querySelectorAll('[data-spot]').length===40 && rlist(H('releases',id)).filter(i=>stage(i)==='Unsupported').length===39");
    assert.equal(await evaluate(tab,"rlist(H('releases',id)).filter(i=>stage(i)==='Unsupported').length"),39);
    await click(tab,'[data-spot="'+build+'"]');
    await waitFor(tab,"page==='build' && id==="+build+" && client.details.has('builds/'+id)");
    assert(await evaluate(tab,`$('main a[href="#release/`+release+`"]').innerText.includes("Check") && itemKey(D,H('items',id))==="a/2.0.0+check.1/t1"`));
    console.log("Stable and check releases, 40 target identities and check build breadcrumb");
}

async function live(controller,cached,routes,build) {
    const view="[location.hash,playback.pos,playback.ticks[playback.pos],$('main').innerText]";
    const frozen=await evaluate(cached,view);
    const version=await evaluate(cached,"M.version");
    const subscribers=[];
    for (const width of [390,768,1440]) {
        for (const [page,hash] of routes) {
            const tab=await open(page==="wave" ? "#wave/"+liveWaveId : hash,width,true);
            subscribers.push(tab);
            assert(await evaluate(tab,'document.documentElement.scrollWidth<=document.documentElement.clientWidth'),page+" "+width);
            await capture(tab,page+"-"+width,true);
            await anchor(tab,page);
        }
    }
    const sampleAll=()=>Promise.all(subscribers.map(sample));
    const observe=async expr=>{
        await Promise.all(subscribers.map(t=>waitFor(t,expr+" && !requestedFrame")));
        await sampleAll();
    };

    console.log("SIM_DISCOVERY_FAILURE");
    await observe("!!M.load_error");
    await applyChanges(controller);
    assert(await evaluate(controller,"$('#banner').innerText.includes('Repository discovery failed')"));
    console.log("SIM_DISCOVERY_RECOVERY");
    await observe("!M.load_error");
    await applyChanges(controller);
    assert(await evaluate(controller,"!$('#banner').innerText.includes('Repository discovery failed')"));
    assert(report.layout.every(r=>r.maxShift===0 && r.focusKept && r.pointerKept),JSON.stringify(report.layout));

    await route(controller,"#controls");
    report.liveNetworkFailures=[];
    const end=Date.now()+60000;
    let cycle=0,writerRetries=0;
    while (Date.now()<end) {
        const state=await evaluate(controller,`(()=>{
            const i=H('items',`+build+`),a=H('attempts',i.attempt_id);

            return {stage:i.state,ack:issues[i.id]?.acknowledged,change:latest(D,i)?.id,
                current:a&&{...a,kind:'build',request:doc(D,a).operation}};
        })()`);
        if (state.stage==="published") {
            await operate(controller,"rebuild",{item:buildId});
        } else if (state.stage==="processing" && state.current?.run_id) {
            console.log("SIM_RUN_STARTED "+state.current.run_id);
            await callback(controller,state.current,"claim");
            await callback(controller,state.current,"report",{status:"finished",outcome:"failed",reason:("Compiler failure for the live layout check.\n").repeat(1+cycle%5)});
            console.log("SIM_RUN_COMPLETED "+state.current.run_id);
            await observe("issues["+build+"]?.attention");
            cycle++;
        } else if (state.stage==="failed" && !state.ack) {
            await operate(controller,"acknowledge",{item:buildId,state_change:state.change});
            await observe("issues["+build+"]?.acknowledged");
        } else if (state.stage==="failed" && state.ack) {
            await operate(controller,"retry",{item:buildId,request:state.current.request,attempt:state.current.number});
        }

        const publication=await evaluate(controller,`(()=>{
            const p=H('publications',`+publicationId+`),a=last(Fx('attempts','document_id',p.document_id).sort(by('number')));

            return {status:p.status,current:a&&{...a,kind:'publish',request:doc(D,p).operation}};
        })()`);
        const writer=publication.current;
        if (publication.status==="failed") {
            await observe("H('publications',"+publicationId+").status==='failed'");
            if (!writerRetries) {
                await command("Input.dispatchMouseEvent",{type:"mouseMoved",x:1,y:1},controller.sid);
                await route(controller,"#publication/"+publicationId);
                await waitFor(controller,"client.details.has('publications/'+id)");
                await applyChanges(controller);
                assert(await evaluate(controller,"$('main').innerText.includes('Failed') && Fx('attempts','document_id',H('publications',id).document_id).every(a=>document.querySelector('[data-key=try'+a.id+']'))"));
                await capture(controller,"publication-failed",true);
                await confirm(controller,"pubretry:"+publicationId+":");
                await route(controller,"#controls");
            } else {
                await operate(controller,"retry",{publication:writer.request});
            }
            await observe("H('publications',"+publicationId+").status!=='failed'");
            writerRetries++;
        } else if (writer?.run_id && !writer.outcome && ["dispatched","claimed"].includes(writer.run_state)) {
            console.log("SIM_RUN_STARTED "+writer.run_id);
            await callback(controller,writer,"claim");
            await callback(controller,writer,"report",{status:"finished",outcome:"failed",failure:"writer-failure",
                reason:("Signing failed for the live publication layout check.\n").repeat(1+cycle%4)});
            console.log("SIM_RUN_COMPLETED "+writer.run_id);
            await observe("H('attempts',"+writer.id+")?.outcome==='failed'");
            // Leave no scoped GET or render spanning the synthetic wall-clock jump.
            await Promise.all([...tabs.values()].map(t=>waitFor(t,
                ready+" && !requestedFrame && ![...client.readCache.values(),...historical.values()].some(e=>e.pending)")));
            const reading=()=>[...tabs.values()].some(t=>[...t.requests.values()].some(r=>!r.finished && r.url.includes("/api/")));
            const deadline=Date.now()+15000;
            while (reading() && Date.now()<deadline) { await delay(10); }
            assert(!reading());
            console.log("SIM_ADVANCE "+Math.min(900,60*writer.number));
            // The same pass may replace an expired unclaimed build. Read its
            // owner only after the stream has delivered the writer settlement.
            await waitFor(controller,"H('attempts',"+writer.id+")?.settled");
        }
        await delay(700);
        await sampleAll();
    }

    report.cycles=cycle;
    report.writerRetries=writerRetries;
    report.liveStreams=subscribers.map(t=>[...t.requests.values()].filter(r=>r.url.includes("/events")).length);
    assert.deepEqual(report.liveStreams,Array(18).fill(1));
    assert.deepEqual(await evaluate(cached,view),frozen);
    assert(await evaluate(cached,"M.version>"+version));
    assert(writerRetries>=2 && cycle>=3,JSON.stringify({writerRetries,cycle}));
    assert(report.layout.every(r=>r.maxShift===0 && r.focusKept && r.pointerKept && r.grew && r.shrank && r.last>r.first),JSON.stringify(report.layout.filter(r=>r.miss)));
    assert.deepEqual(report.liveNetworkFailures,[]);
    for (const tab of subscribers) {
        if (tab.sample.page==="publication") {
            assert.equal(await evaluate(tab,"publicationFacts(H('publications',id)).entries.length"),1);
        }
        await applyChanges(tab);
        await close(tab);
    }
    await route(controller,"#build/"+build);
    await waitFor(controller,"M.tries.filter(t=>t.item_id===id).length>6 && $('main').innerText.includes('Build tries')");
    await checkTag(controller);
    console.log(JSON.stringify({pages:6,widths:[390,768,1440],liveSeconds:60,cycles:cycle,writerRetries,maxShift:Math.max(...report.layout.map(r=>r.maxShift))}));
}

async function dashboard() {
    const controller=await open("#controls",1440);
    const stream=[...controller.requests.values()].filter(r=>r.url.endsWith("/events"));
    assert.equal(stream.length,1);
    assert.equal(stream[0].encoding,"gzip");
    report.firstLoad=stream[0];
    const [repo,release,build]=await evaluate(controller,`(()=>{
        const i=R('items').find(i=>itemKey(D,i)===`+JSON.stringify(buildId)+`);
        const r=rel(D,i);

        return [repo(D,r).id,r.id,i.id];
    })()`);
    const routes=[["overview","#home"],["repository","#repo/"+repo],["release","#release/"+release],
        ["build","#build/"+build],["wave","#wave/"+waveId],["publication","#publication/"+publicationId]];
    const path="/api/waves/"+waveId+"?representation=2";
    await command("Fetch.enable",{patterns:[{urlPattern:"*"+path,requestStage:"Request"}]},controller.sid);
    await evaluate(controller,"location.hash='wave/"+waveId+"'");
    await waitFor(controller,"$('main').innerText.includes('Loading history') && !playback");
    const deadline=Date.now()+15000;
    while (!controller.paused && Date.now()<deadline) { await delay(10); }
    assert(controller.paused,"missing settled wave request");
    await command("Fetch.continueRequest",{requestId:controller.paused},controller.sid);
    await command("Fetch.disable",{},controller.sid);
    await waitFor(controller,settled+" && client.details.has('waves/'+id)");
    const {collections}=await import("./collections.mjs");
    await collections({tab:controller,routes,route,click,key,command,evaluate,waitFor,capture,report,mode,benchmark,screenshots});

    const cached=await open("#wave/"+waveId,1440);
    await waitFor(cached,"client.details.has('waves/'+id)");
    const reads=[...cached.requests.values()].filter(r=>r.url.endsWith(path));
    assert(reads.length && reads.every(r=>r.cached && r.bytes===0),JSON.stringify(reads));
    report.cache=reads;
    await playbackChecks(cached);
    if (mode==="live") {
        await policies(controller);
        await live(controller,cached,routes,build);
    }
}

try {
    await mkdir(screenshots,{recursive:true});
    if (historical) {
        const tab=await open("#/",390,true);
        const repo=await evaluate(tab,'pageHistory.builds.find(b=>b.package==="core-ci").repo');
        const [pkg,version]=buildId.split("/");
        const routes=[["overview","#/"],["repository","#/repository/"+encodeURIComponent(repo)],["release","#/release/"+pkg+"/"+version],
            ["build","#/build/"+buildId],["wave","#/wave/"+waveId],["publication","#/publication/"+publicationId]];
        const {compare}=await import("./compare.mjs");
        await compare({tab,command,evaluate,route,capture,routes,screenshots,benchmark});
    } else if (mode==="commands") {
        const tab=await open("#controls",1024);
        const {verify}=await import("./commands.mjs");
        await verify(tab,JSON.parse(await readFile(liveWaveId,"utf8")),{command,evaluate,waitFor});
    } else if (mode==="lost-ack") {
        await lostAck();
    } else if (mode==="wave-controls") {
        await waveControls();
    } else if (mode==='reference') {
        report.appearance=[];
        for (const width of [390,768,1440]) {
            for (const [page,hash] of [['overview','#overview'],['repository','#repo-codexui'],['release','#release-codexui-0-6-0'],['build','#build-codexui-0-6-0-debian-forky-armhf'],['wave','#wave-6'],['publication','#pub-288']]) {
                const tab=await open(hash,width); report.appearance.push({page,width,values:await appearance(tab)});
                const reader=await openGuide(tab,page);
                assert.deepEqual(await evaluate(tab,'[location.hash,scrollY,document.querySelectorAll(".top button").length]'),[hash,0,1]);
                await capture(reader,"preview-"+page+"-"+width,true);
                await closeGuide(reader);
                const {cssContentSize:{height}}=await command('Page.getLayoutMetrics',{},tab.sid);
                await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false},tab.sid);
                const {data}=await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height,scale:1}},tab.sid);
                await writeFile(join(screenshots,`${page}-${width}.png`),Buffer.from(data,'base64'));
                await command('Target.closeTarget',{targetId:tab.targetId}); tabs.delete(tab.sid);
            }
        }
        await writeFile(join(screenshots,'appearance.json'),JSON.stringify(report,null,2)+'\n');
    } else {
        assert(["live","measure"].includes(mode));
        await dashboard();
    }
    assert.deepEqual(report.errors,[]);
} finally {
    await writeFile(join(screenshots,"browser-measurements.json"),JSON.stringify(report,null,2)+"\n");
    await command("Browser.close").catch(()=>{});
    chrome.kill();
}
