// Count browser network requests independently of the daemon's committed effects.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";

export async function verify(tab,matrix,{command,evaluate,waitFor}) {
    const send=(method,params={})=>command(method,params,tab.sid);
    const ready='document.readyState==="complete"&&typeof M!=="undefined"&&M?.discovery_ready&&transport==="live"&&M===client.m&&!pendingCommand';
    await waitFor(tab,ready);
    const wave=await evaluate(tab,"Ws.find(w=>!w.running).id");
    const path="/api/waves/"+wave, current=path+"?representation=2";
    const sizes=[];
    for (const url of [path,path,current,current]) {
        const length=await evaluate(tab,'fetch("'+url+'").then(async r=>r.status===200 ? (await r.text()).length : -1)',true);
        assert(length>0);
        await delay(50);
        const request=[...tab.requests.values()].filter(r=>r.url.endsWith(url)).at(-1);
        assert(request.finished);
        sizes.push(request.bytes);
    }
    assert(sizes[0]>0 && sizes[1]===0 && sizes[2]>0 && sizes[3]===0,JSON.stringify(sizes));
    console.log("isolated immutable cache bytes",sizes);

    for (const [key,body] of matrix) {
        if (key==="wave-dispatch") {
            body.wave=await evaluate(tab,'Ws.find(w=>w.requested_action==="retry" && w.running).id');
        }
        const path="/api/"+key, action=JSON.stringify({key,body,scopes:[key],text:key});
        for (const failure of ["timeout","conflict","redirect","authentication","loss"]) {
            console.log("submitting",key,failure);
            const start=tab.posts.length;
            tab.paused=null; tab.postStatus=null;
            await send("Fetch.enable",{patterns:[{urlPattern:"*"+path,requestStage:failure==="loss"?"Response":"Request"}]});
            const submission=evaluate(tab,`(()=>{
                const {key,body}=${action};
                if(key==='admit-tag'){
                    admit();
                    $('#repository').value=body.repo;
                    $('#tag').value=body.tag;
                    send();
                    if(json(modal.payload)!==json({repo:body.repo,tag:body.tag})){throw Error("Changed admission")}
                }else{
                    confirmAction(key,key,body,'test');
                }
                return send();
            })()`,true);
            const end=Date.now()+12000;
            while (!tab.paused && Date.now()<end) { await delay(15); }
            assert(tab.paused,key+" "+failure);
            const requestId=tab.paused;
            assert.equal(tab.intercepted.method,"POST");
            assert.deepEqual(JSON.parse(tab.intercepted.postData),body);
            if (failure==="loss") {
                assert.equal(tab.interceptedStatus,200,key+" response before loss");
                await send("Fetch.failRequest",{requestId,errorReason:"ConnectionClosed"});
            } else if (failure==="timeout") {
                await send("Fetch.failRequest",{requestId,errorReason:"TimedOut"});
            } else if (failure==="authentication") {
                const headers=Object.entries(tab.intercepted.headers).map(([name,value])=>({name,value}));
                headers.push({name:"Authorization",value:"Bearer invalid"});
                await send("Fetch.continueRequest",{requestId,headers});
            } else {
                // Transport faults only. These are not contract response fixtures.
                const redirect=failure==="redirect";
                await send("Fetch.fulfillRequest",{requestId,responseCode:redirect?307:409,
                    responseHeaders:redirect?[{name:"Location",value:"/unexpected"}]:[]});
            }
            await submission;
            await send("Fetch.disable");
            if (failure==="authentication") {
                assert.equal(tab.postStatus,401);
            } else {
                assert(await evaluate(tab,'$("#toast").innerText.includes("Outcome unknown")'));
                await waitFor(tab,ready+"&&!requestedFrame");
            }
            // Reload after reauthentication or a changed commit, then repeat a real snapshot.
            const time=await evaluate(tab,"performance.timeOrigin");
            await send("Page.reload");
            await waitFor(tab,'performance.timeOrigin!=='+time+' && '+ready);
            await evaluate(tab,"window.prior=client.generation;connect(true);void 0");
            await waitFor(tab,"client.generation>prior&&"+ready);
            await evaluate(tab,"connect();void 0");
            await waitFor(tab,ready);
            assert.deepEqual(tab.posts.slice(start),[path],failure+" "+key);
            console.log("browser",key,failure,tab.posts.length-start,"automatic=0");
        }
    }
    assert.equal(tab.posts.length,matrix.length*5);
    console.log("browser totals",tab.posts.length,"acknowledge",tab.posts.filter(p=>p==="/api/acknowledge").length);
}
