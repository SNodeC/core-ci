import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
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
const benchmark=mode==='measure' && process.env.CORECI_DASHBOARD_BENCH;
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
                if (report.liveNetworkFailures && (r?.url.includes("/api/") || r?.url.includes("/events"))) {
                    const failure={path:new URL(r.url).pathname,error:p.errorText};
                    console.log("NETWORK",Date.now(),failure);
                    report.liveNetworkFailures.push(failure);
                }
            }
            if (tab && message.method==="Network.responseReceived") {
                if (tab.requests.get(p.requestId)?.method==="POST") { tab.postStatus=p.response.status; }
                Object.assign(tab.requests.get(p.requestId) || {},{cached:p.response.fromDiskCache || p.response.fromPrefetchCache,headers:p.response.headers,encoding:p.response.headers["Content-Encoding"] || p.response.headers["content-encoding"]});
            }
            if (tab && message.method==="Network.requestServedFromCache") { const r=tab.requests.get(p.requestId); if (r) { r.cached=true; } }
            if (tab && message.method==="Network.loadingFinished") { const r=tab.requests.get(p.requestId); if (r) { r.bytes=p.encodedDataLength; r.finished=true; } }
            if (tab && message.method==="Network.dataReceived") { const r=tab.requests.get(p.requestId); if (r) { r.decodedBytes+=p.dataLength; if (r.url.endsWith("/events")) { r.bytes+=p.encodedDataLength; } } }
            if (tab && message.method==="Network.eventSourceMessageReceived" && p.eventName==="snapshot") { tab.snapshotBytes=Buffer.byteLength(p.data); tab.snapshotJSON=p.data; }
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
            if (message.method==="Runtime.exceptionThrown") { report.errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text); }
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
    assert(matched,expression+"\n"+await evaluate(tab,"document.querySelector('main')?.innerText.slice(0,2000)"));
}
async function attach(targetId,width) {
    const {sessionId:sid}=await command("Target.attachToTarget",{targetId,flatten:true});
    const tab={sid,targetId,width,requests:new Map(),posts:[]}; tabs.set(sid,tab);
    for (const method of ["Page.enable","Runtime.enable","Network.enable"]) { await command(method,{},sid); }
    await command("Emulation.setDeviceMetricsOverride",{width,height:700,deviceScaleFactor:1,mobile:false},sid);
    await command("Emulation.setFocusEmulationEnabled",{enabled:true},sid);
    return tab;
}
async function openGuide(dashboard,page,activate=click) {
    await activate(dashboard,"#help");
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
        assert(userGesture && windowName===(mode==="reference" ? "guide-design-preview" : "core-ci-user-guide"));
        const parent=await command("Browser.getWindowForTarget",{targetId:dashboard.targetId});
        const child=await command("Browser.getWindowForTarget",{targetId:id});
        report.guideWindows??=[];
        report.guideWindows.push({page,windowFeatures,separateWindow:child.windowId!==parent.windowId});
        assert(windowFeatures.includes("width=1100") && windowFeatures.includes("height=800"),JSON.stringify(windowFeatures));
    }
    await waitFor(reader,mode==="reference" ? 'document.querySelector("#reader #chapter")?.innerText.toLowerCase()==="'+page+'"' :
        'document.querySelector("#g-'+page+'")?.checkVisibility() && !location.hash');
    assert(await evaluate(reader,'window===top && !document.querySelector("#help")'));
    await evaluate(reader,"document.fonts.ready",true);
    return reader;
}
async function closeGuide(reader,escape=false) {
    if (mode!=="reference") {
        assert(await evaluate(reader,'!events && !snapshot && !rowStore && performance.getEntriesByType("resource").every(r=>!["fetch","xmlhttprequest","eventsource"].includes(r.initiatorType) && !/\\/(api\\/|events)/.test(r.name))'));
        assert(!reader.snapshotBytes && ![...reader.requests.values()].some(r=>/\/(api\/|events)/.test(r.url)));
    }
    reader.closing=true;
    if (escape) { await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",windowsVirtualKeyCode:27},reader.sid); }
    else { await click(reader,mode==="reference" ? "#reader button" : "#close-guide"); }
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
    if (benchmark && benchmark!=="working") {
        assert(["260e7bc","bbc8aa8","129e942"].includes(benchmark));
        tab.assets=new Map(["index.html","style.css","app.js","rows.js","timeline.js"].map(name=>{
            const type=name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html";
            const body=execFileSync("git",["show",benchmark+":app/dashboard/"+name]).toString("base64");
            return [name==="index.html" ? "/" : "/"+name,{body,type}];
        }));
        await command("Fetch.enable",{patterns:[...tab.assets.keys()].map(path=>({urlPattern:origin+path,requestStage:"Response"}))},sid);
    }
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
    return evaluate(tab,`Object.fromEntries(Object.entries({header:'.top',headline:'.hl',measures:'.kpi',panel:'.box',sectionTitle:'.box>h2',action:'.head .btn:not(.pri):not(.warn)',primaryAction:'.head .btn.pri',restoreAction:'.head .btn.warn',tryPicker:'.try-tabs select',track:'.track'}).flatMap(([name,selector])=>{
        const e=document.querySelector(selector); if (!e || !e.getClientRects().length) { return []; }
        const s=getComputedStyle(e),r=e.getBoundingClientRect();return [[name,{font:s.fontFamily,size:s.fontSize,weight:s.fontWeight,line:s.lineHeight,color:s.color,padding:s.padding,border:s.border,borderRadius:s.borderRadius,height:r.height,x:r.x}]];
    }))`);
}
async function route(tab,hash) {
    await evaluate(tab,`location.hash=${JSON.stringify(hash)}`);
    await waitFor(tab,`location.hash===${JSON.stringify(hash)} && !loading && !loadError`);
    await delay(60);
}
async function click(tab,selector) {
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
    const value=await evaluate(tab,`fetch('/api/'+${JSON.stringify(name)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(body)})}).then(async r=>({status:r.status,body:await r.text()}))`,true);
    assert.equal(value.status,200,value.body);
}
async function sampleAnchors() {
    for (const tab of tabs.values()) {
        if (tab.anchor) {
            const value=await evaluate(tab,`(()=>{const r=__anchor.getBoundingClientRect();const hit=document.elementFromPoint(${tab.anchor.x},${tab.anchor.y});return {top:r.top,x:r.x,width:r.width,height:r.height,flow:r.top+scrollY-(parseFloat(document.body.style.translate.split(" ")[1]) || 0),focus:document.activeElement===__anchor,pointer:__pointerRow.contains(hit) && __pointerRow.getBoundingClientRect().top===${tab.anchor.rowTop},rowTop:__pointerRow.getBoundingClientRect().top,hit:hit?.tagName};})()`);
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
    // A native datetime-local control omits ":00" at an exact minute.
    await waitFor(tab,'Timeline.playback() && $("tl-time").valueAsNumber===Date.parse(localDate(Timeline.time())+"Z")');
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
async function eventNavigation() {
    const tab=await open('#/wave/'+waveId,768,true);
    const key=async(key,code)=>{
        for (const type of ['keyDown','keyUp']) { await command('Input.dispatchKeyEvent',{type,key,windowsVirtualKeyCode:code},tab.sid); }
    };
    // A pending dependent changes state between real job timestamps in this isolated tab.
    const expected=await evaluate(tab,`(()=>{
        const w=snapshot.waves[route.parts[0]], tables=rowStore.tables;
        const attempts=w.attempts.map(id=>pageHistory.attempts.get(id));
        const first=attempts.find(a=>a.kind==="build" && a.completed_at-a.claimed_at>=7);
        const item=pageHistory.builds.find(b=>b.package==='g' && b.target==='t1').item_id;
        w.items.push(item);
        const start=first.claimed_at, changed=[];
        for (const [offset,disposition] of [[1,"blocked"],[3,"waiting"],[4,"queued"]]) {
            const id=100000+offset;
            tables.item_state_changes.set(id,{id,item_id:item,at:start+offset,attempt_id:null,state:"enrolled",disposition,reason:"Waiting for a prerequisite"});
            changed.push(id);
        }
        tables.state_acknowledgements.set(changed[0],{acknowledged_at:start+2,acknowledged_by:"operator"});
        const producer=first.id, later=w.last+20;
        snapshot.waves[9001]={id:9001,kind:"retry",at:start+3,repeated_attempt_id:producer,attempts:[],items:[],running:false};
        snapshot.waves[9002]={...snapshot.waves[9001],id:9002,at:later};
        snapshot.waves[9003]={...snapshot.waves[9001],id:9003,at:start+5,repeated_attempt_id:999999};
        w.state_changes.push(...changed);
        pageHistory=rowStore.history(snapshot);
        render();
        const marks=[w.at,w.last,...attempts.flatMap(a=>[a.dispatched_at,a.claimed_at,a.completed_at]),
            ...w.state_changes.map(id=>tables.item_state_changes.get(id).at),start+2,
            ...[...tables.writer_state_changes.values()].filter(c=>c.event_id===w.id || w.attempts.includes(c.attempt_id)).map(c=>c.at),
            ...[...tables.availability_changes.values()].filter(c=>w.attempts.includes(c.attempt_id)).map(c=>c.at)];
        return {start,changed,marks: [...new Set(marks.filter(t=>t!=null && t>=w.at && t<=w.last))].sort((a,b)=>a-b),
            jobs:attempts.map(a=>[a.id,a.dispatched_at,a.claimed_at,a.completed_at])};
    })()`);
    const {start,marks,jobs}=expected;
    assert(!marks.includes(start+5) && marks.includes(start+1) && marks.includes(start+2));
    const verify=async t=>{
        const state=await evaluate(tab,`({
            time:Timeline.time(), playback:Timeline.playback(),address:+new URL(location.href).searchParams.get("t"),
            clock:$("tl-time").valueAsNumber===Date.parse(localDate(Timeline.time())+"Z") && $("clock").innerText.includes(localStamp(Timeline.time())),
            cursor:Number($("tcur").getAttribute("x1")),summary:$("hlRest").textContent,
            nodes:[...document.querySelectorAll(".node.retry a")].map(a=>a.hash),
            slots:[...document.querySelectorAll("#lanes .lane")].map(n=>+n.dataset.key),
            counts:Object.fromEntries([...$("kpi").children].map(n=>[n.dataset.measure,+n.lastChild.innerText]))
        })`);
        assert(state.playback && state.clock && state.cursor>=0 && state.cursor<=1000,JSON.stringify(state));
        assert.equal(state.time,t); assert.equal(state.address,t);
        assert.equal(state.nodes.includes("#/wave/9001"),t>=start+3);
        assert(!state.nodes.includes("#/wave/9002") && !state.nodes.includes("#/wave/9003"));
        assert.deepEqual(state.slots,jobs.filter(([,a,,b])=>a<=t && t<b).map(([id])=>id));
        if (t>=start && t<=start+4) {
            assert.equal(state.counts.Blocked||0,Number(t===start+1 || t===start+2));
            assert.equal(state.summary.includes("acknowledged"),t===start+2);
            assert.equal(state.counts.Waiting||0,Number(t===start+3));
        }
    };
    await click(tab,'#first');
    await key('+',187);
    await verify(marks[0]);
    const pt=await evaluate(tab,'(()=>{const r=$("tsvg").getBoundingClientRect();return {x:r.x+22,y:r.y+12};})()');
    await command("Input.dispatchMouseEvent",{type:"mouseWheel",...pt,deltaX:90,deltaY:0},tab.sid);
    await waitFor(tab,'Number(new URL(location.href).searchParams.get("range").split(",")[0])>snapshot.waves[route.parts[0]].at');
    for (const direction of [1,-1]) {
        const times=direction>0 ? marks : marks.toReversed();
        if (direction<0) { await verify(times[0]); }
        for (const t of times.slice(1)) {
            await click(tab,direction>0 ? '#fwd' : '#back');
            await verify(t);
        }
    }
    await evaluate(tab,'$("speed").value="10"; $("speed").dispatchEvent(new Event("change"));document.activeElement.blur()');
    for (const t of marks.slice(1)) { await key("ArrowRight",39); await verify(t); }
    await key("ArrowRight",39);
    assert(await evaluate(tab,'!Timeline.playback() && [...document.querySelectorAll(".node.retry a")].some(a=>a.hash==="#/wave/9002")'));
    for (const t of marks.toReversed()) { await key("ArrowLeft",37); await verify(t); }
    await evaluate(tab,`$("tl-time").value=localDate(${start+5}); $("tl-time").dispatchEvent(new Event("change"))`);
    await key("ArrowRight",39); await verify(marks.find(t=>t>start+5));
    await key("ArrowLeft",37); await verify(start+4);
    // When the newest running event is in the current second, Back still moves.
    // Freeze only this synthetic clock. A real SSE patch calls setConnection and clears staleAt.
    await evaluate(tab,`events.close(); snapshot.waves[route.parts[0]].running=true; staleAt=${marks.at(-1)}; render()`);
    await key("End",35);
    await key("ArrowLeft",37); await verify(marks.at(-2));
    await key("ArrowRight",39);
    assert(await evaluate(tab,'!Timeline.playback() && Timeline.time()===staleAt'));
    assert.equal(await evaluate(tab,'staleAt'),marks.at(-1));
    await command('Target.closeTarget',{targetId:tab.targetId}); tabs.delete(tab.sid);
    report.eventSteps={liveBoundary:true,distinct:marks.length,buttonAndKeyVisits:marks.length*4,betweenClaimAndCompletion:[1,2,3,4],scope:"one wave"};
}
async function capture(tab,name,viewport=false) {
    const {cssContentSize}=await command('Page.getLayoutMetrics',{},tab.sid);
    const clip={x:0,y:0,width:tab.width,height:cssContentSize.height,scale:1};
    const options=viewport ? {captureBeyondViewport:false} : {captureBeyondViewport:true,clip};
    const {data}=await command('Page.captureScreenshot',{format:'png',...options},tab.sid);
    await writeFile(join(screenshots,name+'.png'),Buffer.from(data,'base64'));
}
async function checkRows(tab,page) {
    const result=await evaluate(tab,`(()=>{
        const visible=selector=>[...document.querySelectorAll(selector)].filter(n=>n.getClientRects().length);
        const rows={}, problems=[];
        const check=(name,nodes)=>{
            const heights=[...new Set(nodes.map(n=>n.getBoundingClientRect().height))];
            if (nodes.length) { rows[name]={count:nodes.length,heights}; }
            if (heights.length>1) { problems.push(name+" heights "+heights); }
        };
        for (const selector of [".repository-summary",".version-summary",".failure",".node",".grouped>summary",
            ".matrix tbody tr",".lane"]) { check(selector,visible(selector)); }
        for (const table of visible("table.list,table.facts")) {
            check(table.parentNode.id || table.parentNode.parentNode.className,[...table.tBodies[0].rows]);
        }
        const summaries=visible(".coverage-row");
        check("coverage",summaries);
        const metrics={};
        const spread=(key,values)=>{
            if (values.length) {
                const px=Math.max(...values)-Math.min(...values);
                metrics[key]=Math.max(metrics[key] || 0,px);
                if (px>1) { problems.push(key+" deviation "+px); }
            }
        };
        function aligned(kind,rows,label,bar,counter) {
            const rect=n=>n.getBoundingClientRect();
            const center=n=>rect(n).y+rect(n).height/2;
            const cells=selector=>rows.map(r=>r.querySelector(selector)).filter(n=>n?.checkVisibility());
            const labels=cells(label),numbers=cells(counter),tracks=bar ? cells(bar) : [];
            spread(kind+" disclosure",rows.map(r=>rect(r).x));
            spread(kind+" label",labels.map(n=>rect(n).left));
            spread(kind+" counter",numbers.map(n=>rect(n).right));
            for (const k of ["left","right","width"]) { spread(kind+" "+k,tracks.map(n=>rect(n)[k])); }
            for (const n of numbers) {
                if (getComputedStyle(n).textAlign!=="right" || !getComputedStyle(n).fontVariantNumeric.includes("tabular-nums")) { problems.push(kind+" numeric alignment"); }
            }
            for (const row of rows) {
                const peers=[label,bar,counter].filter(Boolean).map(s=>row.querySelector(s)).filter(n=>n?.checkVisibility());
                spread(kind+" centers",peers.map(center));
            }
        }
        aligned("coverage",summaries,".name",".pipeline",".cnt");
        aligned("runner",visible(".lane"),":scope>div",".lb",".rem");
        for (const host of visible(".cause-tree,.cause-tree ul")) {
            const siblings=[...host.querySelectorAll(":scope>li>details>.node")].filter(n=>n.checkVisibility());
            aligned("cause",siblings,".who",null,".cnt");
            aligned("branches",siblings,".who",null,".branches");
        }
        for (const parent of new Set(visible(".grouped").map(n=>n.parentNode))) {
            aligned("section",[...parent.querySelectorAll(":scope>.grouped>summary")].filter(n=>n.checkVisibility()),":scope>div",null,".cnt");
        }
        for (const table of visible("table")) {
            const rows=[...table.tBodies[0].rows];
            for (let i=0;i<rows[0]?.cells.length;i++) {
                const rects=rows.map(r=>r.cells[i].getBoundingClientRect());
                spread("table left",rects.map(r=>r.x));
                spread("table right",rects.map(r=>r.right));
            }
        }
        for (const selector of [".name",".pipeline",".cnt",".results"]) {
            const x=summaries.map(row=>row.querySelector(selector)).filter(n=>n.getClientRects().length).map(n=>n.getBoundingClientRect().x);
            if (new Set(x).size>1) { problems.push(selector+" unaligned "+x); }
        }
        for (const row of summaries) {
            const first=row.querySelector(".name").getBoundingClientRect();
            const count=row.querySelector(".cnt").getBoundingClientRect();
            if (Math.abs(first.y+first.height/2-count.y-count.height/2)>.1) { problems.push("unaligned "+row.innerText); }
            const density=innerWidth>900 ? 30 : innerWidth>760 ? 44 : 88;
            if (row.getBoundingClientRect().height!==density) { problems.push("unexpected density "+row.getBoundingClientRect().height); }
        }
        for (const line of visible(".line")) {
            if (line.scrollWidth>line.clientWidth+1 && !line.nextElementSibling?.matches("button.more")) {
                problems.push("unreachable overflow "+line.innerText.slice(0,55));
            }
        }
        if (document.documentElement.scrollWidth>innerWidth) { problems.push("page overflow"); }
        return {width:innerWidth,rows,metrics,problems:problems.slice(0,4)};
    })()`);
    assert.deepEqual(result.problems,[],page+" at "+result.width+" "+JSON.stringify(result.problems));
    (report.rowMeasurements??=[]).push({page,width:result.width,rows:result.rows,metrics:result.metrics});
}
// A closed group owns a summary only. Exercise the real disclosure before inspecting its records.
async function reveal(tab,selector) {
    await evaluate(tab,`(()=>{
        for (const box of document.querySelectorAll(${JSON.stringify(selector)})) {
            if (!box.open && !box.hidden) { box.firstChild.click(); }
        }
        render();
    })()`);
}
async function matrixClick(tab) {
    await click(tab,".comparison .distribution:not([hidden])>summary");
    await waitFor(tab,'document.querySelector("#content .cell")?.checkVisibility()');
    const href=await evaluate(tab,'document.querySelector("#content .cell").hash');
    await click(tab,"#content .cell");
    await waitFor(tab,'route.page==="build" && !loading && location.hash==='+JSON.stringify(href));
}
async function touchChecks() {
    const tab=await open('#/repository/owner%2Fa',390,true);
    await command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2},tab.sid);
    const tap=async selector=>{
        const point=await evaluate(tab,`(()=>{
            const el=document.querySelector(${JSON.stringify(selector)});
            el.scrollIntoView({block:"center"});
            const r=el.getBoundingClientRect();
            return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height};
        })()`);
        assert(point.width>=44 && point.height>=44,selector+' '+JSON.stringify(point));
        await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:point.x,y:point.y}]},tab.sid);
        await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]},tab.sid);
        await delay(110);
    };
    await tap(".comparison .distribution:not([hidden])>summary");
    await waitFor(tab,'$("supported").checked && document.querySelectorAll(".matrix .cell").length===2');
    await tap('#legend label');
    await reveal(tab,'.distribution');
    await waitFor(tab,'!$("supported").checked && document.querySelectorAll(".matrix .unsupported").length===78');
    assert(await evaluate(tab,'document.documentElement.scrollWidth<=innerWidth && document.querySelector(".matrix tbody a").innerText==="2.0.0"'));
    await capture(tab,'expanded-matrix',true);
    await tap('.matrix .published');
    await waitFor(tab,'route.page==="build" && !loading && route.parts[1]==="2.0.0"');
    await tap('#crumb a[href^="#/repository/"]');
    await waitFor(tab,'route.page==="repository" && !loading');
    await tap('.logo');
    await waitFor(tab,'route.page==="" && !loading');
    await tap('.repository-summary');
    await waitFor(tab,'document.querySelector(".version-summary a")');
    await command('Emulation.setEmulatedMedia',{features:[{name:"prefers-color-scheme",value:"dark"}]},tab.sid);
    for (const [page,hash] of makeRoutes()) {
        await route(tab,page==='build' ? hash+'/try/3' : hash);
        assert(await evaluate(tab,'matchMedia("(prefers-color-scheme: dark)").matches && document.documentElement.scrollWidth<=innerWidth'));
        if (page==='build') {
            assert.equal(await evaluate(tab,'getComputedStyle(document.querySelector(".try-result .failed")).color'),'rgb(154, 163, 171)');
        }
        await evaluate(tab,'window.scrollTo(0,0)');
        await capture(tab,'dark-'+page,true);
    }
    await route(tab,'#/wave/'+waveId);
    await evaluate(tab,'document.querySelectorAll(".cause-tree summary").forEach(s=>{ if (!s.parentNode.open) { s.click(); } }); render()');
    assert(await evaluate(tab,'document.querySelectorAll(".cause-tree ul ul ul ul ul .node").length && $("content").innerText.includes("Same shared work") && $("content").innerText.includes("Refresh via")'));
    await tap('#first');
    await waitFor(tab,'Timeline.playback()');
    await tap('#fwd');
    await tap('#back');
    await tap('#play');
    await command('Target.closeTarget',{targetId:tab.targetId}); tabs.delete(tab.sid);
    report.emulatedTouch=['matrix filter','version order','cell','parent','overview','expansion','wave controls'];
}
// Enlarge a private browser projection only. Never submit actions with these synthetic identities.
async function scaleChecks() {
    const tab=await open('#/',320,true);
    await evaluate(tab,`(()=>{
        events.close();
        const build=pageHistory.builds.find(b=>b.id===${JSON.stringify(buildId)});
        const originals=snapshot.tries.filter(t=>t.item_id===build.item_id);
        for (const t of originals) { t.number+=300; }
        for (let i=1;i<=300;i++) {
            snapshot.tries.push({...originals[0],number:i,id:10000+i,document_id:10000+i,waves:[],outcome:"failed"});
            snapshot.waves[10000+i]={...Object.values(snapshot.waves)[0],id:10000+i,attempts:[],items:[],running:false};
        }
        const t=rowStore.tables;
        const repo=t.repositories.values().find(r=>r.name===build.repo);
        for (let i=1;i<=60;i++) {
            t.repositories.set(10000+i,{...repo,id:10000+i,name:"research/build-tools-"+i,declaration:{title:"Distribution integration "+i}});
        }
        pageHistory=rowStore.history(snapshot);
        for (const b of pageHistory.builds.filter(b=>["e","f"].includes(b.package) && b.target==="t1")) {
            b.stage="failed";
            b.reason="Package verification failed in the distribution-specific integration tests. ".repeat(10);
            b.attention=true;
            b.acknowledged=false;
            b.actions=["acknowledge","retry"];
        }
        render();
    })()`);
    assert(await evaluate(tab,'document.querySelectorAll(".repository-summary").length<10 && !$("finder").hidden && !$("history").querySelector("tbody tr")'));
    await click(tab,'#locate');
    await command("Input.insertText",{text:"tools-60"},tab.sid);
    assert(await evaluate(tab,'$("content").innerText.includes("Distribution integration 60") && !$("attention").hidden'));
    await click(tab,'#all-repos');
    await reveal(tab,"#history details");
    assert(await evaluate(tab,'$("history").querySelectorAll("tbody tr").length>300 && document.querySelectorAll(".repository-summary").length>60 && $("attRows").querySelectorAll(".failure-group").length>=2 && $("attention").offsetTop<$("content-section").offsetTop'));
    const counts=await evaluate(tab,`(()=>{
        const first=pageHistory.builds.find(b=>b.package==="e" && b.target==="t1");
        first.superseded_by="e/2.0.0/t1";
        first.attention=false;
        first.actions=["retry"];
        render();
        return [$("hlRest").textContent,$("attRows").innerText,$("hlText").textContent,$("content").innerText];
    })()`);
    assert(counts[0].includes("1 superseded") && /\d+ needs? attention/.test(counts[0]) && counts[2]==="Needs attention");
    assert(!counts[1].includes("e/1.0.0/t1") && counts[3].includes("1 superseded"));
    assert(await evaluate(tab,`(()=>{
        const row=document.createElement("div");
        const mixed=progress([{stage:"failed",attention:true},{stage:"blocked",superseded_by:"new"},
            {stage:"failed",superseded_by:"new",acknowledged:true},{stage:"blocked",acknowledged:true},
            {stage:"published"},{stage:"unsupported"}],row);
        const busy=progress([{stage:"build_running"},{stage:"queued"},{stage:"failed",superseded_by:"new"}]);
        return busy.outcomes==="1 building · 1 queued · 1 failed" && busy.review==="1 superseded" && !busy.alert &&
            mixed.ratio==="1/5" && mixed.alert==="1 needs attention" && mixed.outcomes==="2 failed · 2 blocked" &&
            mixed.review==="2 superseded (1 acknowledged) · 1 acknowledged separately" &&
            row.querySelector(".acknowledged").style.flexGrow==="1" && row.querySelector(".superseded").style.flexGrow==="2" &&
            row.querySelector(".failed").style.flexGrow==="1" && !row.querySelector(".blocked,.unsupported");
    })()`),"the acknowledgement intersection contributes once, independently of actionability");
    await checkRows(tab,"scale");
    const retry=await evaluate(tab,`(()=>{
        const host=document.createElement("section");
        $("content").append(host);
        const row=pageHistory.builds.find(b=>b.package==="a" && b.target==="t1");
        const latest={...row,release:"a/2.0.0",version:"2.0.0",state_change:12,stage:"failed",attention:true};
        const prior={...row,release:"a/1.0.0",version:"1.0.0",state_change:11,stage:"build_running"};
        const other={...prior,stage:"published",state_change:10};
        const read=()=>{
            targets(host,[latest,prior,other],"links");
            return [...host.querySelectorAll("summary .size,summary .cnt")].map(e=>e.innerText);
        };
        const active=read();
        prior.stage="published";
        const failed=read();
        host.remove();

        return [active,failed];
    })()`);
    assert.deepEqual(retry,[["v1.0.0","1/2"],["v2.0.0","0/1"]]);
    const dependency=await evaluate(tab,`(()=>{
        const host=document.createElement("section");
        $("content").append(host);
        targets(host,pageHistory.builds.filter(b=>["a","z"].includes(b.package)),"links");
        const rows=[...host.querySelectorAll(":scope>.distribution>summary")];
        const result={count:rows.length,unsupported:host.innerText.includes("No supported targets"),
            heights:[...new Set(rows.map(n=>n.getBoundingClientRect().height))]};
        host.remove();
        return result;
    })()`);
    assert(dependency.count>1 && dependency.unsupported && dependency.heights.length===1,JSON.stringify(dependency));
    const closed=await evaluate(tab,'document.querySelector(".failure").getBoundingClientRect().height');
    await click(tab,'.failure .more');
    assert(await evaluate(tab,`(()=>{const line=document.querySelector(".failure .line");
        return line.innerText.length>500 && line.scrollWidth<=line.clientWidth && line.getBoundingClientRect().height>${closed};
    })()`),"the complete reason can be read on a narrow phone");
    await click(tab,'.failure .more');
    assert.equal(await evaluate(tab,'document.querySelector(".failure").getBoundingClientRect().height'),closed);
    await capture(tab,'long-reasons',true);
    await route(tab,'#/build/'+buildId);
    await waitFor(tab,'document.querySelector(".try-tabs select")?.options.length===305');
    await route(tab,'#/build/'+buildId+'/try/303');
    assert(await evaluate(tab,'$("hlRest").textContent.includes("Published") && document.querySelector(".try-result .failed") && document.querySelector(".try-tabs select").selectedIndex===302 && document.querySelector(".try-result").getBoundingClientRect().bottom<innerHeight'));
    await capture(tab,'hundreds-of-tries',true);
    await route(tab,'#/build/'+buildId);
    await click(tab,'.package-files button');
    await waitFor(tab,'$("dd").open && !detailsLoading && document.querySelector(".artifacts summary")');
    await evaluate(tab,`(()=>{
        const tables=rowStore.tables, attempt_id=selectedTry(pageHistory.builds.find(b=>b.id===${JSON.stringify(buildId)})).id;
        for (let i=0;i<240;i++) {
            const id=80000+i;
            tables.artifact_splits.set(id,{id,attempt_id,version:"2.4.0",arch:i%2?"amd64":"armhf",name:"library-"+i,file:i+".deb",sha256:"a".repeat(64)});
            tables.inventory.set(id,{id,split_id:id,path:"pool/library/"+i+".deb",served_sha256:"b".repeat(64)});
        }
        render();
    })()`);
    assert(await evaluate(tab,'!document.querySelector(".artifacts tbody tr")'));
    await reveal(tab,".artifacts details");
    assert(await evaluate(tab,'document.querySelectorAll(".artifacts tbody tr").length>=240'));
    await evaluate(tab,'document.querySelectorAll(".artifacts details").forEach(d=>d.open=false);render()');
    await click(tab,'.artifacts details[data-key="2.4.0 · amd64"] summary');
    await waitFor(tab,'document.querySelector(".artifacts details[open] tr")');
    assert(await evaluate(tab,'document.querySelectorAll(".artifacts details[open] tr").length===121 && document.querySelector(".artifacts").innerText.includes("pool/library/239.deb")'));
    await evaluate(tab,`(()=>{
        const repo=rowStore.tables.repositories.values().find(r=>r.name==="owner/e");
        repo.name="distribution-engineering/continuous-integration-for-embedded-platforms";
        for (const t of rowStore.tables.targets.values()) {
            t.environment.distribution=t.id%2 ? "firmware" : "stable-linux";
            t.environment.release=String(20+t.id%6);
            t.environment.arch="aarch64-cortex-a53-"+t.id;
        }
        pageHistory=rowStore.history(snapshot);
    })()`);
    await route(tab,'#/repository/distribution-engineering%2Fcontinuous-integration-for-embedded-platforms');
    await click(tab,'#legend label');
    await reveal(tab,'.comparison .distribution');
    for (const width of [320,390,600,601,760,761,768,900,901,1100,1440]) {
        await command('Emulation.setDeviceMetricsOverride',{width,height:760,deviceScaleFactor:1,mobile:false},tab.sid);
        await delay(80);
        assert(await evaluate(tab,'document.documentElement.scrollWidth<=innerWidth && document.querySelectorAll(".matrix .cell").length===40 && document.querySelectorAll(".comparison .distribution>summary").length>=2 && document.querySelectorAll(".matrix thead").length>=2'),'long target matrix at '+width);
    }
    await command('Emulation.setDeviceMetricsOverride',{width:390,height:820,deviceScaleFactor:1,mobile:false},tab.sid);
    await evaluate(tab,'window.scrollTo(0,0)');
    tab.width=390;
    await delay(80);
    await capture(tab,'long-matrix',true);
    await evaluate(tab,`(()=>{
        const p=pageHistory.publications.find(p=>p.plan.length), b=pageHistory.builds.find(b=>b.current);
        p.status="active";
        p.plan=Array.from({length:200},(_,i)=>{
            const id=60000+i, group=Math.floor(i/40), version="1.0."+group, release=b.package+"/"+version;
            const target="target-"+i, item_id=id, build={...b,item_id,target,release,version,id:release+"/"+target,
                distribution:i%2 ? "Stable" : "Testing",platform:String(Math.floor(i/4)),architecture:"arch-"+i%4};
            pageHistory.directory.set(id,{id,item_id,number:1,waves:[]});
            pageHistory.items.set(item_id,build);
            rowStore.tables.outputs.set(id,{id,artifact_attempt_id:id});
            rowStore.tables.publication_retirements.set(id,{output_id:id,publication_id:p.id});
            return {position:i,build,attempt_id:id};
        });
        route={page:"publication",parts:[String(p.id)]};
        for (const id of ["content","relRows","history","dbody"]) { $(id).replaceChildren(); }
        render();
    })()`);
    assert(await evaluate(tab,'document.querySelectorAll(".operation details").length===5 && !document.querySelector(".operation .cell")'));
    await reveal(tab,'.operation details,.retired details');
    assert(await evaluate(tab,'document.querySelectorAll(".operation .cell.planned").length===200'));
    assert(await evaluate(tab,'document.querySelector(".retired summary").innerText.includes("200 planned retirements") && document.querySelectorAll(".retired details").length===5 && document.querySelectorAll(".retired tbody tr").length===200'));
    await evaluate(tab,'document.querySelectorAll(".retired details").forEach(d=>d.open=false);render()');
    await click(tab,'.retired>summary');
    await click(tab,'.retired details summary');
    await waitFor(tab,'document.querySelector(".retired tbody a")');
    assert(await evaluate(tab,'document.querySelector(".retired tbody a").checkVisibility() && document.documentElement.scrollWidth<=innerWidth'));
    await command('Target.closeTarget',{targetId:tab.targetId}); tabs.delete(tab.sid);
    report.syntheticScale={artifacts:240,retirements:200,plannedBuilds:200,extraWaves:300,extraRepositories:60,tries:305,distributions:2,targets:40};
}
async function operatorChecks(tab) {
    const check=async(expression,message)=>assert(await evaluate(tab,expression),message+'\n'+await evaluate(tab,'document.querySelector("main").innerText.slice(0,900)'));
    const resize=async width=>{
        tab.width=width;
        await command('Emulation.setDeviceMetricsOverride',{width,height:760,deviceScaleFactor:1,mobile:false},tab.sid);
        await delay(80);
    };
    const intercept=async path=>{
        tab.paused=null;
        await command('Fetch.enable',{patterns:[{urlPattern:'*/api/'+path,requestStage:'Request'}]},tab.sid);
    };
    const intercepted=async()=>{
        const end=Date.now()+4000;
        while (!tab.paused && Date.now()<end) { await delay(10); }
        assert(tab.paused,'missing intercepted action');
    };
    await route(tab,'#/');
    await check('$("hlText").textContent==="Needs attention" && $("hlRest").textContent.includes("running") && $("hlRest").querySelector("a")', 'simultaneous live activity, failure and current feed');
    await check('!document.querySelector(".consequence") && document.querySelector(".failure-group summary").innerText.includes("2 blocked")',"consequence summary first");
    await click(tab,'.failure-group summary');
    await waitFor(tab,'document.querySelector(".consequence a")?.checkVisibility()');
    await check('document.querySelectorAll(".failure-group").length===1 && document.querySelectorAll(".consequence").length===2 && document.querySelectorAll("#attRows .pri").length===1 && !document.querySelector(".consequence .pri") && !selectedFailures.size','only the root of two blocked builds can be retried, expansion selects nothing');
    await check('document.querySelector(".consequence a").checkVisibility()',"inspect an individual blocked target");
    await check('$("attRows").compareDocumentPosition($("selection-tools")) & Node.DOCUMENT_POSITION_FOLLOWING && document.querySelector(".failure .pri").offsetTop<document.querySelector(".consequence").offsetTop', 'root retry precedes consequences and bulk acknowledgement');
    await click(tab,'.failure-group summary');
    await check('$("attention").getBoundingClientRect().top<innerHeight && $("attention").offsetTop<$("activity").offsetTop && $("activity").offsetTop<$("lanes-section").offsetTop && $("lanes-section").offsetTop<$("content-section").offsetTop && $("content-section").offsetTop<$("history-section").offsetTop','operational order');
    await checkRows(tab,"actionable");
    await intercept("retry");
    await click(tab,".failure .pri");
    await intercepted();
    await checkRows(tab,"submitting retry");
    await check('document.querySelector(".failure .pri:disabled")?.ariaDescription==="Submitting…" && $("toast").innerText.includes("Submitting Retry")','in-place pending state and visible feedback');
    await command('Fetch.fulfillRequest',{requestId:tab.paused,responseCode:409,body:Buffer.from(JSON.stringify({message:'fixture rejection'})).toString('base64')},tab.sid);
    await command('Fetch.disable',{},tab.sid);
    await waitFor(tab,'$("toast").innerText.includes("fixture rejection") && document.querySelector(".failure .pri:enabled")');
    await click(tab,'#toast button');
    await check('!document.querySelector(".pipeline .unsupported") && $("capacity").textContent.includes("available") && $("hlRest").textContent.includes("5 of 9 published")','supported counts and available capacity');
    await check('!$("history-section").open',"settled history is secondary even on desktop");
    await click(tab,'#history-title');
    await click(tab,'#history summary');
    await waitFor(tab,'$("history").querySelector("tbody tr")?.checkVisibility()');
    await check('[...$("history").querySelectorAll("tbody tr")].some(row=>row.innerText.includes("1 failed") && row.innerText.includes("Settled")) && !$("history").innerText.includes("40 tries")',"settlement does not imply success and unsupported configurations are not build tries");
    await intercept('dispatch-paused');
    await click(tab,'#acts button');
    await intercepted();
    await check('document.querySelector("#acts button").disabled && $("toast").innerText.includes("Submitting")','pending submission indicator');
    await click(tab,'#acts button');
    await command('Fetch.continueRequest',{requestId:tab.paused},tab.sid);
    await command('Fetch.disable',{},tab.sid);
    await waitFor(tab,'$("hlRest").textContent.includes("Dispatch paused") && $("toast").innerText.includes("accepted")');
    assert.equal([...tab.requests.values()].filter(r=>r.url.endsWith('/api/dispatch-paused')).length,1);
    await check('$("hlRest").textContent.includes("running") && !$("attention").hidden && $("toast").getBoundingClientRect().bottom<=innerHeight','visible feedback and independent pause');
    await click(tab,'#toast button');
    await capture(tab,'paused-failure');
    await resize(390);
    await capture(tab,'paused-failure-mobile');
    await checkRows(tab,"paused");
    await check('$("running").innerText.includes("blocked") && $("running").innerText.includes("Awaiting runner · publication") && !$("running").innerText.includes("executing")', 'blocked waves and writer wait are not executing');
    await check('document.querySelector("#attRows .pri").getBoundingClientRect().top<innerHeight','root intervention visible on mobile');
    await click(tab,'#acts button');
    await waitFor(tab,'!snapshot.paused && $("toast").innerText.includes("accepted")');
    await click(tab,'#toast button');
    await click(tab,'.failure-group>label input');
    await click(tab,'.selection summary');
    await check('!document.querySelector(".consequence") && document.querySelectorAll(".selection a").length===3 && [...document.querySelectorAll(".selection a")].every(a=>a.checkVisibility() && a.innerText.includes("state №"))',"review selected states even when blocked targets are collapsed");
    const ackCount=()=>tab.posts.filter(p=>p==="/api/acknowledge").length;
    const beforeAck=ackCount();
    await click(tab,'#selection-tools [data-key="acknowledge"] button');
    await waitFor(tab,'$("attention").hidden && $("toast").innerText.includes("3 acknowledged")');
    await click(tab,'#toast button');
    await check('$("hlText").textContent==="Acknowledged problems" && $("hlRest").textContent.includes("3 acknowledged") && $("hl").matches(".wait") && !$("hl").matches(".ok,.act") && $("kpi").innerText.match(/Failed\\s*1/) && $("kpi").innerText.match(/Blocked\\s*2/) && document.querySelectorAll(".pipeline .acknowledged").length>=3',"acknowledgement leaves failed and blocked counts, without claiming success or requiring action");
    await capture(tab,'acknowledged-group');
    await checkRows(tab,"acknowledged");
    assert.equal(ackCount()-beforeAck,1,"one outgoing POST per acknowledgement");
    report.acknowledgmentPosts=ackCount()-beforeAck;
    await check('$("running").innerText.includes("blocked") && !$("running").querySelector(".blocked")',"acknowledged blocks remain visible without red alerts in running waves");
    await route(tab,'#/build/f/1.0.0/t1');
    await check('$("hlRest").innerText.includes("Failed") && $("content").innerText.includes("Acknowledged") && $("content").innerText.includes("owner") && $("hl").matches(".wait") && document.querySelector(".try-result .failed.acknowledged")','acknowledged failure remains failed');
    await capture(tab,'acknowledged');
    const failedWave=await evaluate(tab,'document.querySelector(".try-content a").hash');
    await route(tab,failedWave);
    await check('$("hlRest").textContent.includes("Settled") && $("kpi").textContent.includes("Failed") && $("hlRest").textContent.includes("acknowledged") && !$("hl").classList.contains("ok")',"settled failed wave with a subsequent acknowledgement");
    await click(tab,'#first');
    await check('Timeline.playback() && !$("hlRest").textContent.includes("acknowledged") && !$("kpi").innerText.includes("Failed") && !$("content").querySelector(".cell.failed") && $("attention").hidden',"failure and acknowledgement are absent before the failure");
    await route(tab,'#/release/z/1.0.0');
    await check('$("hlRest").innerText.includes("No supported targets") && !$("hl").classList.contains("ok") && !$("hl").classList.contains("act") && !$("unsupported").hidden','unsupported only');
    await capture(tab,'unsupported');
    await route(tab,'#/release/e/1.0.0');
    await check('$("hlRest").innerText.includes("1 of 1 published") && !document.querySelector("#content .unsupported") && !$("unsupported").querySelector(".cell") && !$("unsupported").open','unsupported disclosure');
    await check('!$("history-section").open && $("history-title").innerText.includes("(")','compact mobile history with a count');
    await click(tab,'#unsupported summary');
    await waitFor(tab,'$("unsupported").querySelectorAll(".cell.unsupported").length===39');
    await check('document.querySelector("#unsupported th").checkVisibility() && [...$("unsupported").querySelectorAll(".cell")].every(a=>a.ariaLabel.includes("Unsupported") && a.hash.startsWith("#/build/"))','mobile row labels');
    await route(tab,'#/repository/owner%2Fa');
    await evaluate(tab,'$("admit-tag").value="v6.2.1"; $("admit-tag").dispatchEvent(new Event("input"))');
    await route(tab,'#/repository/owner%2Fe');
    await reveal(tab,'.comparison .distribution');
    await check('!$("admit-tag").value && document.querySelector("#acts button").disabled && $("legend").offsetTop<$("content").offsetTop','repository-specific tag and legend');
    for (const width of [320,360,390,560,600,601,760,761,768,890,900,901,1024,1440]) {
        await resize(width);
        await check('Math.abs($("admit-tag").getBoundingClientRect().top-document.querySelector("#acts button").getBoundingClientRect().top)<20', 'tag and admission stay together at '+width);
        await check('document.documentElement.scrollWidth<=innerWidth && [...document.querySelectorAll(".matrix .cell")].every(e=>e.getBoundingClientRect().width>=(innerWidth<=900?44:18))','matrix sizes '+width);
    }
    await route(tab,'#/build/'+buildId+'/try/3');
    await check('$("hlRest").innerText.includes("Current build · Published") && $("content").innerText.includes("Historical try 3") && document.querySelector(".try-result .failed").innerText==="Failed" && !document.querySelector("#acts button")','selected failure separate from current success');
    await check('getComputedStyle(document.querySelector(".try-result .failed")).color==="rgb(93, 102, 112)"','historical failure uses neutral ink');
    await check(`(()=>{
        const attempt=pageHistory.attempts.get(selectedTry(pageHistory.builds.find(b=>b.id===${JSON.stringify(buildId)})).id);
        const seconds=[attempt.claimed_at-attempt.dispatched_at,attempt.completed_at-attempt.claimed_at];
        return JSON.stringify(seconds.filter(s=>s>0))===JSON.stringify([...document.querySelectorAll(".try-phase .phase i")].map(e=>Number(e.style.flexGrow))) &&
            document.querySelector(".try-phase").hidden===seconds.every(s=>s===0);
    })()`,"only positive recorded intervals have proportional width");
    await capture(tab,'historical-try');
    await resize(390);
    await check('document.querySelector(".try-tabs select") && [...$("crumb").querySelectorAll("a")].every(a=>a.offsetWidth && a.getBoundingClientRect().right<=innerWidth)','compact selection and parent navigation');
    await click(tab,'.try-result a');
    await waitFor(tab,'route.parts[4]==="5" && !loading');
    await check('document.querySelector(".try-result .built") && document.querySelector(".try-result").innerText.includes("Available now") && document.querySelector(".try-result").offsetTop<document.querySelector(".try-phase").offsetTop', 'execution, publication and current availability before timing');
    await click(tab,'.package-files button');
    await waitFor(tab,'$("dd").open && document.querySelector(".artifacts summary")');
    await click(tab,'.artifacts summary');
    await waitFor(tab,'document.querySelector(".artifacts tbody tr")?.checkVisibility()');
    await reveal(tab,'.frozen-inputs details');
    await check('$("dd").getBoundingClientRect().top<innerHeight && document.querySelector(".frozen-inputs a").hash.includes("/try/")','packages and frozen producer links');
    await resize(1440);
    await route(tab,'#/wave/'+waveId);
    const a=await evaluate(tab,'[...pageHistory.attempts.values()].find(a=>a.waves.includes(Number(route.parts[0])) && a.kind==="build" && a.claimed_at>a.dispatched_at && a.completed_at>a.claimed_at)');
    assert(a);
    const seek=async time=>evaluate(tab,'$("tl-time").value=localDate('+time+'); $("tl-time").dispatchEvent(new Event("change"))');
    for (const [at,state,elapsed] of [[a.dispatched_at+1,'Waiting for a GitHub runner',1],[a.claimed_at+2,'Building',2]]) {
        await seek(at);
        await checkRows(tab,state);
        await check(`Timeline.time()===${at} && $("hlRest").innerText.includes("Playback") && $("hlRest").innerText.includes("published") &&
            [...document.querySelectorAll(".lane")].some(row=>row.dataset.key==${a.id} && row.innerText.includes("${state}") && row.lastChild.innerText===duration(${elapsed}) && row.querySelector(".lb").hidden) &&
            [...document.querySelectorAll(".cell[data-attempt]")].every(c=>!c.dataset.attempt || pageHistory.attempts.get(+c.dataset.attempt).dispatched_at<=${at}) &&
            ![...document.querySelectorAll(".node.pub")].some(n=>pageHistory.attempts.get(+n.dataset.writer).dispatched_at>${at})`,'playback clock, elapsed, estimate and future nodes');
    }
    await check('$("timeline").getBoundingClientRect().top>=0 && $("timeline").getBoundingClientRect().top<innerHeight','visible playback controls after inspecting packages');
    await capture(tab,'playback');
    await seek(a.completed_at);
    await check(`![...document.querySelectorAll(".lane")].some(n=>n.dataset.key==${a.id})`,'runner removed at completion');
    const bounds=await evaluate(tab,`(()=>{
        const w=snapshot.waves[route.parts[0]];
        const phases=w.attempts.map(id=>pageHistory.attempts.get(id));
        return {start:w.at,end:w.last,phases:phases.map(a=>[a.id,a.dispatched_at,a.claimed_at,a.completed_at,a.outcome,a.kind]),
            retries:pageHistory.waves.filter(r=>w.attempts.includes(r.repeated_attempt_id)).map(r=>[r.id,r.at])};
    })()`);
    const minute=Math.ceil(bounds.start/60)*60;
    const instants=[...new Set([bounds.start,bounds.end,minute,minute+1,...bounds.phases.flatMap(([,d,c,e])=>[d-1,d,c-1,c,e-1,e])])].filter(t=>t>=bounds.start && t<=bounds.end).sort((a,b)=>a-b);
    for (const t of instants) {
        await seek(t);
        const facts=await evaluate(tab,`({
            time:Timeline.time(),playback:Timeline.playback(),summary:$("hlRest").textContent,
            jobs:[...document.querySelectorAll(".lane")].map(e=>[+e.dataset.key,e.innerText]),
            writers:[...document.querySelectorAll(".node.pub")].map(n=>[+n.dataset.writer,n.innerText]),
            retries:[...document.querySelectorAll(".node.retry a")].map(n=>n.hash)
        })`);
        assert(facts.playback,'recorded end stays in playback');
        if (facts.playback) {
            assert.equal(facts.time,t);
            assert(await evaluate(tab,`$("tl-time").valueAsNumber===Date.parse(localDate(${t})+"Z")`),'exact local time control at '+t);
        }
        assert.equal(facts.summary.includes("Settled"),t===bounds.end);
        for (const [id,start,claim,end,outcome,kind] of bounds.phases) {
            const job=facts.jobs.find(([key])=>key===id);
            assert.equal(!!job,start<=t && t<end,'slot membership '+id+' at '+t);
            if (job) { assert(job[1].includes(claim==null || t<claim ? "Waiting for a GitHub runner" : kind==="build" ? "Building" : "Publishing")); }
            if (kind==="publish") {
                const node=facts.writers.find(([key])=>key===id);
                assert.equal(!!node,start<=t,'publication visibility '+id+' at '+t);
                if (node) { assert.equal(node[1].includes('Published'),end<=t && outcome==='published'); }
            }
        }
        for (const [id,at] of bounds.retries) { assert.equal(facts.retries.includes('#/wave/'+id),!facts.playback || at<=t); }
    }
    assert(bounds.retries.length && bounds.phases.some(([,start,claim,end,,kind])=>kind==='publish' && start<claim && claim<end));
    await check('$("clock").textContent.includes("Wave end") && Timeline.time()===snapshot.waves[route.parts[0]].last && !document.querySelector(".node.retry")','recorded end excludes later retries');
    await click(tab,'#fwd');
    await check('!Timeline.playback() && document.querySelector(".node.retry") && $("clock").textContent.includes("Wave end") && Timeline.time()>snapshot.waves[route.parts[0]].last', 'settled lifetime and present have different clocks');
    report.boundaries={instants:instants.length,minuteAndNextSecond:instants.includes(minute) && instants.includes(minute+1),tries:bounds.phases.length,retries:bounds.retries.length};
    assert(report.boundaries.minuteAndNextSecond);
    await route(tab,'#/publication/'+publicationId);
    await check('!$("history-section").open',"publication history starts closed");
    await click(tab,'#history-title');
    await click(tab,'#history summary');
    await waitFor(tab,'$("history").querySelector("tbody tr")?.checkVisibility()');
    await check('$("content-title").innerText==="Planned builds" && $("content").innerText.toLowerCase().includes("planned") && $("hlRest").innerText.includes("Current publication")','publication plan separate from availability');
    await check(`(()=>{
        const rows=[...$("history").querySelectorAll("tbody tr")];
        const times=rows.map(r=>r.lastChild.querySelector("[title]").title);
        return rows[1].innerText.includes("Restore") && rows[2].innerText.includes("Publication") &&
            times.every((t,i)=>t && (!i||t<=times[i-1])) && !$("history").innerText.includes("Open to view");
    })()`,'publication and restore interleaving');
    const available=await evaluate(tab,'$("hlRest").querySelector("a").hash');
    await route(tab,available);
    await reveal(tab,'.operation details');
    await check('$("hlRest").innerText.includes("Currently available") && $("content-title").textContent==="Publication results" && $("content").querySelector(".published") && !$("content").innerText.toLowerCase().includes("planned")','successfully served contents of the restored publication');
    await check('$("content").querySelector(".operation h3").textContent.includes("Current feed") && $("hlRest").textContent.includes("restored by wave")', 'operation and restored whole feed have different scope');
    await capture(tab,'current-publication');
    await route(tab,'#/publication/'+publicationId);
    await click(tab,'#restore summary');
    await check('$("restore").open && $("restore-point").querySelector("option:disabled") && !document.querySelector("#restore-actions button").disabled',"rotating point excluded and restore form available");
    await evaluate(tab,'$("restore-point").focus()');
    for (const type of ['keyDown','keyUp']) { await command('Input.dispatchKeyEvent',{type,key:'ArrowDown',windowsVirtualKeyCode:40},tab.sid); }
    await check('$("restore-point").selectedIndex===1 && !$("restore-point").selectedOptions[0].disabled','choose a previous retained point');
    await check('$("restore-point").selectedOptions[0].text.includes("output")','dated restore point scope');
    await click(tab,'#restore-actions button');
    await check('$("confirm").open && $("scope").innerText.includes($("restore-point").selectedOptions[0].text) && $("scope").innerText.includes("all consumers")','informed confirmation');
    await capture(tab,'restore-confirmation',true);
    await click(tab,'#confirm button[value="cancel"]');
    assert(![...tab.requests.values()].some(r=>r.url.endsWith('/api/restore')));
    await intercept('restore');
    const confirmed=await evaluate(tab,'rowStore.tables.rollback_points.get(+$("restore-point").value).name');
    await click(tab,'#restore-actions button');
    await evaluate(tab,'$("restore-point").selectedIndex=0; render()');
    await check('$("confirm").open && !$("scope").innerText.includes($("restore-point").selectedOptions[0].text) && $("scope").innerText.includes("paused")','live re-render must keep the original confirmed scope');
    await click(tab,'#confirm button[value="restore"]');
    await intercepted();
    assert.equal(tab.submitted,confirmed,'confirmed point replaced while dialog was open');
    await command('Fetch.fulfillRequest',{requestId:tab.paused,responseCode:409,body:Buffer.from(JSON.stringify({message:'rotation in progress'})).toString('base64')},tab.sid);
    await command('Fetch.disable',{},tab.sid);
    await waitFor(tab,'$("toast").innerText.includes("rotation in progress")');
    await check('$("toast").getBoundingClientRect().bottom<=innerHeight && $("toast").getBoundingClientRect().top>=0','restore rejection in viewport');
    await click(tab,'#toast button');
    await intercept('restore');
    await click(tab,'#restore-actions button');
    await click(tab,'#confirm button[value="restore"]');
    await intercepted();
    await command('Fetch.failRequest',{requestId:tab.paused,errorReason:'ConnectionClosed'},tab.sid);
    await command('Fetch.disable',{},tab.sid);
    await waitFor(tab,'$("toast").innerText.includes("Outcome unknown")');
    await capture(tab,'restore-unknown',true);
    await click(tab,'#toast button');
    const guide=await openGuide(tab,"publication");
    await click(guide,"#g-publication [data-to=g-availability]");
    const reader='[window===top,$("reading").ariaLabel,$("reading").scrollTop,document.activeElement.id]';
    const place=await evaluate(guide,reader);
    await command('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0},tab.sid);
    await evaluate(tab,'window.dispatchEvent(new PageTransitionEvent("pageshow",{persisted:true}))');
    await waitFor(tab,'document.querySelector(".live.stale") && $("connection").innerText.includes("Stale")');
    const frozen=await evaluate(tab,'currentTime()');
    await delay(1100);
    assert.equal(await evaluate(tab,'currentTime()'),frozen);
    await check('document.querySelector("#restore-actions button").disabled && !$("connection").textContent.startsWith("Live")','offline actions disabled');
    await capture(tab,'connection-lost',true);
    await command('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:0,uploadThroughput:0},tab.sid);
    await evaluate(tab,'window.dispatchEvent(new PageTransitionEvent("pageshow",{persisted:true}))');
    await waitFor(tab,'$("connection").innerText==="Live" && !document.querySelector(".live.stale")');
    assert.deepEqual(await evaluate(guide,reader),place);
    await closeGuide(guide);
    report.operatorChecks=['restore confirmed target across re-render and unknown outcome','wave dispatch, claim, execution, writer completion, settlement and retry boundaries','attention and two blocked consequences','independent pause and active waves','supported denominators and zero supported','action accepted once during double click','acknowledgement retained failure','tag isolation','matrix and parent touch navigation','try outcome, color, frozen links and package focus','runner wait, claim, execution, completion and hidden future nodes','failure and acknowledgement excluded from earlier playback','plan, restored feed and interleaved restores','confirmation, cancellation and simulated 409','offline freeze and stream recovery'];
}
// The reviewed schema-25 dump has four waves. Check the exact handoffs and current classifications.
async function retainedChecks(tab) {
    tab.width=768;
    await command('Emulation.setDeviceMetricsOverride',{width:768,height:840,deviceScaleFactor:1,mobile:false},tab.sid);
    const check=async expression=>assert(await evaluate(tab,expression),expression+"\n"+await evaluate(tab,'document.querySelector("main").innerText.slice(0,720)'));
    await route(tab,'#/');
    await check('$("kpi").innerText.match(/Failed\\s*78/) && $("kpi").innerText.match(/Blocked\\s*1/) && $("hlRest").innerText.includes("79 superseded · including 49 acknowledged") && $("hlRest").innerText.includes("No intervention needed") && $("attention").hidden');
    await check('[...document.querySelectorAll(".repository-summary")].every(row=>row.querySelector(".size").textContent.startsWith("v"))');
    await reveal(tab,'.repository');
    await check('!$("hl").matches(".act") && !document.querySelector(".pipeline :is(.failed,.blocked,.acknowledged)") && [...document.querySelectorAll(".repository-summary .pipeline .superseded")].reduce((n,s)=>n+Number(s.style.flexGrow),0)===79');
    await check(`[...document.querySelectorAll(".repository-summary")].every((row,index)=>{
        const builds=pageHistory.builds.filter(b=>b.repo===pageHistory.repositories[index].name);
        const n=builds.filter(b=>b.stage!=="unsupported").length;
        const published=builds.filter(b=>b.stage==="published").length;
        const bar=row.querySelector(".pipeline");
        return row.innerText.includes(published+"/"+n) && !row.querySelector(".act:not(:empty)") &&
            [...bar.children].reduce((count,seg)=>count+Number(seg.style.flexGrow),0)===n &&
            Number(bar.querySelector(".published").style.flexGrow)===published;
    })`);
    await check('[...document.querySelectorAll(".repository-summary")].some(row=>row.innerText.includes("superseded") && row.innerText.includes("blocked"))');
    await route(tab,'#/repository/SNodeC%2FAISuite');
    await reveal(tab,'.comparison .distribution');
    await check('$("hlRest").innerText.includes("superseded") && $("attention").hidden && $("hl").matches(".ok") && document.querySelectorAll(".matrix .superseded").length===3 && document.querySelectorAll(\'.matrix .superseded[aria-label*="acknowledged"]\').length===2');
    await route(tab,'#/release/aisuite/1.1.0');
    await check('!document.querySelector("#content .cell.blocked") && $("content").innerText.includes("superseded")');
    await click(tab,'#content details[data-key=Debian] summary');
    await waitFor(tab,'document.querySelector("#content .cell.blocked")?.checkVisibility()');
    await check('document.querySelector("#content .blocked").ariaLabel.includes("Blocked") && $("content").innerText.includes("Superseded by aisuite/2.0.0/debian-sid-riscv64")');
    await checkRows(tab,"blocked release");
    await check('document.querySelector(".replaced a").checkVisibility() && document.querySelector(".replaced a").getBoundingClientRect().right<=innerWidth');
    await capture(tab,'blocked-replacement',true);
    await route(tab,'#/build/aisuite/1.0.0/debian-sid-amd64');
    await check('$("content").innerText.includes("Acknowledged") && $("hlRest").innerText.includes("Failed") && $("acts").innerText.includes("Retry") && !$("acts").innerText.includes("Acknowledge")');
    await check(`document.querySelector('.try-result a[href^="#/build/aisuite/2.0.0/debian-sid-amd64"]')!==null`);
    await check('$("content").innerText.includes("Acknowledged · date and operator not recorded before 2.1.0")');
    await capture(tab,'acknowledged-replacement',true);
    await route(tab,'#/wave/1');
    await check('$("hlRest").innerText.includes("Settled · final target states") && $("hlRest").innerText.includes("170 of 173 published") && $("hlRest").innerText.includes("3 failed tries")');
    await reveal(tab,'.cause-tree details');
    await check('[...document.querySelectorAll(".cell.failed")].every(c=>c.innerText==="×" && getComputedStyle(c).backgroundColor==="rgb(93, 102, 112)" && c.matches(".past,.superseded"))');
    await check('document.querySelectorAll(".cell.failed.past").length===2 && document.querySelectorAll(".cell.failed.superseded").length===2');
    await evaluate(tab,'document.querySelector(".cell.failed.past").scrollIntoView({block:"center"})');
    await capture(tab,"past-failures",true);
    report.retained.failedCells=await evaluate(tab,'[...document.querySelectorAll(".cause-tree .cell.failed")].map(c=>+c.dataset.attempt)');
    assert.equal(report.retained.failedCells.filter(id=>id===1783).length,2,"both references to the shared failed try");
    await check('[...new Set([...document.querySelectorAll(".cause-tree .cell.failed")].map(c=>+c.dataset.attempt))].sort().join(",")==="1755,1783,1817" && !document.querySelector("#lanes .lane")');
    const handoff=`({
        playback:Timeline.playback(),instant:Timeline.time(),links:[...$("hlRest").querySelectorAll('a')].filter(a=>a.innerText.includes("Retry wave")).map(a=>a.hash).sort(),
        counts:Object.fromEntries([...$("kpi").children].map(n=>[n.dataset.measure,+n.lastChild.innerText]))
    })`;
    const steps=[];
    await click(tab,".cause-tree>li>details>summary");
    await check('![...document.querySelectorAll(".cause-tree ul .node,.cause-tree .cell")].some(n=>n.checkVisibility())');
    await click(tab,".cause-tree>li>details>summary");
    await waitFor(tab,'document.querySelector(".cause-tree>li>details .cell")?.checkVisibility()');
    for (const [control,t,n] of [["back",1797003558,2],["back",1797003556,1],["back",null,0],["fwd",1797003556,1],["fwd",1797003558,2]]) {
        await click(tab,"#"+control);
        const point=await evaluate(tab,handoff);
        await check('document.querySelector(".cause-tree>li>details").open && document.querySelector(".cause-tree .published.cell").checkVisibility()');
        await checkRows(tab,"recorded transition");
        await check('!document.querySelector(".cells .superseded") && !$("hlRest").textContent.includes("superseded")');
        assert(point.playback && (t ? point.instant===t : point.instant<1797003556),JSON.stringify(point));
        assert.deepEqual(point.links,["#/wave/3","#/wave/4"].slice(0,n));
        assert.equal(point.counts["Queued for retry"] || 0,n);
        assert.equal(point.counts.Failed,3-n);
        assert.equal(point.counts.Published,170);
        steps.push(point);
        if (control==="back" && n===1) {
            await evaluate(tab,'window.scrollTo(0,0)');
            await capture(tab,"first-handoff",true);
        }
    }
    await click(tab,'#fwd');
    await check('!Timeline.playback() && $("hlRest").innerText.includes("Now · 1 superseded")');
    for (const id of [3,4]) {
        await route(tab,"#/wave/"+id);
        await check('$("hlRest").innerText.includes("1 of 1 published") && $("hlRest").innerText.includes("Settled")');
    }
    report.retained.handoffs=steps;
}
const [pkg,version,target]=buildId.split("/");
let repository;
let routes;
const makeRoutes=()=>[['overview','#/'],['repository','#/repository/'+encodeURIComponent(repository)],['release','#/release/'+pkg+'/'+version],['build','#/build/'+buildId],['wave','#/wave/'+waveId],['publication','#/publication/'+publicationId]];
try {
    await mkdir(screenshots,{recursive:true});
    if (benchmark) {
        const tab=await open("#/",390,true);
        repository=await evaluate(tab,'pageHistory.builds.find(b=>b.package==="core-ci").repo');
        const {compare}=await import("./compare.mjs");
        await compare({tab,openGuide,closeGuide,command,evaluate,route,capture,click,checkRows,routes:makeRoutes(),screenshots,benchmark});
        if (report.rowMeasurements) { await writeFile(join(screenshots,"geometry.json"),JSON.stringify(report.rowMeasurements,null,2)+"\n"); }
        assert.deepEqual(report.errors,[]);
    } else if (mode==="commands") {
        const tab=await open("#/",1024);
        const matrix=JSON.parse(await readFile(liveWaveId,"utf8"));
        const {verify}=await import("./commands.mjs");
        await verify(tab,matrix,{command,evaluate,waitFor});
        assert.deepEqual(report.errors,[]);
    } else if (mode==="lost-ack") {
        const tab=await open("#/",1024);
        const selector='#attRows [data-key="acknowledge"] button';
        await waitFor(tab,'document.querySelector('+JSON.stringify(selector)+')?.disabled===false');
        await command("Fetch.enable",{patterns:[{urlPattern:"*/api/acknowledge",requestStage:"Response"}]},tab.sid);
        await click(tab,selector);
        const limit=Date.now()+10000;
        while (!tab.paused && Date.now()<limit) { await delay(20); }
        assert.equal(tab.interceptedStatus,200);
        await command("Fetch.failRequest",{requestId:tab.paused,errorReason:"ConnectionClosed"},tab.sid);
        await command("Fetch.disable",{},tab.sid);
        await waitFor(tab,'$("toast").innerText.includes("Outcome unknown") && pageHistory.builds[0].acknowledged');
        await evaluate(tab,'connect(snapshot.run+":"+snapshot.version)');
        await waitFor(tab,'events.readyState===1 && pageHistory.builds[0].acknowledged');
        await command("Page.reload",{},tab.sid);
        await waitFor(tab,'typeof pageHistory!=="undefined" && pageHistory?.builds[0]?.acknowledged');
        assert.equal(tab.posts.filter(p=>p==="/api/acknowledge").length,1);
        assert.deepEqual(report.errors,[]);
        console.log("One user action, one outgoing acknowledgment POST, response discarded after 200, committed state recovered");
    } else if (mode==='wave-controls') {
        const first=await open('#/wave/'+waveId,1440), second=await open('#/wave/'+waveId,768);
        const button=state=>'#acts [data-key="'+state+'"] button';
        for (const [tab,state,next] of [[first,"paused","active"],[second,"active","paused"],[first,"canceled",null]]) {
            await waitFor(tab,'document.querySelector('+JSON.stringify(button(state))+')?.disabled===false');
            await click(tab,button(state));
            for (const page of [first,second]) {
                await waitFor(page,'snapshot.waves['+waveId+'].dispatch==='+JSON.stringify(state));
                if (next) { await waitFor(page,'document.querySelector('+JSON.stringify(button(next))+')?.disabled===false'); }
                else { await waitFor(page,'!document.querySelector("#acts button") && $("hlRest").textContent.includes("Canceled")'); }
            }
        }
        await command("Page.reload",{},second.sid);
        await waitFor(second,'document.querySelector("#hlRest")?.textContent.includes("Canceled") && !document.querySelector("#acts button")');
        assert.equal(report.errors.length,0,JSON.stringify(report.errors));
        console.log("Two live Wave pages reflected Pause, Continue, terminal Cancel and reload");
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
            await command('Fetch.enable',{patterns:[{urlPattern:'*/api/waves/'+waveId+'?representation=2',requestStage:'Request'}]},controller.sid);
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
        const order=['head','kpi','attention','activity',...(page==='wave' ? ['content-section','lanes-section'] : ['lanes-section','content-section']),
            'restore',...(page==='wave' ? ['history-section','relations'] : ['relations','history-section']),'unsupported','dd'];
        assert.deepEqual(await evaluate(controller,'[...document.querySelector("main").children].map(n=>n.id || n.className)'),order);
        assert(await evaluate(controller,'$("content-section").contains($("timeline")) && !$("dd").open'),'playback outside content or Details expanded on navigation');
        if (page==='wave' && mode!=="measure") {
            await reveal(controller,".cause-tree details");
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
        await reveal(controller,'.frozen-inputs details');
        assert.equal(await evaluate(controller,'document.querySelectorAll(".frozen-inputs a").length'),4,'historical retry lost frozen inputs from its originating piece');
        report.historicalRetry={try:4,frozenInputs:4};
        const tryGuide=await openGuide(controller,"build");
        assert(await evaluate(tryGuide,'window===top && $("g-build").checkVisibility()'));
        await evaluate(controller,'document.querySelector(".try-tabs select").focus()');
        for (const type of ["keyDown","keyUp"]) { await command("Input.dispatchKeyEvent",{type,key:"Home",windowsVirtualKeyCode:36},controller.sid); }
        await waitFor(controller,'route.parts[4]==="1" && !loading');
        assert(await evaluate(tryGuide,'window===top && $("g-build").checkVisibility()'),"changing only the Try must leave the reader alone");
        await command('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',windowsVirtualKeyCode:39},controller.sid);
        await command('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',windowsVirtualKeyCode:39},controller.sid);
        await waitFor(controller,'route.parts[4]==="2" && !loading');
        assert(await evaluate(controller,`document.querySelector('.try-tabs select').selectedOptions[0].textContent.startsWith("Try 2")`));
        assert(await evaluate(tryGuide,'window===top && $("g-build").checkVisibility()'));
        await closeGuide(tryGuide);
        report.tryTabs='Native Home and ArrowRight name and select the corresponding try';
    }
    if (mode!=="measure") { await trackCheck(controller); await eventNavigation(); await operatorChecks(controller); await touchChecks(); await scaleChecks(); }
    const cached=await open('#/wave/'+waveId,1440);
    await delay(100);
    const waveRequests=[...cached.requests.values()].filter(r=>r.url.endsWith('/api/waves/'+waveId+'?representation=2'));
    assert(waveRequests.length && waveRequests.every(r=>r.cached && r.bytes===0),JSON.stringify(waveRequests));
    report.cache=waveRequests;
    const view='[location.href,Timeline.time(),Timeline.playback(),$("hlRest").textContent,$("kpi").textContent,$("content").innerText,$("lanes").innerText]';
    await click(cached,'#first');
    const beforeInspection=await evaluate(cached,view), versionAtStart=await evaluate(cached,'snapshot.version');
    assert(beforeInspection[2]);
    if (mode==="measure") {
        const {guideChecks}=await import("./guide.mjs");
        const {collections}=await import("./collections.mjs");
        const close=async tab=>{
            await command("Target.closeTarget",{targetId:tab.targetId}); tabs.delete(tab.sid);
        };
        await reveal(controller,'#history details');
        assert(await evaluate(controller,'snapshot.publication_ids.length>200 && $("history").querySelectorAll("tr").length>=snapshot.publication_ids.length && !$("history").textContent.includes("Open to view")'));
        report.retained=await evaluate(controller,'({repositories:pageHistory.repositories.length,versions:pageHistory.releases.length,targets:pageHistory.targets.length,items:pageHistory.items.size,attempts:snapshot.tries.length,waves:pageHistory.waves.length,publications:snapshot.publication_ids.length})');
        // Read live classifications before the deliberately held registry request expires.
        await retainedChecks(controller);
        [report.guide]=await Promise.all([
            guideChecks({open,openGuide,closeGuide,command,click,evaluate,route,waitFor,capture,routes,close}),
            collections({open,route,evaluate,command,capture,screenshots,routes,close})
        ]);
        for (const width of [390,768,1440]) {
            controller.width=width;
            await command('Emulation.setDeviceMetricsOverride',{width,height:840,deviceScaleFactor:1,mobile:false},controller.sid);
            for (const [page,hash] of routes) {
                await route(controller,hash);
                await waitFor(controller,'!loading && !loadError');
                await checkRows(controller,page);
                assert(await evaluate(controller,'document.documentElement.scrollWidth<=innerWidth'),page+' overflows retained data at '+width);
                await capture(controller,'retained-'+page+'-'+width,true);
                if (page==="overview") {
                    const boxes='[...document.querySelectorAll(".repository-summary")].map(r=>[r.offsetHeight,...[...r.children].map(c=>c.offsetLeft)])';
                    const before=await evaluate(controller,boxes);
                    await click(controller,'.repository-summary');
                    await checkRows(controller,"expanded");
                    assert.deepEqual(await evaluate(controller,boxes),before);
                    await capture(controller,"expanded-"+width,true);
                    await click(controller,'.repository-summary');
                    assert.deepEqual(await evaluate(controller,boxes),before);
                    if (width===1440) {
                        await evaluate(controller,'document.querySelectorAll(".repository-summary").forEach(b=>b.click())');
                        for (const w of [320,375,600,601,760,761,768,900,901,1100,1440]) {
                            await command('Emulation.setDeviceMetricsOverride',{width:w,height:840,deviceScaleFactor:1,mobile:false},controller.sid);
                            await delay(80);
                            await checkRows(controller,"all versions");
                        }
                        await evaluate(controller,'document.querySelectorAll(".repository-summary").forEach(b=>b.click())');
                    }
                }
            }
        }
        const retirement=await evaluate(controller,'pageHistory.publications.find(p=>p.status==="active" && !p.plan.length)?.id');
        if (retirement) {
            await route(controller,'#/publication/'+retirement);
            assert(await evaluate(controller,'document.querySelector("#content .retired summary").innerText.includes("planned retirement")'));
            report.localRetirementPlan=retirement;
        }
        report.matrixClicks=[];
        for (const width of [390,768,1440]) {
            await command('Emulation.setDeviceMetricsOverride',{width,height:700,deviceScaleFactor:1,mobile:false},controller.sid);
            await route(controller,'#/repository/'+encodeURIComponent(repository));
            assert(await evaluate(controller,'document.documentElement.scrollWidth<=document.documentElement.clientWidth'),'production repository matrix overflows '+width);
            await matrixClick(controller);
            await route(controller,'#/');
            if (await evaluate(controller,'document.querySelector(".repository").open')) { await click(controller,'.repository-summary'); }
            await click(controller,'.repository-summary');
            await waitFor(controller,'document.querySelector(".version-summary")');
            assert(await evaluate(controller,'document.querySelectorAll(".version-summary").length>0 && !document.querySelector("#content .cell")'));
            await click(controller,'.repository-summary a'); await waitFor(controller,'route.page==="repository" && !loading');
            assert(await evaluate(controller,'document.documentElement.scrollWidth<=document.documentElement.clientWidth'),'expanded production repository matrix overflows '+width);
            await matrixClick(controller);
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
        assert.deepEqual(report.errors,[]);
        await writeFile(join(screenshots,'browser-measurements.json'),JSON.stringify(report,null,2)+'\n');
    } else {
    routes=makeRoutes().map(([page,hash])=>[page,page==='wave' ? '#/wave/'+(liveWaveId || waveId) : hash]);
    await route(controller,'#/repository/owner%2Fd');
    const dependencyTab=await open('#/repository/owner%2Fd',390,true);
    const toggles='#relRows .dependencies input[type=checkbox]';
    const dependencies=`[...document.querySelectorAll("${toggles}")]`;
    for (const tab of [controller,dependencyTab]) {
        assert.deepEqual(await evaluate(tab,`${dependencies}.map(e=>[e.ariaLabel,e.checked,e.disabled])`),[
            ['Automatic rebuild on changes to owner/b',true,false],['Automatic rebuild on changes to owner/c',true,false]]);
        assert(await evaluate(tab,`${dependencies}.every(e=>e.parentNode.textContent.trim()==="Automatic rebuild" && e.parentNode.title.includes("every required dependency"))`));
        assert(await evaluate(tab,'!document.querySelector("#relRows .dependents input") && document.documentElement.scrollWidth<=innerWidth'));
    }
    const provider=await open("#/repository/owner%2Fb",390,true);
    await waitFor(provider,'$("downstream").checked && !$("downstream").disabled && $("downstream").checkVisibility()');
    await click(provider,"#downstream");
    const paused='document.querySelector("#relRows .dependencies label small").textContent==="Paused by provider"';
    for (const tab of [controller,dependencyTab]) {
        await waitFor(tab,paused);
        assert(await evaluate(tab,`${dependencies}.every(e=>e.checked && !e.disabled) && document.documentElement.scrollWidth<=innerWidth`));
        assert(await evaluate(tab,'document.querySelector("#relRows .dependencies .results").clientWidth>80'));
    }
    await capture(dependencyTab,"provider-paused-390");
    await command("Page.reload",{},provider.sid);
    await waitFor(provider,'document.getElementById("connection")?.innerText==="Live" && $("downstream").checkVisibility() && !$("downstream").checked');
    assert(await evaluate(provider,'document.documentElement.scrollWidth<=innerWidth'));
    const fold=async (tab,selector,closed="v2.0.0 1/1",expanded="2 versions 2/2")=>{
        const stats=`[...document.querySelector("${selector}").querySelectorAll(".size,.cnt")].slice(0,2).map(e=>e.innerText).join(" ")`;
        await waitFor(tab,stats+"==="+JSON.stringify(closed));
        await click(tab,selector);
        await waitFor(tab,stats+"==="+JSON.stringify(expanded));
        await click(tab,selector);
        await waitFor(tab,stats+"==="+JSON.stringify(closed));
    };
    await fold(provider,"#relRows .dependencies .distribution-summary");
    await fold(provider,"#relRows .dependents .distribution-summary","v1.0.0 1/1","1 version 1/1");
    await click(controller,toggles);
    for (const tab of [controller,dependencyTab]) {
        await waitFor(tab,`${dependencies}.every((e,i)=>e.checked===Boolean(i) && !e.disabled)`);
        assert(await evaluate(tab,'!document.querySelector("#relRows .dependencies details[open]")'));
    }
    await command('Page.reload',{},dependencyTab.sid);
    await delay(120);
    await waitFor(dependencyTab,`${dependencies}.length===2 && !${dependencies}[0].checked`);
    await click(provider,"#downstream");
    await waitFor(controller,"!("+paused+")");
    assert(await evaluate(controller,`!${dependencies}[0].checked && ${dependencies}[1].checked`));
    await command("Target.closeTarget",{targetId:provider.targetId});
    tabs.delete(provider.sid);
    await click(dependencyTab,toggles);
    await waitFor(controller,`${dependencies}.every(e=>e.checked && !e.disabled)`);
    await command("Target.closeTarget",{targetId:dependencyTab.targetId});
    tabs.delete(dependencyTab.sid);
    await route(controller,'#/release/d/1.0.0');
    assert(await evaluate(controller,'!document.querySelector("#relRows input")'));
    await route(controller,'#/repository/owner%2Fa');
    await fold(controller,".comparison .distribution-summary");
    await matrixClick(controller);
    await route(controller,'#/');
    await fold(controller,".repository-summary");
    await click(controller,'.repository-summary');
    await waitFor(controller,'document.querySelector(".version-summary")');
    assert(await evaluate(controller,'document.querySelectorAll(".version-summary").length>=2'));
    assert.equal(await evaluate(controller,'document.querySelectorAll("#content .cell").length'),0);
    assert((await evaluate(controller,'document.querySelector(".version-summary .pipeline").title')).includes('39 unsupported'));
    await click(controller,'.repository-summary a'); await waitFor(controller,'route.page==="repository" && !loading');
    await matrixClick(controller);
    for (const width of [390,768,1440]) {
        for (const [page,hash] of routes) {
            const tab=await open(hash,width,true); tab.page=page;
            if (page==='overview') { await click(tab,'.repository-summary'); }
            if (page==='wave') { await route(tab,'#/wave/'+waveId); }
            assert(await evaluate(tab,'[...document.querySelectorAll(".lane")].every(row=>[row.children[1],row.lastChild].every(e=>e.getBoundingClientRect().height<=parseFloat(getComputedStyle(e).lineHeight)))'),'runner lane identity or duration wraps at '+width);
            report.appearance.push({page,width,values:await appearance(tab)});
            const {cssContentSize:{height}}=await command('Page.getLayoutMetrics',{},tab.sid);
            const {data}=await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height,scale:1}},tab.sid);
            await writeFile(join(screenshots,`${page}-${width}.png`),Buffer.from(data,'base64'));
            if (page==='wave') { await route(tab,hash); }
            if (await evaluate(tab,'!$("history-section").hidden')) {
                assert(await evaluate(tab,'!$("history-section").open'));
                await click(tab,'#history-title');
                assert(await evaluate(tab,'$("history-section").open && !$("history").querySelector("tbody tr")'));
                await click(tab,'#history summary');
                await waitFor(tab,'$("history").querySelector("tbody tr")?.checkVisibility()');
            }
            if (page==="build") {
                await click(tab,'.frozen-inputs summary');
                await waitFor(tab,'document.querySelector(".frozen-inputs a")?.checkVisibility()');
            }
            await evaluate(tab,'$("dd").open=true');
            if (page==='overview') { await waitFor(tab,'modeHistoryLoaded'); }
            await checkRows(tab,page);
            if (width>=768) {
                assert(await evaluate(tab,'[...document.querySelectorAll("#history .settled,#history .running,#history th")].filter(e=>e.getClientRects().length).every(e=>e.offsetHeight<2*parseFloat(getComputedStyle(e).lineHeight))'),"readable history headings and states at "+width);
            }
            const fits=await evaluate(tab,'document.documentElement.scrollWidth<=document.documentElement.clientWidth');
            assert(fits,page+' overflows '+width+(fits ? '' : JSON.stringify(await evaluate(tab,'[...document.querySelectorAll("body *")].filter(e=>e.getClientRects().length && e.getBoundingClientRect().right>document.documentElement.clientWidth).map(e=>({tag:e.tagName,id:e.id,cls:e.className,right:e.getBoundingClientRect().right,text:e.textContent.slice(0,100)})).slice(0,12)'))));
            assert(await evaluate(tab,'[...document.querySelectorAll(".box,#content,#attRows,#relRows,#history,#dbody,.versions,.cause-tree")].every(e=>getComputedStyle(e).maxHeight==="none" && !["auto","scroll"].includes(getComputedStyle(e).overflowY))'));
            assert(await evaluate(tab,'[...document.querySelectorAll("button:disabled,input:disabled")].every(e=>e.title.length>0)'));
            await command('Emulation.setDeviceMetricsOverride',{width,height:400,deviceScaleFactor:1,mobile:false},tab.sid);
            await evaluate(tab,'window.__anchor=[...document.querySelectorAll("#history a,.frozen-inputs a,#dd summary")].find(a=>a.getClientRects().length); __anchor.scrollIntoView({block:"center"}); __anchor.focus();');
            const point=await evaluate(tab,'(()=>{const r=__anchor.getClientRects()[0]; window.__pointerRow=__anchor.closest("[data-key]") || __anchor; return {x:r.x+r.width/2,y:r.y+r.height/2,top:__anchor.getBoundingClientRect().top,rowTop:__pointerRow.getBoundingClientRect().top};})()');
            await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y},tab.sid);
            assert(await evaluate(tab,`__pointerRow.contains(document.elementFromPoint(${point.x},${point.y}))`),page+" "+width+" initial pointer "+JSON.stringify(point)+" "+await evaluate(tab,'__anchor.outerHTML.slice(0,200)'));
            tab.anchor=point; tab.maxShift=0; tab.samples=0; tab.focusKept=true; tab.pointerKept=true; tab.grew=0; tab.shrank=0;
            tab.flow=await evaluate(tab,'__anchor.getBoundingClientRect().top+scrollY-(parseFloat(document.body.style.translate.split(" ")[1]) || 0)');
        }
    }
    const liveGuide=await openGuide(cached,"wave");
    await click(liveGuide,"#g-wave [data-to=g-causes]");
    const readerState='[window===top,$("g-causes").checkVisibility(),$("reading").scrollTop,document.activeElement.id,scrollY]';
    const atStart=await evaluate(liveGuide,readerState);
    assert(atStart[0] && atStart[1] && atStart[3]==="reading");
    // Real GitHubSim reports and authenticated owner actions make the sections grow and shrink.
    const end=Date.now()+60000;
    let cycle=0, writerRetries=0;
    report.liveNetworkFailures=[];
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
            writerRetries++;
            if (!report.failedWriter) {
                const failed=subscribers.find(t=>t.page==="publication" && t.width===1440);
                assert(await evaluate(failed,'$("hlRest").textContent.includes("Failed") && !$("attention").hidden && $("attention").offsetTop<$("content-section").offsetTop && $("acts").innerText.includes("Retry publication")'));
                await route(controller,'#/publication/'+publicationId);
                await waitFor(controller,'$("connection").textContent==="Live" && document.querySelector("#acts .pri:not(:disabled)")');
                await capture(controller,'publication-failed');
                await click(controller,'#acts .pri');
                await waitFor(controller,'$("toast").innerText.includes("Retry publication") && $("toast").innerText.includes("Request accepted")');
                await click(controller,'#toast button');
                report.failedWriter=true;
                report.operatorChecks.push('live publication failure, native retry and acceptance');
            } else { await operate(controller,'retry',{publication:publication.a.request}); }
            await Promise.all(subscribers.map(t=>waitFor(t,`rowStore.tables.publications.get(${id})?.status!=="failed" && !renderFrame`)));
        }
        else if (publication.a?.run_id && !publication.a.outcome && ['dispatched','claimed'].includes(publication.a.run_state)) {
            console.log('SIM_RUN_STARTED '+publication.a.run_id);
            await callback(controller,publication.a,'claim');
            await callback(controller,publication.a,'report',{status:'finished',outcome:'failed',failure:'writer-failure',reason:('Signing failed for the live publication layout check.\n').repeat(1+cycle%5)});
            console.log('SIM_RUN_COMPLETED '+publication.a.run_id);
            // Advance once to this attempt's reconciliation deadline, after the report is observable.
            const id=publication.a.id;
            await Promise.all([...tabs.values()].filter(t=>t.anchor).map(t=>waitFor(t,`pageHistory.attempts.get(${id})?.outcome==="failed" && !renderFrame && !loading && !detailsLoading`)));
            console.log("SIM_ADVANCE "+Math.min(900,60*publication.a.number));
        }
        await delay(700);
        await sampleAnchors();
    }
    for (const tab of tabs.values()) {
        if (tab.anchor) {
            if (tab.page==='publication') { assert.equal(await evaluate(tab,`$("kpi").querySelector('[data-measure="Builds"] b').textContent`),'1'); }
            report.layout.push({page:tab.page,width:tab.width,maxShift:tab.maxShift,firstShift:tab.firstShift,samples:tab.samples,focusKept:tab.focusKept,pointerKept:tab.pointerKept,grew:tab.grew,shrank:tab.shrank,firstPointerMiss:tab.firstPointerMiss});

        }
    }
    assert(report.failedWriter,'failed publication not exercised');
    await route(controller,'#/build/'+buildId);
    assert(await evaluate(controller,'document.querySelector(".try-tabs select")?.options.length>6 && document.querySelector(".try-result").offsetTop<document.querySelector(".try-tabs").offsetTop'),"many tries must leave the result first");
    report.historyDuringLive={from:versionAtStart,to:await evaluate(cached,'snapshot.version')};
    assert(report.historyDuringLive.to>versionAtStart);
    assert.deepEqual(await evaluate(cached,view),beforeInspection);
    assert.deepEqual(await evaluate(liveGuide,readerState),atStart);
    await closeGuide(liveGuide);
    report.guideDuringLive={sameChapter:true,sameFocus:true,sameScroll:true};
    report.cycles=cycle;
    report.writerRetries=writerRetries;
    console.log("Accepted writer retries",writerRetries);
    assert(writerRetries>=2);
    report.liveStreams=[...tabs.values()].filter(t=>t.anchor).map(t=>[...t.requests.values()].filter(r=>r.url.includes("/events")).length);
    assert.deepEqual(report.liveStreams,Array(18).fill(1));
    await writeFile(join(screenshots,'browser-measurements.json'),JSON.stringify(report,null,2)+'\n');
    assert(cycle>=3,'live scenario did not exercise enough changes');
    assert(report.layout.every(r=>r.maxShift===0 && r.focusKept && r.pointerKept),JSON.stringify(report.layout));
    assert(report.layout.every(r=>r.grew>0 && r.shrank>0),'sections above each anchor must both grow and shrink: '+JSON.stringify(report.layout));
    assert.deepEqual(report.errors,[]);
    assert.deepEqual(report.liveNetworkFailures,[]);
    console.log("SIM_CHECK_TAG");
    await route(controller,'#/');
    const checkTag="check/v2.0.0 · Check №1", checkPath="#/release/a/check/v2.0.0/1";
    await waitFor(controller,'pageHistory.builds.filter(b=>b.package==="a" && b.version==="2.0.0" && b.check_number===1).length===40');
    await reveal(controller,'.repository');
    const checkLink='#content a[href="'+checkPath+'"]';
    await waitFor(controller,`document.querySelector('${checkLink}')?.textContent===${JSON.stringify(checkTag)}`);
    assert.equal(await evaluate(controller,`document.querySelector('${checkLink}').closest(".repository").querySelector("summary .size").textContent`),"2 versions");
    await click(controller,checkLink);
    await waitFor(controller,`route.page==="release" && !loading && $("hlText").textContent.includes(${JSON.stringify(checkTag)})`);
    assert.equal(await evaluate(controller,'location.hash'),checkPath);
    await route(controller,'#/repository/owner%2Fa');
    assert.deepEqual(await evaluate(controller,'[...document.querySelectorAll(".highest .version-summary .name a")].map(a=>a.textContent)'),["2.0.0",checkTag]);
    assert.equal(await evaluate(controller,'document.querySelector(".previous > summary").textContent'),"Previous versions (1)");
    await reveal(controller,'.previous');
    assert.deepEqual(await evaluate(controller,'[...document.querySelectorAll(".previous .version-summary .name a")].map(a=>a.textContent)'),["1.0.0"]);
    await route(controller,'#/build/a/check/v2.0.0/1/t1');
    await waitFor(controller,`route.page==="build" && !loading && $("hlText").textContent.includes(${JSON.stringify(checkTag)})`);
    assert.equal(await evaluate(controller,'$("crumb").querySelectorAll("a")[2].hash'),checkPath);
    await route(controller,'#/');
    await waitFor(controller,`pageHistory.waves.some(w=>waveLabel(w).includes(${JSON.stringify(checkTag)}))`);
    console.log(JSON.stringify({pages:6,widths:[390,768,1440],liveSeconds:60,cycles:cycle,maxShift:Math.max(...report.layout.map(r=>r.maxShift)),cacheBytes:report.cache.reduce((n,r)=>n+r.bytes,0)}));
    }
    }
} finally {
    await command('Browser.close').catch(()=>{});
    chrome.kill();
}
