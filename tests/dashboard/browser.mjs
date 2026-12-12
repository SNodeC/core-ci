import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {constants,gzipSync} from "node:zlib";
import {createHmac} from "node:crypto";
import {request} from "node:https";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const [origin,profile,screenshots,buildId,publicationId,waveId,certificateKey,mode,liveWaveId,clockFile]=process.argv.slice(2);
assert.equal(new URL(origin).hostname,"localhost");
const chrome=spawn(process.env.CHROME_BIN || "google-chrome",[
    "--headless","--no-first-run","--disable-background-networking","--ignore-certificate-errors-spki-list="+certificateKey,
    "--disable-background-timer-throttling","--disable-renderer-backgrounding","--disable-backgrounding-occluded-windows",
    "--remote-debugging-pipe","--user-data-dir="+profile
],{stdio:["ignore","ignore","inherit","pipe","pipe"]});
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
            if (tab && message.method==="Network.requestWillBeSent") { tab.requests.set(p.requestId,{url:p.request.url,bytes:0,decodedBytes:0}); }
            if (tab && message.method==="Network.responseReceived") {
                Object.assign(tab.requests.get(p.requestId) || {},{cached:p.response.fromDiskCache || p.response.fromPrefetchCache,headers:p.response.headers,encoding:p.response.headers["Content-Encoding"] || p.response.headers["content-encoding"]});
            }
            if (tab && message.method==="Network.requestServedFromCache") { const r=tab.requests.get(p.requestId); if (r) { r.cached=true; } }
            if (tab && message.method==="Network.loadingFinished") { const r=tab.requests.get(p.requestId); if (r) { r.bytes=p.encodedDataLength; r.finished=true; } }
            if (tab && message.method==="Network.dataReceived") { const r=tab.requests.get(p.requestId); if (r) { r.decodedBytes+=p.dataLength; if (r.url.endsWith("/events")) { r.bytes+=p.encodedDataLength; } } }
            if (tab && message.method==="Network.eventSourceMessageReceived" && p.eventName==="snapshot") { tab.snapshotBytes=Buffer.byteLength(p.data); tab.snapshotJSON=p.data; }
            if (tab && message.method==="Fetch.requestPaused") { tab.paused=p.requestId; }
            if (message.method==="Runtime.exceptionThrown") { report.errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text); }
        }
    }
});
function command(method,params={},sessionId) {
    const id=++number;
    return new Promise((resolve,reject)=>{
        pending.set(id,{resolve,reject}); chrome.stdio[3].write(JSON.stringify({id,method,params,sessionId})+"\0");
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
    assert(matched,expression+"\n"+await evaluate(tab,"document.querySelector('main')?.innerText.slice(0,2000)"));
}
async function open(hash,width,isolated=false) {
    const browserContextId=isolated ? (await command("Target.createBrowserContext")).browserContextId : undefined;
    const {targetId}=await command("Target.createTarget",{url:"about:blank",browserContextId});
    const {sessionId:sid}=await command("Target.attachToTarget",{targetId,flatten:true});
    const tab={sid,targetId,width,requests:new Map()}; tabs.set(sid,tab);
    for (const method of ["Page.enable","Runtime.enable","Network.enable"]) { await command(method,{},sid); }
    await command("Emulation.setDeviceMetricsOverride",{width,height:700,deviceScaleFactor:1,mobile:false},sid);
    await command("Emulation.setFocusEmulationEnabled",{enabled:true},sid);
    await command("Page.navigate",{url:origin+"/"+hash},sid);
    await waitFor(tab,mode==='reference' ? 'document.querySelector("main .box")' : 'typeof snapshot!=="undefined" && snapshot?.discovery_ready && !loading && document.querySelector("#content-section")');
    await evaluate(tab,"document.fonts.ready",true);
    return tab;
}
function frameSize(tab) {
    const data=JSON.parse(tab.snapshotJSON), frame=Buffer.from('event: snapshot\ndata: '+tab.snapshotJSON+'\nid: '+data.run+':'+data.version+'\n\n');
    return {rawFrameBytes:frame.length,gzipFrameBytes:gzipSync(frame,{level:6,finishFlush:constants.Z_SYNC_FLUSH}).length};
}
async function snapshotTransferred(tab,after=0) {
    const end=Date.now()+15000;
    const complete=()=>[...tab.requests.values()].slice(after).filter(r=>r.url.endsWith('/events')).reduce((n,r)=>n+r.decodedBytes,0)>=tab.snapshotBytes && [...tab.requests.values()].slice(after).every(r=>r.url.endsWith('/events') || r.finished);
    while (!complete() && Date.now()<end) { await delay(10); }
    assert(complete(),'network accounting did not reach the complete snapshot frame');
    await delay(200);
}
async function appearance(tab) {
    return evaluate(tab,`Object.fromEntries(Object.entries({header:'.top',headline:'.hl',measures:'.kpi',panel:'.box',sectionTitle:'.box>h2',action:'.head .btn:not(.pri):not(.warn)',primaryAction:'.head .btn.pri',restoreAction:'.head .btn.warn',tryTab:'[role=tab]',track:'.track'}).flatMap(([name,selector])=>{
        const e=document.querySelector(selector); if (!e || !e.getClientRects().length) { return []; }
        const s=getComputedStyle(e),r=e.getBoundingClientRect();return [[name,{font:s.fontFamily,size:s.fontSize,weight:s.fontWeight,line:s.lineHeight,color:s.color,padding:s.padding,border:s.border,borderRadius:s.borderRadius,height:r.height,x:r.x}]];
    }))`);
}
async function route(tab,hash) {
    await evaluate(tab,`location.hash=${JSON.stringify(hash)}`);
    await waitFor(tab,`location.hash===${JSON.stringify(hash)} && !loading`);
    await delay(60);
}
async function click(tab,selector) {
    const point=await evaluate(tab,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:"center"}); const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await command("Input.dispatchMouseEvent",{type:"mouseMoved",...point},tab.sid);
    await command("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,...point},tab.sid);
    await command("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,...point},tab.sid);
}
async function callback(tab,attempt,route,extra={}) {
    const values={attempt:attempt.number,run_id:attempt.run_id,run_attempt:1,...extra};
    const raw=new URLSearchParams(values).toString(), stamp=String(Math.floor(Date.now()/1000)+Number(await readFile(clockFile,"utf8")));
    const signature=createHmac("sha256","fixture-callback").update(stamp+"."+raw).digest("hex");
    const endpoint=new URL(`/api/v1/${attempt.kind==="publish" ? "publications" : "requests"}/${encodeURIComponent(attempt.request)}/${route}`,origin);
    const value=await new Promise((resolve,reject)=>{
        const req=request(endpoint,{method:"POST",rejectUnauthorized:false,headers:{"Content-Type":"application/x-www-form-urlencoded","Content-Length":Buffer.byteLength(raw),"X-CoreCI-Timestamp":stamp,"X-CoreCI-Signature-256":"sha256="+signature}},res=>{
            let body=""; res.setEncoding("utf8").on("data",part=>{body+=part;}).on("end",()=>resolve({status:res.statusCode,body}));
        });
        req.on("error",reject); req.end(raw);
    });
    assert.equal(value.status,200,value.body);
}
async function operate(tab,name,body) {
    const value=await evaluate(tab,`fetch('/api/'+${JSON.stringify(name)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(body)})}).then(async r=>({status:r.status,body:await r.text()}))`,true);
    assert.equal(value.status,200,value.body);
}
async function sampleAnchors() {
    for (const tab of tabs.values()) {
        if (tab.anchor) {
            const value=await evaluate(tab,`(()=>{const r=__anchor.getBoundingClientRect();const hit=document.elementFromPoint(${tab.anchor.x},${tab.anchor.y});return {top:r.top,x:r.x,width:r.width,height:r.height,flow:r.top+scrollY-(parseFloat(document.body.style.translate.split(" ")[1]) || 0),focus:document.activeElement===__anchor,pointer:__pointerRow.contains(hit) && __pointerRow.getBoundingClientRect().top===${tab.anchor.rowTop},hit:hit?.tagName};})()`);
            if (value.flow>tab.flow) { tab.grew++; } else if (value.flow<tab.flow) { tab.shrank++; } tab.flow=value.flow;
            if (!value.pointer && !tab.firstPointerMiss) { tab.firstPointerMiss={expected:tab.anchor,actual:value}; }
            if (!tab.firstShift && value.top!==tab.anchor.top) { tab.firstShift={...value,expectedTop:tab.anchor.top}; }
            tab.maxShift=Math.max(tab.maxShift,Math.abs(value.top-tab.anchor.top)); tab.focusKept&&=value.focus; tab.pointerKept&&=value.pointer; tab.samples++;
        }
    }
}
async function trackCheck(tab) {
    await route(tab,'#/wave/'+waveId);
    const range=()=>evaluate(tab,'new URL(location.href).searchParams.get("range")?.split(",").map(Number)');
    const point=await evaluate(tab,'(()=>{const e=$("tsvg");e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return {x:r.x+r.width*.5,y:r.y+r.height*.5};})()');
    await command('Input.dispatchMouseEvent',{type:'mouseMoved',...point},tab.sid);
    const wheel=async(modifiers,dx,dy)=>{
        const actual=await evaluate(tab,'(()=>{const e=$("tsvg");e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return {x:r.x+r.width*.5,y:r.y+r.height*.5};})()');
        await command('Input.dispatchMouseEvent',{type:'mouseMoved',...actual},tab.sid);
        await command('Input.dispatchMouseEvent',{type:'mouseWheel',...actual,deltaX:dx,deltaY:dy,modifiers},tab.sid); await delay(120);
    };
    await wheel(0,0,70);
    assert.equal(await range(),undefined,'plain wheel changed playback range');
    await click(tab,'#first');
    assert(await evaluate(tab,'Timeline.playback() && $("hlRest").textContent.startsWith("Playback · ")'));
    assert(await evaluate(tab,'[...document.querySelectorAll("#acts button")].every(b=>b.disabled && b.title.toLowerCase().includes("playback"))'));
    await evaluate(tab,'document.activeElement.blur()');
    const key=async(key,code,modifiers=0)=>{
        await command('Input.dispatchKeyEvent',{type:'keyDown',key,windowsVirtualKeyCode:code,modifiers},tab.sid);
        await command('Input.dispatchKeyEvent',{type:'keyUp',key,windowsVirtualKeyCode:code,modifiers},tab.sid);
    };
    await key('Z',90,8); const full=await range();
    for (const modifier of [2,4]) {
        await wheel(modifier,0,-300); const zoom=await range();
        assert(zoom[1]-zoom[0]<full[1]-full[0]);
        await key('Z',90,8); assert.deepEqual(await range(),full);
    }
    await wheel(2,0,-450); const zoom=await range();
    await wheel(8,0,200); const pan=await range();
    assert(Math.abs((pan[1]-pan[0])-(zoom[1]-zoom[0]))<=1); assert.notEqual(pan[0],zoom[0]);
    for (const [selector,fraction,dx] of [['#tsvg',.35,-100],['#zoom-thumb',.5,-90],['[data-edge="start"]',.5,120],['[data-edge="end"]',.5,-120]]) {
        const at=await evaluate(tab,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width*${fraction},y:r.y+r.height/2};})()`);
        const before=await range();
        await command('Input.dispatchMouseEvent',{type:'mouseMoved',...at},tab.sid);
        await command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...at},tab.sid);
        await command('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:at.x+dx,y:at.y},tab.sid);
        await command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:at.x+dx,y:at.y},tab.sid);
        assert.notDeepEqual(await range(),before,selector+' did not change range');
    }
    await key('Z',90,8);
    const center=await evaluate(tab,'(()=>{const e=$("tsvg");e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return {x:r.x+r.width*.5,y:r.y+r.height*.5};})()');
    await command('Input.synthesizePinchGesture',{...center,scaleFactor:1.75,gestureSourceType:'mouse'},tab.sid); await delay(150);
    const pinched=await range(); assert(pinched[1]-pinched[0]<full[1]-full[0]);
    await wheel(0,200,0); assert.notDeepEqual(await range(),pinched);
    await command('Input.dispatchMouseEvent',{type:'mouseMoved',...center},tab.sid);
    await command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...center},tab.sid);
    await command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...center},tab.sid);
    await waitFor(tab,'Timeline.playback() && $("tl-time").value===localDate(Timeline.time())');
    await key('+',187); const closer=await range(); await key('-',189); const farther=await range();
    assert(farther[1]-farther[0]>closer[1]-closer[0]);
    await key('Home',36); await key('ArrowRight',39);
    assert(await evaluate(tab,'Timeline.playback()'));
    await click(tab,'#play'); await delay(150); await click(tab,'#play');
    assert.deepEqual(await evaluate(tab,'[...$("speed").options].map(o=>o.value)'),['live','1','10','100','1000','10000']);
    await evaluate(tab,'document.activeElement.blur()'); await key('End',35);
    assert(await evaluate(tab,'!Timeline.playback()'));
    report.playback='Native wheel, Ctrl/Cmd zoom, Shift pan, track/thumb/edge drags, event keys, play/pause, End live and speeds';
}
const [pkg,version,target]=buildId.split("/");
let repository;
let routes;
const makeRoutes=()=>[['overview','#/'],['repository','#/repository/'+encodeURIComponent(repository)],['release','#/release/'+pkg+'/'+version],['build','#/build/'+buildId],['wave','#/wave/'+waveId],['publication','#/publication/'+publicationId]];
try {
    await mkdir(screenshots,{recursive:true});
    if (mode==='reference') {
        report.appearance=[];
        for (const width of [390,768,1440]) {
            for (const [page,hash] of [['overview','#overview'],['repository','#repo-codexui'],['release','#release-codexui-0-6-0'],['build','#build-codexui-0-6-0-debian-forky-armhf'],['wave','#wave-6'],['publication','#pub-288']]) {
                const tab=await open(hash,width); report.appearance.push({page,width,values:await appearance(tab)});
                const {cssContentSize:{height}}=await command('Page.getLayoutMetrics',{},tab.sid);
                await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false},tab.sid);
                const {data}=await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height,scale:1}},tab.sid);
                await writeFile(join(screenshots,`${page}-${width}.png`),Buffer.from(data,'base64'));
                await command('Target.closeTarget',{targetId:tab.targetId}); tabs.delete(tab.sid);
            }
        }
        await writeFile(join(screenshots,'appearance.json'),JSON.stringify(report,null,2)+'\n');
    } else {
    const controller=await open('#/',1440);
    repository=await evaluate(controller,`pageHistory.builds.find(b=>b.id===${JSON.stringify(buildId)})?.repo`);
    routes=makeRoutes();
    if (mode!=='measure') { assert.equal(await evaluate(controller,`pageHistory.publications.find(p=>p.id===Number(${JSON.stringify(publicationId)}))?.plan.length`),1,'the live publication fixture did not freeze one build'); }
    report.scrollPrecision=await evaluate(controller,'(()=>{const before=scrollY;scrollTo(0,100.25);const to=scrollY;scrollBy(0,.25);const by=scrollY;document.scrollingElement.scrollTop=100.25;const element=document.scrollingElement.scrollTop;scrollTo(0,before);return {requested:100.25,scrollTo:to,scrollBy:by,element};})()');
    await snapshotTransferred(controller);
    const baseline=[...controller.requests.values()].filter(r=>r.url.endsWith('/events'));
    report.firstLoad={...frameSize(controller),rawSnapshotBytes:controller.snapshotBytes,gzipSnapshotBytes:gzipSync(controller.snapshotJSON).length,compressedSnapshotBytes:baseline.reduce((n,r)=>n+r.bytes,0),encoding:baseline[0]?.encoding};
    report.firstLoad.allResources={decodedBodyBytes:[...controller.requests.values()].reduce((n,r)=>n+r.decodedBytes,0),transferredBytes:[...controller.requests.values()].reduce((n,r)=>n+r.bytes,0)};
    assert.equal(report.firstLoad.encoding,'gzip');
    await route(controller,'#/build/'+buildId);
    for (const [page,hash] of routes) {
        await evaluate(controller,'window.scrollTo(0,document.documentElement.scrollHeight)');
        const before=controller.requests.size;
        if (page==='wave') {
            await command('Fetch.enable',{patterns:[{urlPattern:'*/api/waves/'+waveId,requestStage:'Request'}]},controller.sid);
            await evaluate(controller,`location.hash=${JSON.stringify(hash)}`);
            const deadline=Date.now()+15000;
            while (!controller.paused && Date.now()<deadline) { await delay(10); }
            assert(controller.paused,'wave request was not intercepted');
            assert(await evaluate(controller,'loading && ["kpi","attRows","relRows","content","history","dbody"].every(id=>$(id).textContent.startsWith("Loading ")) && $("timeline").hidden'));
            await command('Fetch.continueRequest',{requestId:controller.paused},controller.sid);
            await command('Fetch.disable',{},controller.sid);
        }
        await route(controller,hash);
        assert(await evaluate(controller,'!["kpi","attRows","relRows","content","history","dbody"].some(id=>$(id).textContent.startsWith("Loading "))'));
        assert.equal(await evaluate(controller,'window.scrollY'),0,page+' retained the previous page scroll');
        assert(await evaluate(controller,'$("hclock").textContent.startsWith(" · ") && $("hclock").title.includes(browserZone)'),'header clock spacing or zone missing');
        const data=[...controller.requests.values()].slice(before).filter(r=>new URL(r.url).pathname.startsWith('/api/'));
        report.navigation.push({page,requests:data.length,transferredBytes:data.reduce((n,r)=>n+r.bytes,0)});
        if (page!=='wave') { assert.equal(data.length,0,page+' fetched data during current navigation'); }
        assert.equal(await evaluate(controller,'$("timeline").hidden'),page!=='wave');
        assert.equal(await evaluate(controller,'document.querySelectorAll("#relRows .matrix").length'),0);
        assert.deepEqual(await evaluate(controller,'[...document.querySelector("main").children].map(n=>n.id || n.className)'),['head','kpi','content-section','attention','history-section','relations','lanes-section','dd'].map(v=>v==='head'?'head':v));
        assert(await evaluate(controller,'$("content-section").contains($("timeline")) && !$("dd").open'),'playback outside content or Details expanded on navigation');
        if (page==='wave' && mode!=="measure") {
            assert(await evaluate(controller,`(()=>{
                let checked=0, valid=true;
                for (const t of snapshot.tries.filter(t=>t.waves.includes(${JSON.stringify(Number(waveId))}) && t.kind==="build")) {
                    for (const producer of t.parents) {
                        const output=[...rowStore.tables.outputs.values()].find(o=>o.artifact_attempt_id===producer);
                        const actor=[...rowStore.tables.availability_changes.values()].filter(a=>a.output_id===output?.id && a.available).sort((a,b)=>a.id-b.id)[0]?.attempt_id;
                        if (actor && snapshot.tries.find(m=>m.id===actor)?.waves.includes(${JSON.stringify(Number(waveId))})) {
                            checked++; valid&&=[...document.querySelectorAll('.node[data-writer="'+actor+'"]')].some(node=>node.closest('li').querySelector('.cell[data-attempt="'+t.id+'"]'));
                        }
                    }
                }
                return checked>0 && valid && [...document.querySelectorAll(".cause-tree ul")].every(list=>new Set([...list.children].map(n=>n.dataset.key)).size===list.children.length);
            })()`),'recorded publication missing between producer and consumer in the cause tree');
        }
    }
    if (mode!=="measure") {
        await route(controller,'#/build/'+buildId+'/try/4');
        assert.equal(await evaluate(controller,'document.querySelectorAll(".frozen-inputs a").length'),4,'historical retry lost frozen inputs from its originating piece');
        report.historicalRetry={try:4,frozenInputs:4};
        await click(controller,'[role="tab"]');
        await waitFor(controller,'route.parts[4]==="1" && !loading');
        await command('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',windowsVirtualKeyCode:39},controller.sid);
        await command('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',windowsVirtualKeyCode:39},controller.sid);
        await waitFor(controller,'route.parts[4]==="2" && !loading');
        assert(await evaluate(controller,`document.querySelector('[role="tab"][aria-selected="true"]').textContent.startsWith("Try 2")`));
        report.tryTabs='Native click and ArrowRight name and select the corresponding try';
    }
    if (mode!=="measure") { await trackCheck(controller); }
    const cached=await open('#/wave/'+waveId,1440);
    await delay(100);
    const waveRequests=[...cached.requests.values()].filter(r=>r.url.endsWith('/api/waves/'+waveId));
    assert(waveRequests.length && waveRequests.every(r=>r.cached && r.bytes===0),JSON.stringify(waveRequests));
    report.cache=waveRequests;
    await command('Target.closeTarget',{targetId:cached.targetId}); tabs.delete(cached.sid);
    if (mode==="measure") {
        report.matrixClicks=[];
        for (const width of [390,768,1440]) {
            await command('Emulation.setDeviceMetricsOverride',{width,height:700,deviceScaleFactor:1,mobile:false},controller.sid);
            await route(controller,'#/repository/'+encodeURIComponent(repository));
            assert(await evaluate(controller,'document.documentElement.scrollWidth<=document.documentElement.clientWidth'),'production repository matrix overflows '+width);
            await click(controller,'#content .cell'); await waitFor(controller,'route.page==="build" && !loading');
            await route(controller,'#/');
            if (await evaluate(controller,'document.querySelector(".repository-summary button").getAttribute("aria-expanded")==="true"')) { await click(controller,'.repository-summary button'); }
            await click(controller,'.repository-summary button');
            assert(await evaluate(controller,'document.querySelectorAll(".version-summary").length>0 && !document.querySelector("#content .cell")'));
            await click(controller,'.repository-summary a'); await waitFor(controller,'route.page==="repository" && !loading');
            assert(await evaluate(controller,'document.documentElement.scrollWidth<=document.documentElement.clientWidth'),'expanded production repository matrix overflows '+width);
            await click(controller,'#content .cell'); await waitFor(controller,'route.page==="build" && !loading');
            assert(await evaluate(controller,'document.documentElement.scrollWidth<=document.documentElement.clientWidth'));
            report.matrixClicks.push({width,afterLoad:true,afterExpansion:true});
        }
        const before=controller.requests.size;
        await command('Page.reload',{},controller.sid); await delay(120);
        await waitFor(controller,'typeof rowStore!=="undefined" && rowStore?.keys && !loading');
        await snapshotTransferred(controller,before);
        const requests=[...controller.requests.values()].slice(before).filter(r=>r.url.endsWith('/events'));
        // Open EventSource transfer counters may trail the decoded frame. Report
        // the complete frame's zlib size separately from that browser counter.
        report.reload={...frameSize(controller),rawSnapshotBytes:controller.snapshotBytes,gzipSnapshotBytes:gzipSync(controller.snapshotJSON).length,observedStreamBytes:requests.reduce((n,r)=>n+r.bytes,0)};
        await writeFile(join(screenshots,'browser-measurements.json'),JSON.stringify(report,null,2)+'\n');
    } else {
    routes=makeRoutes().map(([page,hash])=>[page,page==='wave' ? '#/wave/'+(liveWaveId || waveId) : hash]);
    await route(controller,'#/repository/owner%2Fa');
    await click(controller,'#content .cell'); await waitFor(controller,'route.page==="build" && !loading');
    await route(controller,'#/'); await click(controller,'.repository-summary button');
    assert(await evaluate(controller,'document.querySelectorAll(".version-summary").length>=2'));
    assert.equal(await evaluate(controller,'document.querySelectorAll("#content .cell").length'),0);
    assert((await evaluate(controller,'document.querySelector(".version-summary .pipeline").title')).includes('39 unsupported'));
    await click(controller,'.repository-summary a'); await waitFor(controller,'route.page==="repository" && !loading');
    await click(controller,'#content .cell'); await waitFor(controller,'route.page==="build" && !loading');
    for (const width of [390,768,1440]) {
        for (const [page,hash] of routes) {
            const tab=await open(hash,width,true); tab.page=page;
            if (page==='overview') { await click(tab,'.repository-summary button'); }
            if (page==='wave') { await route(tab,'#/wave/'+waveId); }
            assert(await evaluate(tab,'[...document.querySelectorAll(".lane")].every(row=>[row.children[1],row.lastChild].every(e=>e.getBoundingClientRect().height<=parseFloat(getComputedStyle(e).lineHeight)))'),'runner lane identity or duration wraps at '+width);
            report.appearance.push({page,width,values:await appearance(tab)});
            const {cssContentSize:{height}}=await command('Page.getLayoutMetrics',{},tab.sid);
            const {data}=await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height,scale:1}},tab.sid);
            await writeFile(join(screenshots,`${page}-${width}.png`),Buffer.from(data,'base64'));
            if (page==='wave') { await route(tab,hash); }
            await evaluate(tab,'$("dd").open=true');
            if (page==='overview') { await waitFor(tab,'modeHistoryLoaded'); }
            const fits=await evaluate(tab,'document.documentElement.scrollWidth<=document.documentElement.clientWidth');
            assert(fits,page+' overflows '+width+(fits ? '' : JSON.stringify(await evaluate(tab,'[...document.querySelectorAll("body *")].filter(e=>e.getClientRects().length && e.getBoundingClientRect().right>document.documentElement.clientWidth).map(e=>({tag:e.tagName,id:e.id,cls:e.className,right:e.getBoundingClientRect().right,text:e.textContent.slice(0,100)})).slice(0,12)'))));
            assert(await evaluate(tab,'[...document.querySelectorAll(".box,#content,#attRows,#relRows,#history,#dbody,.versions,.cause-tree")].every(e=>getComputedStyle(e).maxHeight==="none" && !["auto","scroll"].includes(getComputedStyle(e).overflowY))'));
            assert(await evaluate(tab,'[...document.querySelectorAll("button:disabled,input:disabled")].every(e=>e.title.length>0)'));
            await command('Emulation.setDeviceMetricsOverride',{width,height:400,deviceScaleFactor:1,mobile:false},tab.sid);
            await evaluate(tab,'window.__anchor=[...document.querySelectorAll("#history a,.frozen-inputs a,#dd summary")].find(a=>a.getClientRects().length); __anchor.scrollIntoView({block:"center"}); __anchor.focus();');
            const point=await evaluate(tab,'(()=>{const r=__anchor.getClientRects()[0]; window.__pointerRow=__anchor.closest("[data-key]") || __anchor; return {x:r.x+r.width/2,y:r.y+r.height/2,top:__anchor.getBoundingClientRect().top,rowTop:__pointerRow.getBoundingClientRect().top};})()');
            await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y},tab.sid);
            assert(await evaluate(tab,`__pointerRow.contains(document.elementFromPoint(${point.x},${point.y}))`),'initial pointer must hit the chosen row');
            tab.anchor=point; tab.maxShift=0; tab.samples=0; tab.focusKept=true; tab.pointerKept=true; tab.grew=0; tab.shrank=0;
            tab.flow=await evaluate(tab,'__anchor.getBoundingClientRect().top+scrollY-(parseFloat(document.body.style.translate.split(" ")[1]) || 0)');
        }
    }
    // Real GitHubSim reports and authenticated owner actions make the sections grow and shrink.
    const end=Date.now()+60000;
    let cycle=0;
    while (Date.now()<end) {
        const state=await evaluate(controller,`(()=>{const b=pageHistory.builds.find(b=>b.id===${JSON.stringify(buildId)}); return {stage:b.stage,ack:b.acknowledged,change:b.changes.at(-1)?.id,current:b.current};})()`);
        if (state.stage==='published') { await operate(controller,'rebuild',{item:buildId}); }
        else if (['build_running','queued_on_github'].includes(state.stage) && state.current?.run_id) {
            console.log('SIM_RUN_STARTED '+state.current.run_id);
            await callback(controller,state.current,'claim');
            await callback(controller,state.current,'report',{status:'finished',outcome:'failed',reason:('Compiler failure for the live layout check.\n').repeat(1+cycle%5)}); console.log('SIM_RUN_COMPLETED '+state.current.run_id); cycle++;
        } else if (state.stage==='failed' && !state.ack) { await operate(controller,'acknowledge',{item:buildId,state_change:state.change}); }
        else if (state.stage==='failed' && state.ack) { await operate(controller,'retry',{item:buildId}); }
        const publication=await evaluate(controller,`(()=>{const p=pageHistory.publications.find(p=>p.id===Number(${JSON.stringify(publicationId)}));const a=[...pageHistory.attempts.values()].filter(a=>a.document_id===p?.document_id).at(-1);return {p,a};})()`);
        if (publication.p?.status==='failed') {
            // Observe the failed state on every subscriber before the operator
            // resolves it; otherwise two rendered states can fall between samples.
            const subscribers=[...tabs.values()].filter(t=>t.anchor), id=Number(publicationId);
            await Promise.all(subscribers.map(t=>waitFor(t,`rowStore.tables.publications.get(${id})?.status==="failed" && !renderFrame`)));
            await sampleAnchors();
            await operate(controller,'retry',{publication:publication.a.request});
            await Promise.all(subscribers.map(t=>waitFor(t,`rowStore.tables.publications.get(${id})?.status!=="failed" && !renderFrame`)));
        }
        else if (publication.a?.run_id && !publication.a.outcome && ['dispatched','claimed'].includes(publication.a.run_state)) {
            console.log('SIM_RUN_STARTED '+publication.a.run_id);
            await callback(controller,publication.a,'claim');
            await callback(controller,publication.a,'report',{status:'finished',outcome:'failed',failure:'writer-failure',reason:('Signing failed for the live publication layout check.\n').repeat(1+cycle%5)});
            console.log('SIM_RUN_COMPLETED '+publication.a.run_id); console.log('SIM_ADVANCE 241');
        } else if (publication.a?.outcome && publication.p?.status==='active') { console.log('SIM_ADVANCE 241'); }
        await delay(700);
        await sampleAnchors();
    }
    for (const tab of tabs.values()) {
        if (tab.anchor) {
            if (tab.page==='publication') { assert.equal(await evaluate(tab,`$("kpi").querySelector('[data-measure="Builds"] b').textContent`),'1'); }
            report.layout.push({page:tab.page,width:tab.width,maxShift:tab.maxShift,firstShift:tab.firstShift,samples:tab.samples,focusKept:tab.focusKept,pointerKept:tab.pointerKept,grew:tab.grew,shrank:tab.shrank,firstPointerMiss:tab.firstPointerMiss});

        }
    }
    report.cycles=cycle;
    await writeFile(join(screenshots,'browser-measurements.json'),JSON.stringify(report,null,2)+'\n');
    assert(cycle>=3,'live scenario did not exercise enough changes');
    assert(report.layout.every(r=>r.maxShift===0 && r.focusKept && r.pointerKept),JSON.stringify(report.layout));
    assert(report.layout.every(r=>r.grew>0 && r.shrank>0),'sections above each anchor must both grow and shrink: '+JSON.stringify(report.layout));
    assert.deepEqual(report.errors,[]);
    console.log(JSON.stringify({pages:6,widths:[390,768,1440],liveSeconds:60,cycles:cycle,maxShift:Math.max(...report.layout.map(r=>r.maxShift)),cacheBytes:report.cache.reduce((n,r)=>n+r.bytes,0)}));
    }
    }
} finally {
    await command('Browser.close').catch(()=>{});
    chrome.kill();
}
