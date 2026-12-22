// Disposable loopback reader. No external service, credentials or command endpoint.
import {catalog,catalogSnapshot} from "./distributions.mjs";
import {dependencySnapshot} from './dependencies.mjs';
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

const progressOrder=['Publishing','Built','Building','External queue','Queued','Waiting','Unknown','Archived',
    'Withdrawn','Unsupported','Held','Blocked','Rejected','Failed'];
const data=process.env.CORECI_OPERATOR_ROWS;
const example=JSON.parse(readFileSync(new URL("../../docs/dashboard-api/writer.json",import.meta.url))).after;
const full=data?JSON.parse(readFileSync(join(data,"baseline.json"))):example;
const snapshot={...example,...full,run:"fixture",version:1};
const proof=process.env.CORECI_VERIFICATION_EVIDENCE;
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
for(let n=5000;n<=5005;n++){
    snapshot.rows.publications.push([[n],{...snapshot.rows.publications[0][1]}]);
}
snapshot.publication_ids.push(...Array.from({length:6},(_,n)=>5000+n));
const profile=mkdtempSync(join(tmpdir(),"operator-"));
const chrome=spawn(process.env.CHROME_BIN||"google-chrome",["--headless","--disable-background-networking","--no-first-run",
    "--no-proxy-server","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--user-data-dir="+profile,"--remote-debugging-pipe","about:blank"],{stdio:["ignore","ignore","ignore","pipe","pipe"]});
let serial=0,buffer="",sessionId,stream,expectedResume,version=1;
const pending=new Map(),errors=[],reads=[],metrics=[],opened=[];
chrome.stdio[4].setEncoding("utf8").on("data",chunk=>{
    const messages=(buffer+chunk).split("\0");
    buffer=messages.pop();
    for(const text of messages) {
        const message=JSON.parse(text);
        if(message.method==="Page.windowOpen"){opened.push(message.params.url);}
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
    if(file==="events"||file.startsWith("events?resume=")) {
        stream=res;
        res.writeHead(200,{"Content-Type":"text/event-stream","X-CoreCI-Dashboard":"5"});
        if(file==="events"){
            res.write(frame("snapshot",snapshot));
        }else{
            assert.equal(file,"events?resume="+encodeURIComponent(expectedResume));
            res.write("event: caught-up\ndata: "+JSON.stringify(expectedResume)+"\n\n");
        }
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
        const response=name==="builds2"?{keys:example.keys,rows:{}}:name==="dispatch-changes"?{keys:{dispatch_changes:["id"]},rows:{}}:{keys:scope.keys,rows:scope.rows};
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
    // Exercise shipped item mapping, keyed DOM reconciliation and real Web Animations.
    const motion=await evaluate(`(()=>{
        const fixture=document.createElement("section");
        fixture.style.width="600px";
        document.body.append(fixture);
        const facts=new Map(Array.from({length:80},(_,k)=>[k,{id:900+k,state:'enrolled'}]));
        const renderBars=(left,right)=>{
            const markup=[left,right].map((states,index)=>mix(states.map((state,k)=>Object.assign(facts.get(k+index*40),{state})))).join('');
            sync(fixture,template(fixture,markup));
        };
        const steps=[];
        const check=(name,value)=>{if(!value){throw Error(name)}steps.push(name)};
        const paused=gate(D);
        const gateRow=last(R('dispatch_changes').sort(by('id')));
        if(gateRow){gateRow.paused=false}
        const initial=['enrolled','enrolled','enrolled','enrolled'];
        const forward=['published',...initial.slice(1)];
        const second=['published','failed',...initial.slice(2)];
        const third=['published','published','failed','enrolled'];
        renderBars(initial,initial);
        const [left,right]=fixture.children;
        const layer=(bar,state)=>bar.querySelector('[data-stage="'+state+'"]');
        const order=${JSON.stringify(progressOrder)};
        const palette=['#8960d7','#bba6ed','#3379df','#659bea','#9cbbf2','#bcc8d8','#53667b',
            '#17263a','#596b81','#a45600','#ffcd74','#eda740','#a62c48','#e15469'];
        const color=document.createElement('i');
        const rgb=hex=>{color.style.backgroundColor=hex;return color.style.backgroundColor};
        const active=bar=>bar.getAnimations({subtree:true});
        const advance=(bar,t)=>active(bar).forEach(a=>{a.pause();a.currentTime=t});
        const near=(a,b)=>Math.abs(a-b)<.0001;
        const work=['Published','Passed',...order.slice(0,6)],exceptions=order.slice(6);
        const share=edge=>edge.getBoundingClientRect().width/edge.parentNode.getBoundingClientRect().width;
        const success=bar=>share(layer(bar,'Passed'));
        const positions=bar=>{
            const {left:x,right:end}=bar.getBoundingClientRect();
            const rect=s=>layer(bar,s).getBoundingClientRect();
            const edges=[...work.map(s=>rect(s).right-x),...exceptions.map(s=>rect(s).left-x)];
            const anchored=work.every(s=>rect(s).left===x)&&exceptions.every(s=>rect(s).right===end);
            return {edges,anchored};
        };
        const ordered=bar=>{
            const {edges,anchored}=positions(bar);
            return anchored&&edges[7]===edges[8]&&edges.every((x,k)=>!k||x>=edges[k-1]);
        };
        const boundary=layer(left,'Published');
        check('initial',!active(left).length&&success(left)===0);
        check('physical order and anchors',ordered(left)&&left.children.length===16);
        check('stage palette',order.every((s,k)=>getComputedStyle(layer(left,s)).backgroundColor===rgb(palette[k])));
        check('green only on successes',getComputedStyle(left).backgroundColor==='rgba(0, 0, 0, 0)'&&
            work.slice(0,2).every(s=>getComputedStyle(layer(left,s)).backgroundColor===rgb('#39ad88')));
        renderBars(forward,forward);
        advance(left,90);advance(right,90);
        const [inFlight]=boundary.getAnimations(),other=active(right)[0];
        check('duration and target',inFlight.effect.getTiming().duration===300&&inFlight.effect.getKeyframes().at(-1).width==='25%');
        check('success advances from left',near(success(left),.075));
        renderBars(forward,forward);
        check('unrelated',boundary.getAnimations()[0]===inFlight&&left.ariaLabel.includes('1 published / 4'));
        renderBars(second,forward);
        check('same destination',boundary.getAnimations()[0]===inFlight);
        const width=getComputedStyle(boundary).width;
        renderBars(third,forward);
        check('interrupted',boundary.getAnimations()[0].effect.getKeyframes()[0].width===width);
        for(const t of [0,90,240]){
            advance(left,t);
            check('ordered '+t,ordered(left));
        }
        renderBars(['published','failed','failed','failed'],forward);
        check('mixed retreat',!active(left).length&&near(success(left),.25)&&near(share(layer(left,'Failed')),.75));
        check('independent',active(right)[0]===other);
        renderBars([...third,'enrolled'],forward);
        check('growth retreat',!active(left).length&&near(success(left),.4));
        renderBars([...third,'failed'],forward);
        advance(left,5);
        renderBars([...third,'enrolled'],forward);
        check('retreat relative to destination',!active(left).length);
        const previous=playback;
        playback={playing:false};
        renderBars(['published'],forward);
        check('seek',!active(left).length&&success(left)===1);
        playback=previous;
        check('empty',!mixStates([]).includes('%)'));
        check('distinct',mix([facts.get(0),facts.get(0)]).includes('1 published / 1'));
        // One clock for both bars and every generation of animations.
        const starts=new Map();
        const tick=t=>{
            for(const a of active(fixture)){
                if(!starts.has(a)){starts.set(a,t);a.pause()}
                a.currentTime=t-starts.get(a);
            }
            check('ordered at '+t,ordered(left));
        };
        const population=(p,f)=>[...Array(p).fill('published'),...Array(f).fill('failed'),...Array(40-p-f).fill('enrolled')];
        renderBars(population(0,1),initial);
        renderBars(population(8,1),forward);
        tick(0);
        const first=boundary.getAnimations()[0];
        tick(150);
        const failed=layer(left,'Failed'),before=getComputedStyle(failed).width;
        check('stationary failure',near(share(failed),.025)&&!failed.getAnimations().length);
        renderBars(population(8,2),forward);
        tick(150);
        check('preserved trajectory',boundary.getAnimations()[0]===first&&first.currentTime===150);
        check('new failure from displayed',failed.getAnimations()[0].effect.getKeyframes()[0].width===before);
        check('immediate failure count',left.ariaLabel.includes('2 failed / 40'));
        tick(299);tick(300);
        check('failures remain visible',near(success(left),.2)&&near(share(failed),.0375));
        tick(450);
        check('second deadline',near(share(failed),.05));
        renderBars(population(12,2),forward);
        tick(500);tick(572);
        renderBars(population(12,3),forward);
        tick(572);tick(600);
        const continuing=failed.getAnimations()[0];
        renderBars([...population(12,3).slice(0,39),'archived'],forward);
        tick(600);tick(620);
        check('preserved intermediate trajectory',failed.getAnimations()[0]===continuing);
        renderBars([...population(13,3).slice(0,39),'archived'],forward);
        tick(620);tick(659);
        renderBars([...population(13,4).slice(0,39),'archived'],forward);
        tick(659);tick(800);tick(872);tick(920);tick(959);

        const show=values=>sync(left,template(fixture,mixStates(values)).firstChild);
        const install=values=>{
            playback={playing:false};
            show(values);
            playback=previous;
        };
        const mixed=['Published','Passed','Passed',...order.flatMap((s,k)=>Array(k%3+1).fill(s))];
        install(mixed);
        check('mixed counts',left.ariaLabel.includes('1 published / '+mixed.length)&&left.ariaLabel.includes('2 passed / '+mixed.length));
        check('one success share',near(success(left),3/mixed.length));
        const measured=positions(left).edges;
        check('mixed exact anchors',ordered(left)&&near(measured[0]/600,1/mixed.length));
        for(const [k,s] of order.entries()){
            const i=k+2;
            const width=k<6?measured[i]-measured[i-1]:(measured[i+1]??600)-measured[i];
            check('exact visible '+s,near(width/600,(k%3+1)/mixed.length));
        }
        install(initial.map(()=>'Waiting'));
        show(['Published','Failed','Blocked','Building']);
        advance(left,150);
        check('both directions',near(success(left),.125)&&near(share(failed),.125)&&near(share(layer(left,'Blocked')),.25));
        check('work advances right',near(share(layer(left,'Building')),.25)&&near(share(layer(left,'Publishing')),.125));
        advance(left,300);
        check('four quarters',near(success(left),.25)&&near(share(layer(left,'Building')),.5)&&
            near(share(layer(left,'Blocked')),.5)&&near(share(failed),.25));
        show(['Published','Failed','Building','Publishing']);
        check('unblock snaps whole bar',!active(left).length&&near(share(layer(left,'Publishing')),.5));
        show(['Published','Queued','Building','Published']);
        check('retry beats simultaneous completion',!active(left).length&&near(success(left),.5)&&share(failed)===0);

        const chain=['Waiting','Queued','External queue','Building','Built','Publishing','Published'];
        const cohort=['Waiting',...chain];
        const measurements=[];
        const transition=(items,changes,expected)=>{
            install(items);
            const before=positions(left).edges;
            const next=items.slice();
            for(const [from,to] of changes){next[items.indexOf(from)]=to}
            show(next);
            const samples=[];
            const name=changes.map(pair=>pair.join(' → ')).join(' + ');
            for(const time of [0,75,150,225,300]){
                advance(left,time);
                const {edges}=positions(left);
                check(name+' '+time,ordered(left)&&edges.every((x,k)=>
                    x===before[k]+(expected[[...work,...exceptions][k]]||0)*time/300));
                samples.push(edges);
            }
            const moved=work.concat(exceptions).flatMap((stage,k)=>expected[stage]?[[stage,...samples.map(row=>row[k])]]:[]);
            measurements.push({name,moved});
            return samples;
        };
        transition(Array(8).fill('Waiting'),[['Waiting','Queued']],{Queued:75});
        for(const [i,state] of chain.slice(0,-1).entries()){
            const next=chain[i+1];
            const ends=next==='Published'?{Published:75,Passed:75}:{[next]:75};
            const samples=transition(cohort,[[state,next]],ends);
            const pairs=samples[0].map((x,k)=>[x,samples.at(-1)[k]]).filter(([a,b])=>a!==b);
            check('one physical edge '+state,new Set(pairs.map(String)).size===1&&pairs[0][1]===pairs[0][0]+75);
            install([state,'Waiting','Failed']);
            show(['Published','Waiting','Failed']);
            advance(left,150);
            check('completion from '+state,near(success(left),1/6)&&near(share(failed),1/3)&&ordered(left));
            advance(left,300);
            check('completion converged '+state,near(success(left),1/3)&&near(share(layer(left,'Queued')),1/3));
        }
        const loss=Object.fromEntries(['Building','External queue','Queued','Waiting',...exceptions].map(s=>[s,-75]));
        transition(cohort,[['Building','Failed']],loss);
        transition(cohort,[['Publishing','Published'],['Building','Failed']],{...loss,Published:75,Passed:75});
        for(const [action,from,to] of [['retry','Failed','Queued'],['rebuild','Published','Queued'],['re-queue','Building','Queued']]){
            install([from,'Waiting']);
            show([to,'Waiting']);
            check(action+' snaps',!active(left).length&&ordered(left)&&share(layer(left,to))===.5&&share(layer(left,from))===0);
        }
        install(['Publishing','Publishing','Waiting','Waiting']);
        show(['Published','Publishing','Waiting','Waiting']);
        tick(1000);tick(1150);
        const transfer=boundary.getAnimations()[0];
        show(['Published','Failed','Waiting','Waiting']);
        tick(1150);
        check('interrupted completion retained',transfer&&boundary.getAnimations()[0]===transfer&&transfer.currentTime===150);
        tick(1300);
        check('completion deadline',near(success(left),.25)&&near(share(failed),.125));
        tick(1450);
        show(['Published','Building','Waiting','Waiting']);
        check('recovery snaps',!active(left).length&&near(share(layer(left,'Building')),.5));
        show(['Published','Passed','Waiting','Waiting']);
        advance(left,150);
        check('Check completes into shared green',near(success(left),.375)&&left.ariaLabel.includes('1 passed / 4'));
        show(['Passed','Waiting','Waiting','Waiting']);
        check('success retreat snaps',!active(left).length&&near(success(left),.25));
        install(['Passed','Failed','Waiting']);
        check('Check only',near(success(left),1/3)&&near(share(failed),1/3)&&!left.ariaLabel.includes('published'));
        install(['Waiting','Waiting','Waiting']);
        show(['Publishing','Waiting','Waiting']);
        tick(1500);tick(1650);
        const firstJob=layer(left,'Publishing').getAnimations()[0];
        show(['Publishing','Queued','Waiting']);
        tick(1650);tick(1800);
        check('forward intermediate remains ordered',near(share(layer(left,'Publishing')),1/3)&&
            near(share(layer(left,'Queued')),5/12)&&firstJob.currentTime===300);
        tick(1950);
        show(['Published','Queued','Waiting']);
        tick(2000);tick(2150);
        show(['Published','Publishing','Waiting']);
        tick(2150);tick(2300);tick(2450);
        check('rapid stages converge',near(success(left),1/3)&&near(share(layer(left,'Publishing')),2/3));
        show(['Published','Waiting','Waiting']);
        check('work returns to waiting',!active(left).length&&near(share(layer(left,'Queued')),1/3));
        install(['Building','Building','Building','Waiting']);
        show(['Published','Queued','Building','Waiting']);
        check('work retreat exceeds completion',!active(left).length&&near(success(left),.25));
        install(['Published','Waiting']);
        show(['Published','Published','Failed']);
        advance(left,150);
        check('scope grows forward',near(success(left),7/12)&&near(share(failed),1/6));
        show([]);
        check('no success for empty scope',left.ariaLabel==='No builds'&&!active(left).length&&getComputedStyle(left).backgroundColor==='rgba(0, 0, 0, 0)');
        show(['Waiting','Failed']);
        check('populated baseline',!active(left).length&&success(left)===0&&near(share(failed),.5));
        check('accessible committed counts',left.tabIndex===0&&left.role==='img'&&left.dataset.tip===left.ariaLabel&&
            left.ariaLabel.includes('1 waiting / 2 (50%)')&&left.ariaLabel.includes('1 failed / 2 (50%)'));
        // A second exception must not leave the first one behind the shared edge.
        const waiting=Array(40).fill('Waiting');
        install(waiting);
        const firstFailures=[...Array(8).fill('Failed'),...waiting.slice(8)];
        show(firstFailures);
        tick(2500);tick(2650);
        const rolling=failed.getAnimations()[0];
        show([...firstFailures.slice(0,39),'Archived']);
        tick(2650);tick(2725);tick(2800);
        check('failure deadline during seam retarget',rolling.currentTime===300&&near(share(failed),.2));
        tick(2950);
        check('single shared edge',near(share(layer(left,'Unknown')),.225)&&near(share(layer(left,'Waiting')),.775));
        const evidence=${proof?readFileSync(proof,"utf8"):"[]"};
        if(evidence.length){
            const [failed,passed]=evidence;
            check('same Check, new attempt',failed.id===passed.id&&failed.attempt_id!==passed.attempt_id);
            const display=item=>sync(fixture,template(fixture,mix([item])));
            display(failed);
            const single=fixture.firstChild;
            check('failed Check',single.ariaLabel.includes('1 failed / 1')&&success(single)===0);
            display({...failed,outcome:'built'});
            check('outcome alone',single.ariaLabel.includes('1 failed / 1'));
            display(passed);
            check('accepted retry',fixture.firstChild===single&&single.ariaLabel.includes('1 passed / 1')&&success(single)===1);
        }
        const r=R('releases')[0],oldPage=page,oldId=id,original=D.releases;
        const keyItems=()=>[...template(fixture,progressLegend()).querySelectorAll('.navLegendItem')];
        const stable={...r,verification_only:false,check_number:0};
        const verified={...r,verification_only:true,check_number:1};
        const legacy={...r,verification_only:false,check_number:1};
        const applicable=(releases,expected)=>{
            D.releases=new Map(releases.map((row,k)=>[rowKey([k+1]),{...row,id:k+1}]));
            page=releases.length>1?'home':'release';
            id=1;
            const key=keyItems();
            check('legend '+expected.slice(0,2).join('/'),key.map(e=>e.textContent).join()===expected.join());
            check('legend colours',key.every(e=>e.firstChild.style.backgroundColor===rgb(palette[order.indexOf(e.textContent)]||'#39ad88')));
        };
        applicable([stable],['Published',...order.filter(s=>s!=='Archived')]);
        applicable([verified],['Passed',...order.filter(s=>!['Archived','Publishing','Built','Rejected'].includes(s))]);
        applicable([legacy],['Published',...order]);
        applicable([stable,verified,legacy],['Published','Passed',...order]);
        D.releases=original;
        page=oldPage;id=oldId;
        if(gateRow){gateRow.paused=paused}
        fixture.remove();
        return {steps,measurements}
    })()`);
    console.log("Progress",motion.steps.length,JSON.stringify(motion.steps));
    console.log("Edges",JSON.stringify(motion.measurements));
    await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    await check("reduced motion",`(()=>{
        const node=template(document.createElement('div'),mixStates(['Waiting','Waiting']));
        document.body.append(node);
        sync(node,template(node,mixStates(['Published','Failed'])));
        const immediate=node.getAnimations({subtree:true}).length===0&&
            [...node.querySelector('.mix').children].every(edge=>edge.style.width==='50%');
        node.remove();
        return immediate
    })()`);
    await command("Emulation.setEmulatedMedia",{features:[]});
    for(const [hash,text] of [["publication/"+pub,"Publication #"+pub],["wave/"+wave+"/play","Wave #"+wave]]) {
        await route(hash);
        await wait("!!$('h1')&&$('main').ariaBusy==='true'");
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
    if(data){
        await check("recorded wave 26", "playback.ticks.length===146&&$('#cursor').max==='145'&&$('.mix').ariaLabel.includes('40 published / 62')&&$('.mix').ariaLabel.includes('22 unknown / 62')");
        for(let pos=0;pos<146;pos++){
            const result=await evaluate(`(()=>{
                $('#cursor').value=${pos};
                $('#cursor').dispatchEvent(new Event('input',{bubbles:true}));
                const values=[...document.querySelectorAll('[data-key^="rs"] .tag')].map(e=>e.innerText.trim());
                const bar=$('.mix');
                const order=['Published','Passed',...${JSON.stringify(progressOrder)}];
                const bounds=bar.getBoundingClientRect();
                const edge=name=>bar.querySelector('[data-stage="'+name+'"]').getBoundingClientRect();
                const correct=order.every((name,i)=>{
                    const members=i<8?order.slice(0,i+1):order.slice(i);
                    const expected=values.filter(s=>members.includes(s)).length*bounds.width/values.length;
                    const rect=edge(name);
                    return (i<8?rect.left===bounds.left:rect.right===bounds.right)&&Math.abs(rect.width-expected)<.02;
                });
                return playback.pos===${pos}&&values.length===62&&bar.ariaLabel.endsWith(countStages(values))&&
                    correct&&edge('Waiting').right===edge('Unknown').left&&!bar.getAnimations({subtree:true}).length&&
                    document.querySelectorAll('.trackrow').length===document.querySelectorAll('[data-key^="ra"]').length
            })()`);
            assert(result,"Recorded position "+pos);
        }
        console.log("PASS all 146 recorded Wave 26 positions and layer widths");
    }
    await check("direct end","playback.pos===playback.ticks.length-1&&+$('#cursor').value===playback.pos");
    await evaluate("handle('first');handle('next');handle('prev');handle('play')");
    await wait("playback.pos>0");
    await check("auto play","playback.pos>0&&playback.playing");
    await route("publications");
    await wait("page==='publications'");
    await check("return live and pinned hash","!playback&&location.hash==='#publications/5005'");
    await evaluate("getSelection().selectAllChildren($('h1'))");
    stream.write(frame("patch",{version:++version,publication_ids:[5006],rows:{publications:[[[5006],snapshot.rows.publications[0][1]]]},generated_at:example.generated_at+80}));
    await delay(350);
    await check("page immobile","!$('[data-key=pub5006]')&&!!$('[data-key=pub5005]')");
    await check("live during hold","$('footer').innerText.includes(tm(displayTime(),false))&&transport==='live'");
    await evaluate("getSelection().removeAllRanges();render(false,true)");
    await check("applied page still pinned","!$('[data-key=pub5006]')&&!!$('[data-key=pub5005]')");
    await evaluate("history.back()");
    await wait("!!playback");
    await check("restored paused cursor","playback.pos>0&&!playback.playing&&!document.querySelector('.mix').getAnimations({subtree:true}).length");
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
            if(hash==='home'){
                if(width===390){
                    await evaluate("$('.navToggle').click()");
                    await wait("$('#primaryNavigation').classList.contains('open')");
                }
                await check("visible progress legend "+width,`(()=>{
                    const key=[...document.querySelectorAll('#primaryNavigation .navLegendItem')];
                    const order=['Published','Passed',...${JSON.stringify(progressOrder)}];
                    const names=key.map(e=>e.textContent);
                    return names[0]==='Published'&&names.at(-1)==='Failed'&&key.every(e=>e.offsetWidth>0)&&
                        names.join()===order.filter(s=>names.includes(s)).join()
                })()`);
                if(width===390){
                    await evaluate("$('.navToggle').click()");
                }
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
    const beforeReads=[...reads];
    const projection=(paths,active)=>stream.write(frame("snapshot",dependencySnapshot(example,paths,active)));
    const matrixPage="distribution/test/stable";
    const cell=n=>"$('[data-spot=\""+n+"\"]')";
    const overlay=n=>cell(n)+".querySelector('svg+svg')";
    const update=async (v,rows,changes={})=>{
        stream.write(frame("patch",{version:v,rows,...changes}));
        await wait("M.version==="+v+"&&!requestedFrame");
    };
    const position=()=>evaluate(`[...document.querySelectorAll('[data-spot]')].map(e=>{
        const {x,y,width,height}=e.getBoundingClientRect();
        return [e.dataset.spot,x,y,width,height]
    })`);
    for(const width of [1440,390]){
        await size(width);
        projection();
        await wait("M.version===1&&M.tries.length===5&&!requestedFrame");
        await route(matrixPage);
        await wait("page==='distribution'&&"+overlay(2)+"&&"+overlay(3));
        await evaluate("document.fonts.ready.then(()=>true)");
        await evaluate(cell(2)+".focus()");
        await command("Input.dispatchKeyEvent",{type:"keyDown",key:"Tab",code:"Tab",windowsVirtualKeyCode:9});
        await command("Input.dispatchKeyEvent",{type:"keyUp",key:"Tab",code:"Tab",windowsVirtualKeyCode:9});
        await check("matrix keyboard order "+width,"document.activeElement.matches('a,button,[tabindex]')");
        await evaluate(cell(3)+".focus()");
        await wait("!$('#tip').hidden&&$('#tip').textContent.includes('via Bravo')");
        await evaluate("window.pollIndex=dependencies()");
        await update(2,{attempts:[[[5],{poll_at:123817}]]});
        await check("installed poll reuses graph and open description "+width,"H('attempts',5).poll_at===123817&&dependencies()===pollIndex&&$('#tip').textContent.includes('via Bravo')");
        const boxes=await position();
        await check("deduplicated forecast count "+width,"$('.releaseGrid .published').ariaLabel.includes('Potential rebuilds 2')");
        await check("actual green and conditional "+width,cell(2)+".matches('.green')&&"+
            cell(3)+".matches('.green')&&"+cell(3)+".ariaLabel.includes('Potential rebuild if Alpha v1.0.1')");
        await evaluate("getSelection().selectAllChildren($('h1'))");
        await update(3,{items:[[[1],{state:"failed",reason:"failed"}]],attempts:[[[5],{poll_at:123818,outcome:"failed"}]]});
        await check("held commit clears both forecasts "+width,"pendingView&&getSelection().toString().length>0&&!"+
            overlay(2)+"&&!"+overlay(3)+"&&"+cell(2)+".matches('.green')&&"+cell(3)+".matches('.green')&&"+cell(1)+".matches('.red')");
        await check("focus and visible hint updated "+width,"document.activeElement==="+cell(3)+
            "&&!$('#tip').hidden&&!$('#tip').textContent.includes('Potential')&&!document.querySelector('main [aria-label*=\"Potential rebuild\"]')");
        assert.deepEqual(await position(),boxes);
        await update(4,{items:[[[1],{state:"processing",attempt_id:9}]],attempts:[[[9],{run_state:"claimed",document_id:5,claimed_at:15}]]},
            {tries:[{...example.tries[0],id:9,number:2,document_id:5,waves:[1]}]});
        await check("retry observed during hold "+width,"pendingView&&"+overlay(2)+"&&"+overlay(3)+"&&$('#tip').textContent.includes('via Bravo')");
        await update(5,{disabled_rebuilds:[[[3,2],{}]]});
        await check("direct pair disabled "+width,"!!"+overlay(2)+"&&!"+overlay(3)+"&&!$('#tip').textContent.includes('Potential')");
        await evaluate("getSelection().removeAllRanges();document.activeElement.blur();render(false,true)");
        await check("no graph overflow "+width,"document.documentElement.scrollWidth<=innerWidth");
        projection([[1,2],[2,3],[4,3]],[1,4]);
        await wait("M.version===1&&"+overlay(3));
        await check("forecast is expanded on demand "+width,"!"+cell(3)+".ariaLabel.includes('Extra')");
        await evaluate(cell(3)+".focus()");
        await wait("M.version===1&&"+cell(3)+".ariaLabel.includes('Extra')&&"+cell(3)+".ariaLabel.includes('Alpha')");
        await update(2,{items:[[[1],{state:"failed"}]]});
        await check("surviving independent route "+width,"!"+overlay(2)+"&&!!"+overlay(3)+"&&!"+cell(3)+".ariaLabel.includes('Alpha')&&"+cell(3)+".ariaLabel.includes('Extra')");
        await update(3,{items:[[[4],{state:"failed"}]]});
        await check("last cause removed "+width,"!"+overlay(3));
        projection([[1,2],[2,1]],[]);
        await wait("M.version===1&&D.edges.size===2&&!requestedFrame");
        await check("bounded reciprocal directions "+width,`(()=>{
            const scoped=document.createElement("section");
            scoped.innerHTML=neighborhood(H("items",1));
            $("main").append(scoped);
            const ok=scoped.innerText.includes("Input → #1")&&scoped.innerText.includes("#1 → Consumer")&&
                scoped.querySelectorAll('a[href="#build/2"]').length===1&&scoped.scrollWidth<=scoped.clientWidth;
            scoped.remove();
            return ok
        })()`);
        projection();
        await wait("M.version===1&&!!"+overlay(3));
        await check("build context and inspector "+width,`(()=>{
            const scoped=document.createElement("div");
            scoped.style.maxWidth="100%";
            scoped.innerHTML=neighborhood(H('items',1))+inspector(H('items',2));
            $('main').append(scoped);
            const first=scoped.querySelector('.chain');
            first.querySelector('summary').click();
            const fits=scoped.scrollWidth<=scoped.clientWidth&&first.scrollWidth<=first.clientWidth;
            const links=first.querySelector('a[href="#release/2"]')&&first.querySelector('a[href="#build/3"]');
            const concise=scoped.querySelector('.inspector .chain').innerText.includes('Bound r1');
            scoped.remove();
            return !!links&&fits&&concise
        })()`);
        await route("release/1");
        await wait("page==='release'&&!!$('.prospects summary')");
        await evaluate("$('.prospects summary').click();getSelection().selectAllChildren($('h1'))");
        await check("real chain and release links "+width,"$('.prospects').innerText.includes('via Bravo')&&!!$('.prospects a[href=\"#build/3\"]')");
        const height=await evaluate("$('.prospects').getBoundingClientRect().height");
        await update(2,{items:[[[1],{state:"failed"}]]});
        await check("no stale forecast disclosure "+width,"pendingView&&!$('main').innerText.includes('Potential rebuild')&&!$('main').innerText.includes('via Bravo')");
        await check("held release reserves open graph height "+width,"$('.prospects').getBoundingClientRect().height==="+height);
        await evaluate("getSelection().removeAllRanges();render(false,true)");
        await check("released graph gives space back "+width,"$('.prospects').getBoundingClientRect().height===0");

        projection();
        await wait("M.version===1&&!requestedFrame");
        assert.deepEqual(reads,beforeReads);
        await route("build/2");
        await wait("page==='build'&&!!$('.chain')&&client.details.has('builds/2')&&!requestedFrame");
        beforeReads.push("api/builds/2");
        assert.deepEqual(reads,beforeReads);
        await evaluate(`(()=>{
            const anchor=$('a[href="#reads/2"]');
            anchor.scrollIntoView({block:'center'});
            anchor.focus({preventScroll:true});
            getSelection().selectAllChildren($('h1'));
        })()`);
        const geometry=()=>evaluate(`[$('.chain').getBoundingClientRect().height,$('a[href="#reads/2"]').getBoundingClientRect().top,scrollY]`);
        const before=await geometry();
        await check("build has a live path "+width,"$('.chain').innerText.includes('Potential rebuild if Alpha')");
        await update(2,{items:[[[1],{state:"failed"}]]});
        await check("held build removes path "+width,"pendingView&&!$('.chain').innerText.includes('Potential rebuild')&&document.activeElement.matches('a[href=\"#reads/2\"]')");
        assert.deepEqual(await geometry(),before);
        await evaluate("getSelection().removeAllRanges();document.activeElement.blur();render(false,true)");
        await check("released build returns to natural size "+width,"!$('.chain').style.height");
        await route("distributions");
        await wait("page==='distributions'&&!requestedFrame");
    }
    await route("distributions");
    const catalogRoot="https://mirrors.invalid:4443/projects/systems/tree/channel";
    const systems=catalogSnapshot(example);
    systems.package_browse_root=catalogRoot;
    for(const [[id],target] of systems.rows.targets){
        target.environment.distribution_browse_path="independent/dir-"+id;
    }
    stream.write(frame("snapshot",systems));
    await wait("page==='distributions'&&M.version===1&&D.targets.size===7&&!requestedFrame");
    for(const width of [1440,390]){
        await size(width);
        for(const [hash,selector] of [["home",".distroBars .rname"],["distributions",".distroBars .rname"],["release/1",".catalogRow .system b a"]]){
            await route(hash);
            await wait("page==='"+hash.split("/")[0]+"'&&!requestedFrame&&document.querySelectorAll('"+selector+"').length===7");
            await check("local catalog marks "+hash+" "+width,`(()=>{
                const links=[...document.querySelectorAll('${selector}')];
                const marks=${JSON.stringify(catalog)};
                const aligned=links.every(link=>{
                    const [label,color]=marks[link.hash.split('/')[1]];
                    const icon=link.firstElementChild;
                    const rect=icon.getBoundingClientRect(),box=link.getBoundingClientRect();
                    return link.innerText.trim()===label&&icon.matches('.brand.osMark[aria-hidden=true]')&&
                        icon.innerHTML.includes(color)&&rect.width===24&&rect.height===24&&
                        Math.abs(rect.y+12-box.y-box.height/2)<1&&link.scrollWidth<=link.clientWidth+1;
                });
                return aligned&&document.documentElement.scrollWidth<=innerWidth
            })()`);
            if(hash!=="release/1"){
                await check("sibling browse links "+hash+" "+width,`(()=>{
                    const entries=[...document.querySelectorAll(".distroBars .rname")];
                    return entries.every((inside,index)=>{
                        const external=inside.nextElementSibling.querySelector("a");
                        const a=inside.getBoundingClientRect(),b=external.getBoundingClientRect();
                        return external.href==='${catalogRoot}/independent/dir-'+(index+1)&&
                          external.ariaLabel==="Browse "+inside.innerText.trim()+" packages"&&
                          external.target==="_blank"&&external.rel==="noopener noreferrer"&&
                          external.querySelector('use').getAttribute('href').includes("square-arrow-out-up-right")&&
                          Math.abs(a.right-b.left)<10&&b.right<=innerWidth&&b.width>0
                    })&&!$('main a a')&&document.querySelectorAll(".browseLink").length===7
                })()`);
            }
            if(hash==="home"){
                await check("catalog rows match repository heights "+width,`(()=>{
                    const rows=[...document.querySelectorAll('.repoBars .dataline')];
                    const aligned=selector=>new Set(rows.filter(r=>r.matches(selector)).map(r=>r.offsetHeight)).size===1;
                    return rows.length>7&&aligned(':last-child')&&aligned(':not(:last-child)')&&
                        new Set(rows.map(r=>r.querySelector('.repoTrack').offsetLeft)).size===1
                })()`);
            }
        }
        for(const hash of ["distribution/rocky","distribution/rocky/stable"]){
            await route(hash);
            await wait("page==='distribution'&&sub==="+(hash.endsWith("stable")?"'stable'":"undefined")+"&&!requestedFrame");
            await check("one heading logo "+hash+" "+width,`$('h1').innerHTML.includes('#10B981')&&
                document.querySelectorAll('main .osMark').length===1&&document.documentElement.scrollWidth<=innerWidth`);
            await check("single distribution destination "+hash+" "+width,`
                $('h1 .browseLink').href==='${catalogRoot}/independent/dir-5'&&
                $('h1 .browseLink').ariaLabel==='Browse Rocky Linux packages'&&
                document.querySelectorAll('main .browseLink').length===1&&!$('main a a')`);
        }
    }
    assert.deepEqual(reads,beforeReads);
    // Keep the new tab offline too. The fixture uses no resolvable public destinations.
    await command("Page.enable");
    const [targetKey,rocky]=systems.rows.targets[4];
    const move=async (v,path)=>update(v,{targets:[[targetKey,{environment:{...rocky.environment,distribution_browse_path:path}}]]});
    await evaluate("getSelection().selectAllChildren($('.desc'))");
    await move(2,"moved/content");
    await check("held link follows committed change",`pendingView&&$('h1 .browseLink').href==='${catalogRoot}/moved/content'`);
    await move(3,undefined);
    await check("held link removal", "pendingView&&!$('main .browseLink')");
    await move(4,"returned");
    await check("held link addition",`pendingView&&$('h1 .browseLink').href==='${catalogRoot}/returned'`);
    await evaluate("getSelection().removeAllRanges();render(false,true);$('h1 .browseLink').focus()");
    assert(await evaluate("document.activeElement===$('h1 .browseLink')"));
    expectedResume="fixture:4";
    const tabs=async ()=>(await command("Target.getTargets")).targetInfos.filter(t=>t.type==="page");
    const previous=await tabs();
    for(const type of ["keyDown","keyUp"]){
        await command("Input.dispatchKeyEvent",{type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
    }
    let tab;
    for(let i=0;i<50&&!tab;i++){
        await delay(20);
        tab=(await tabs()).find(t=>!previous.some(b=>b.targetId===t.targetId));
    }
    assert(tab&&opened.at(-1)===catalogRoot+"/returned");
    await command("Target.closeTarget",{targetId:tab.targetId});
    await command("Page.bringToFront");
    await wait("!document.hidden&&transport==='live'&&!requestedFrame");
    await check("keyboard opening preserves page and resume destination",`location.hash==='#distribution/rocky/stable'&&
        $('h1 .browseLink').href==='${catalogRoot}/returned'`);
    stream.write(frame("snapshot",{...systems,version:5,package_browse_root:undefined}));
    await wait("M.version===5&&!requestedFrame");
    await check("unconfigured replacement removes browse links",`!$('main .browseLink')&&!!$('a[href="#distribution/rocky"]')`);
    if(process.env.CORECI_BROWSE_CATALOG){
        const actual=JSON.parse(readFileSync(process.env.CORECI_BROWSE_CATALOG));
        await route("distributions");
        await wait("page==='distributions'&&!requestedFrame");
        stream.write(frame("snapshot",{...actual,run:"fixture",version:6}));
        await wait("M.version===6&&!requestedFrame");
        for(const width of [1440,390]){
            await size(width);
            for(const hash of ["home","distributions"]){
                await route(hash);
                await wait("page==='"+hash+"'&&!requestedFrame");
                await check("actual catalog targets "+hash+" "+width,`(()=>{
                    const links=[...document.querySelectorAll('.distroBars .browseLink')];
                    return links.length===new Set(R('targets').map(t=>t.environment.distribution)).size&&
                        R('targets').every(({environment:e})=>links.some(a=>a.ariaLabel==='Browse '+e.distribution_label+' packages'&&
                            a.href===M.package_browse_root+'/'+e.distribution_browse_path&&a.getBoundingClientRect().right<=innerWidth))&&
                        document.documentElement.scrollWidth<=innerWidth
                })()`);
            }
        }
    }
    assert.deepEqual(reads,beforeReads);
    const high="18446744073709551614",writerRun="9007199254740993";
    const runs=structuredClone(example);
    Object.assign(runs,{run:"fixture",workflow_repository:"north/build+tasks",version:10});
    Object.assign(runs.rows.attempts[0][1],{run_id:high,settled:false,run_state:"claimed",completed_at:null});
    runs.rows.attempts[1][1].run_id=writerRun;
    // Isolate links from the independent historical reads triggered by visible settled wave bars.
    for(const w of Object.values(runs.waves)){
        Object.assign(w,{running:true,settled_at:null});
    }
    const projectRuns=async base=>{
        runs.github_web_base=base;
        runs.version++;
        // Test an unquoted 64-bit JSON number and a decimal string on the same connection.
        stream.write(frame("snapshot",runs).replace('"'+high+'"',high));
        await wait("M.version==="+runs.version+"&&!requestedFrame");
    };
    await route("home");
    await wait("page==='home'&&!requestedFrame");
    const prior=reads.length;
    for(const bad of [undefined,"","http://bad.invalid","https://user@unsafe.invalid","https://0x7f.0x1",
                      "https://bad.invalid/../x","https://bad.invalid:70000","https://bad.invalid/path?query"]){
        await projectRuns(bad);
        assert.equal(await evaluate("$('.execrow:not(.labels) .execRun').textContent"),high);
        assert.equal(await evaluate("document.querySelectorAll('main .runLink').length"),0);
    }
    assert.equal(await evaluate("runLink({job_id:42})"),"not observed");
    const linked=async (selector,url,label)=>{
        await wait("!requestedFrame&&!!$("+JSON.stringify(selector+" .runLink")+")");
        await check(label,`(()=>{
            const links=[...document.querySelectorAll(${JSON.stringify(selector+" .runLink")})];
            const visible=links.filter(a=>a.getClientRects().length&&a.href===${JSON.stringify(url)});
            return !!visible.length&&visible.every(a=>a.target==='_blank'&&a.rel==='noopener noreferrer'&&
                a.ariaLabel==='Open workflow run on GitHub · Run '+a.href.split('/').pop()&&
                a.querySelector('use').getAttribute('href')==='#i-square-arrow-out-up-right'&&!a.closest('a a')&&
                a.tabIndex===0&&a.getBoundingClientRect().width>0)&&document.documentElement.scrollWidth<=innerWidth+1
        })()`);
    };
    for(const [width,base,repository] of [[1440,"https://ci.alpha.invalid:8443/tenant/source","north/build+tasks"],
                                         [390,"https://work.beta.invalid/public","second/elsewhere"]]){
        await size(width);
        await route("home");
        await wait("page==='home'&&!requestedFrame");
        runs.workflow_repository=repository;
        await projectRuns(base);
        const root=base+"/"+repository.replace("+","%2B")+"/actions/runs/";
        await linked(".execrow",root+high,"execution run "+width);
        assert.equal(await evaluate("[...document.querySelectorAll('.execrow .runLink')].filter(a=>a.getClientRects().length).length"),1);
        assert.equal(await evaluate("runLink({job_id:42})"),"not observed");
        assert.equal(await evaluate("runLink({run_id:37,job_id:42}).includes('/actions/runs/37')"),true);
        if(width===1440){
            assert.equal(reads.length,prior);
            await evaluate("inspect(1)");
            await linked(".inspector",root+high,"inspector "+width);
            await wait("!client.readCache.size||!Array.from(client.readCache.values()).some(r=>r.pending)");
            await evaluate("inspect(0)");
        }
        for(const [hash,area,run] of [["slots","main",high],["build/1","main",high],
                                     ["publication/1","main",writerRun],["try/1","main",high]]){
            await route(hash);
            await wait("page==="+JSON.stringify(hash.split("/")[0])+"&&!requestedFrame&&!Array.from(client.readCache.values()).some(r=>r.pending)");
            await linked(area,root+run,hash+" "+width);
            assert.equal(await evaluate("!!$('main a a')"),false);
        }
        const count=reads.length;
        await evaluate("search('"+high+"')");
        await linked("#results",root+high,"identity search "+width);
        const hash=await evaluate("location.hash");
        const pages=async ()=>(await command("Target.getTargets")).targetInfos.filter(t=>t.type==="page");
        const before=await pages();
        assert.equal(reads.length,count);
        expectedResume="fixture:"+runs.version;
        await evaluate("$('#results .runLink').focus()");
        assert(await evaluate("document.activeElement===$('#results .runLink')"));
        for(const type of ["keyDown","keyUp"]){
            await command("Input.dispatchKeyEvent",{type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
        }
        let child;
        for(let i=0;i<50&&!child;i++){
            await delay(20);
            child=(await pages()).find(t=>!before.some(b=>b.targetId===t.targetId));
        }
        assert(child&&opened.at(-1)===root+high);
        await command("Target.closeTarget",{targetId:child.targetId});
        await command("Page.bringToFront");
        await wait("!document.hidden&&transport==='live'&&!requestedFrame&&!Array.from(client.readCache.values()).some(r=>r.pending)");
        await check("new tab preserves original view "+width,"dialog.open&&location.hash==="+JSON.stringify(hash)+"&&$('#query').value==='"+high+"'");
        // Visibility resume can rehydrate the current Try. Links must never fetch other details.
        const resumed=reads.slice(count);
        assert(resumed.length<=1&&resumed.every(p=>p==="api/tries/1"));
        await update(++runs.version,{attempts:[[[1],{run_id:null}]]});
        await check("open search drops withdrawn ID "+width,"!$('#results .runLink')");
        await evaluate("dialog.close()");
        await check("missing run "+width,"!$('main .runLink')&&$('main').textContent.includes('not observed')");
        await update(++runs.version,{attempts:[[[1],{run_id:"9007199254740999"}]]});
        await linked("main",root+"9007199254740999","live run "+width);
        assert.equal(await evaluate("!!$('main a[href$=\"/runs/"+high+"\"]')"),false);
        assert.deepEqual(reads.slice(count),resumed);
    }
    assert.deepEqual(errors,[]);
} finally {
    console.log(JSON.stringify({reads,metrics,errors}));
    server.closeAllConnections();
    server.close();
    chrome.kill();
    await once(chrome,"exit");
    rmSync(profile,{recursive:true,force:true,maxRetries:5});
}
