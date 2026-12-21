import {spawn,execFileSync} from "node:child_process";
import {createServer} from "node:https";
import {readFileSync} from "node:fs";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const work=mkdtempSync(join(tmpdir(),"dispatch-"));
execFileSync("openssl",["req","-newkey","rsa:2048","-nodes","-x509","-days","1","-subj","/CN=localhost","-keyout",work+"/key","-out",work+"/cert"],{stdio:"ignore"});
const initial=JSON.parse(readFileSync(new URL("../../docs/dashboard-api/writer.json",import.meta.url))).after;
const headless=spawn(process.env.CHROME_BIN||"google-chrome",["--headless","--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1","--no-first-run",
    "--allow-insecure-localhost","--remote-debugging-pipe","--user-data-dir="+work+"/local-chrome","about:blank"],
    {stdio:["ignore","ignore","inherit","pipe","pipe"]});
let buffer="",serial=0,sid;
const jobs=new Map(),errors=[];
headless.stdio[4].setEncoding("utf8").on("data",chunk=>{
    const messages=(buffer+chunk).split("\0");
    buffer=messages.pop();
    for(const text of messages) {
        const reply=JSON.parse(text);
        if(reply.method==="Runtime.exceptionThrown") {
            errors.push(reply.params.exceptionDetails.text);
        }
        if(jobs.has(reply.id)) {
            jobs.get(reply.id)(reply.result);
            jobs.delete(reply.id);
        }
    }
});
function command(method,params={}) {
    const id=++serial;
    const task=new Promise(resolve=>jobs.set(id,resolve));
    headless.stdio[3].write(JSON.stringify({id,sessionId:sid,method,params})+"\0");

    return task;
}

async function evaluate(expression) {
    const reply=await command("Runtime.evaluate",{expression,returnByValue:true});
    assert(!reply.exceptionDetails,reply.exceptionDetails?.exception?.description);

    return reply.result.value;
}

async function until(condition) {
    let ok=false;
    for(let i=0;i<100&&!ok;i++) {
        await delay(40);
        ok=await evaluate(condition);
    }
    if(!ok){console.log(await evaluate("[document.hidden,location.href,document.body.innerText.slice(0,200),typeof M,transport,streamError]"));}
    assert(ok,condition);
}

const row=(id,paused)=>[[id],{paused,changed_by:"local",changed_at:initial.generated_at+id,restore_id:null}];
let run,version,reply,baseline,posts;
const feeds=new Set();
function push(type,values) {
    const message={...values,generated_at:initial.generated_at+version,version:++version};
    for(const feed of feeds){feed.write("event: "+type+"\nid: "+run+":"+version+"\ndata: "+JSON.stringify(message)+"\n\n");}
}

const server=createServer({key:readFileSync(work+"/key"),cert:readFileSync(work+"/cert")},async (req,res)=>{
    const file=req.url.startsWith("/?")?"index.html":req.url.slice(1);
    if(req.method==="POST") {
        assert.equal(file,"api/dispatch-paused");
        assert.equal(req.headers["x-coreci-dashboard"],"5");
        let body="";
        for await(const part of req) {
            body+=part;
        }
        posts.push(JSON.parse(body));
        reply=()=>{
            res.writeHead(200,{"Content-Type":"application/json"});
            res.end(JSON.stringify({message:"accepted",error:false}));
        };
    } else if(file==="events") {
        res.writeHead(200,{"Content-Type":"text/event-stream","X-CoreCI-Dashboard":"5"});
        feeds.add(res);
        res.on("close",()=>feeds.delete(res));
        res.write("event: snapshot\nid: "+run+":"+version+"\ndata: "+JSON.stringify({...baseline,version})+"\n\n");
    } else if(file==="api/dispatch-changes") {
        res.writeHead(200,{"Content-Type":"application/json"});
        res.end(JSON.stringify({keys:{dispatch_changes:["id"]},rows:{dispatch_changes:baseline.rows.dispatch_changes}}));
    } else if(["index.html","rows.js","timeline.js","app.js","style.css","geist-latin.woff2"].includes(file)) {
        res.setHeader("Content-Type",file.endsWith(".js")?"text/javascript":file.endsWith("css")?"text/css":file.endsWith("woff2")?"font/woff2":"text/html");
        res.end(readFileSync(new URL("../../app/dashboard/"+file,import.meta.url)));
    } else {
        res.writeHead(404);
        res.end();
    }
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
const selector="document.querySelector('button[data-act^=dispatch]')";
const state="({button:"+selector+".textContent.trim(),chip:document.querySelector('header .gate').textContent.trim(),committed:gate(D),held:pendingView})";
async function trial(paused,httpFirst,hold,compact) {
    reply=null;
    const before=await evaluate(state);
    assert.equal(before.committed,!paused);
    const count=posts.length;
    if(compact){
        await evaluate("$('.global summary').click()");
        await until("$('.global').open&&$('.inverse').offsetWidth>0&&document.documentElement.scrollWidth<=390");
    }
    const pt=await evaluate("(()=>{const box="+selector+".getBoundingClientRect();return {x:box.x+box.width/2,y:box.y+box.height/2}})()");
    for(const type of ["mouseMoved","mousePressed","mouseReleased"]) {
        await command("Input.dispatchMouseEvent",{type,...pt,button:"left",clickCount:1});
    }
    await until("dialog.open&&modal?.name==='dispatch-paused'");
    await evaluate("document.querySelector('dialog [data-act=confirm]').click()");
    for(let i=0;i<100&&!reply;i++) {
        await delay(20);
    }
    assert(reply);
    if(hold) {
        await evaluate("getSelection().selectAllChildren(document.querySelector('h1'))");
    }
    push("patch",{capacity:17});
    await until("client.m.version==="+version);
    const http=async()=>{
        reply();
        await until("!pendingCommand&&!dialog.open");
    };
    const stream=async()=>{
        const change=row(version+1,paused);
        baseline.rows.dispatch_changes.push(change);
        push("patch",{rows:{dispatch_changes:[change]}});
        await until("gate(D)==="+paused);
    };
    await (httpFirst?http:stream)();
    await delay(200);
    const middle=await evaluate(state);
    await (httpFirst?stream:http)();
    push("patch",{capacity:18});
    await until("M.version==="+version+"&&!requestedFrame");
    const after=await evaluate(state);
    assert.equal(after.button,paused?"Resume dispatch":"Pause dispatch");
    assert.equal(after.chip,paused?"Dispatch paused":"Dispatch open");
    assert.equal(after.committed,paused);
    assert.deepEqual(posts.slice(count),[{paused}]);
    assert.equal(middle.committed,httpFirst?!paused:paused);
    assert.equal(middle.chip,httpFirst?before.chip:after.chip);
    if(hold){
        assert(await evaluate("!!getSelection().toString()"));
        await evaluate("getSelection().removeAllRanges()");
    }
    console.log(JSON.stringify({httpFirst,paused,hold,compact,before,middle,after}));
}

try {
    const target=(await command("Target.getTargets")).targetInfos.find(t=>t.type==="page");
    sid=(await command("Target.attachToTarget",{targetId:target.targetId,flatten:true})).sessionId;
    await command("Runtime.enable");
    baseline=structuredClone(initial);
    version=1;
    run=baseline.run="dispatch";
    posts=[];
    baseline.rows.dispatch_changes=[row(1,false)];
    const url="https://127.0.0.1:"+server.address().port+"/?case=start#dispatch";
    const primary=sid;
    const peer=await command("Target.createTarget",{url:"about:blank",newWindow:true});
    const second=(await command("Target.attachToTarget",{targetId:peer.targetId,flatten:true})).sessionId;
    for(const tab of [second,primary]){
        sid=tab;
        await command("Page.bringToFront");
        await command("Page.navigate",{url});
        await until("typeof M!=='undefined'&&M?.run==='dispatch'&&page==='dispatch'&&!requestedFrame&&"+selector+"&&document.querySelector('main').ariaBusy==='false'");
    }
    for(const first of [true,false]){
        for(const secondOrder of [true,false]){
            const compact=first!==secondOrder;
            await command("Emulation.setDeviceMetricsOverride",{width:compact?390:1440,height:940,deviceScaleFactor:1,mobile:false});
            await until("$('.global').open==="+!compact);
            await trial(true,first,true,compact);
            sid=second;
            await until("$('.gate').textContent.includes('paused')");
            sid=primary;
            await trial(false,secondOrder,false,compact);
            sid=second;
            await until("$('.gate').textContent.includes('open')");
            sid=primary;
        }
    }
    await evaluate("$('.inverse').click()");
    await until("dialog.open");
    push("patch",{rows:{dispatch_changes:[row(version+1,true)]}});
    await until("gate(D)&&dialog.open");
    assert(await evaluate("modal.payload.paused===true&&$('.inverse').textContent.trim()==='Resume dispatch'"));
    assert.equal(posts.length,8);
    assert.deepEqual(errors,[]);
} finally {
    server.closeAllConnections();
    server.close();
    headless.kill();
    await once(headless,"exit");
    rmSync(work,{recursive:true,force:true,maxRetries:5});
}
