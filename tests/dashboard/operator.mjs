// Run each scenario independently. The optional directory holds local relational exports only.
import {catalog,catalogSnapshot} from "./distributions.mjs";
import {dependencySnapshot} from "./dependencies.mjs";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {context,run,deliver} from "./reader.mjs";

const source=JSON.parse(readFileSync(new URL("../../docs/dashboard-api/writer.json",import.meta.url))).after;
const base=()=>structuredClone({...source,run:"fixture",version:1});
const directory=process.env.CORECI_OPERATOR_ROWS;
const read=name=>JSON.parse(readFileSync(directory+"/"+name+".json"));
const failures=[];
const requests=[];
const patch=changes=>deliver("patch",{version:2,...changes},"fixture:2");
const settle=()=>new Promise(resolve=>setImmediate(resolve));

async function scenario(name,verify) {
    try {
        requests.length=0;
        context.network=async (path,options)=>{
            requests.push([path,options.body]);
            return Response.json({message:"ok",error:false});
        };
        deliver("snapshot",base());
        run("page='home';id=0;sub=undefined;playback=modal=pendingCommand=null;selected.clear()");
        await verify();
        console.log("PASS",name);
    } catch (error) {
        console.error("FAIL",name,error.message.slice(0,170),error.stack.split("\n")[1]?.slice(0,120));
        failures.push(name);
    }
}

function piece(path,data) {
    context.scope=data;
    context.path=path;
    run("(path.startsWith('/api/waves/')?historical:client.readCache).set(client.generation+'/'+M.run+':'+path,{data:scope,status:200,path})");
}

await scenario("A4 R11 offer without list GET",()=>{
    const buttons=run("itemButtons(H('items',1))");
    assert.equal(requests.length,0);
    assert.match(buttons,/data-act="rebuild[^>]+(?<!aria-disabled="true")>Rebuild/);
});
await scenario("A2 unrelated patch and double confirmation",async ()=>{
    run("handle('reconcile')");
    patch({capacity:33});
    await Promise.all([run("send()"),run("send()")]);
    assert.deepEqual(requests,[["/api/reconcile","{}"]]);
});
await scenario("A2 retained action and relevant sequence",async ()=>{
    const s=base();
    Object.assign(s.waves[2],{running:true,sequence:4,dispatch:"active"});
    deliver("snapshot",s);
    run("page='wave';id=2;handle('wave:paused:4:2')");
    patch({waves:{2:{...s.waves[2],sequence:5,dispatch:"active"}}});
    await run("send()");
    assert.equal(requests.length,0);
    assert.match(run("$('.formerror').textContent"),/sequence/i);

    deliver("patch",{version:3,waves:{2:{...s.waves[2],sequence:6,dispatch:"canceled"}}},"fixture:3");
    await run("send()");
    assert.equal(requests.length,0);
    assert.match(run("$('.formerror').textContent"),/closed/i);
});
await scenario("A2 same wave policy keeps original sequence",async ()=>{
    const s=base();
    Object.assign(s.waves[2],{running:true,sequence:4,dispatch:"active"});
    deliver("snapshot",s);
    run("page='wave';id=2;handle('wave:paused:4:2')");
    patch({waves:{2:{...s.waves[2],sequence:5,dispatch:"paused",running:false}}});
    await run("send()");
    assert.equal(requests.length,1);
    assert.deepEqual(JSON.parse(requests[0][1]),{wave:2,dispatch:"paused",expected_sequence:4});
});
await scenario("A2 polling an existing attempt keeps the current offer",async ()=>{
    const s=base();
    piece("/api/builds/1",{keys:s.keys,rows:s.rows,actions:["rebuild"]});
    context.act=control(run("page='build';id=1;ensurePage();itemButtons(H('items',1))"),"rebuild:");
    await run("handle(act)");
    patch({rows:{attempts:[[[1],{poll_at:123}]]}});
    await run("send()");
    assert.deepEqual(requests.map(r=>r[0]),["/api/rebuild"]);
});
await scenario("C4 K1 applicable consequences and collapsed evidence",()=>{
    run("page='wave';id=2;handle('wave:canceled:0:2')");
    const content=run("dialog.innerHTML");
    assert.doesNotMatch(content,/restore|<details[^>]+ open/i);
    assert.match(content,/Wave #2/i);
});
await scenario("R5 writer membership is atomic across directory, rows and replacement",()=>{
    const source=base(),writer=source.tries.at(-1),last="9007199254740993";
    const facts="publicationFacts(H('publications',1))";
    const refused=(kind,body)=>{
        context.broken="event: "+kind+"\nid: fixture:"+body.version+"\ndata: "+JSON.stringify(body)+"\n\n";
        assert.equal(run("receive(broken)"),false);
        assert.match(run("streamError"),/publication membership/);
        assert(run("transport==='offline'&&M===client.m&&D===client.db"));
        assert.notEqual(run(facts+".label"),"Empty plan");
        assert.equal(run(facts+".rejected"),null);
    };
    for(const t of source.tries.filter(t=>t.publication_id)){t.publishes.push(last);}
    source.rows.publication_items.unshift([["1",1],{attempt_id:last,result:null}]);
    deliver("snapshot",source);
    assert.deepEqual(Array.from(run(facts+".entries.map(e=>e.position)")),[0,1]);
    assert.deepEqual(Array.from(run("planRows(D.publication_items,1).map(e=>e.position)")),[1,0]);
    assert.equal(run("planRows(D.publication_items,9007199254740993n,'attempt_id').length"),1);
    const missing=structuredClone(source);
    missing.rows.publication_items.shift();
    refused("snapshot",missing);
    deliver("snapshot",source);
    patch({generated_at:123});
    assert.equal(run(facts+".size"),2);
    for(const bad of [null,{attempt_id:2},{attempt_id:1}]){
        refused("patch",{version:3,rows:{publication_items:[[[1,1],bad]],publications:[[[1],{status:"failed"}]]}});
        assert.equal(run("H('publications',1).status"),"published");
        deliver("snapshot",{...source,version:2});
    }
    const empty=base();
    empty.rows.publication_items=[];
    refused("snapshot",empty);
    deliver("snapshot",base());
    patch({tries:[{...writer,id:7,publication_id:2,publishes:[last]}],publication_ids:[2],
           rows:{publication_items:[[[2,0],{attempt_id:last,result:null}]],publications:[[[2],{status:"active"}]]}});
    assert.equal(run("publicationFacts(H('publications',2)).rejected"),null);
    deliver("snapshot",base());
    assert.equal(run("planRows(D.publication_items,2).length"),0);
    run("mergeScope({keys:M.keys,rows:{publication_items:[[[2,0],{attempt_id:1,result:'published'}]]}})");
    assert.equal(run("planRows(D.publication_items,2).length"),0);
    assert.equal(requests.length,0);
});
await scenario("Writer exhaustion and accepted entry rejection retain distinct causes",()=>{
    const s=base();
    Object.assign(s.rows.items[0][1],{state:"built",disposition:"publication failed",reason:""});
    Object.assign(s.rows.publications[0][1],{status:"failed",reason:"signing failed"});
    s.rows.publication_items[0][1].result=null;
    deliver("snapshot",s);
    assert.equal(run("stage(H('items',1))"),"Failed");
    assert.equal(run("recordedStage({state:'built',disposition:'publication failed'},null,Infinity)"),"Failed");
    assert.match(run("next(H('items',1))"),/writer failed.*batch.*retry/i);
    assert.match(run("itemButtons(H('items',1))"),/href="#publication\/1"/);
    assert.match(run("gaps()"),/Revision 5/);
    patch({rows:{items:[[[1],{state:"failed",disposition:"",reason:"bad package"}]],
                 publications:[[[1],{status:"published"}]],publication_items:[[[1,0],{result:"rejected"}]]}});
    assert.equal(run("stage(H('items',1))"),"Rejected");
    assert.match(run("next(H('items',1))"),/Artifact rejected.*bad package/);
    assert.equal(run("recordedStage({state:'failed',reason_code:'artifact-invalid'},null,Infinity)"),"Rejected");
    assert.equal(run("recordedCause({state:'failed',reason_code:'artifact-invalid'})"),"Artifact rejected");
});
await scenario("Only current Stable progress explains earlier revisions",()=>{
    const copy="Published counts current builds. Earlier revisions can still be available.";
    const live=run("stableProgress(H('releases',1))");
    assert(live.includes(copy)&&live.includes("1 published / 1"));
    assert(!run("mixStates(['Published'],'Recorded item states')").includes(copy));
    assert(!run("feedPane()").includes(copy));
    patch({rows:{items:[[[1],{state:"passed"}]],releases:[[[1],{verification_only:true,check_number:1}]]}});
    const passed=run("stableProgress(H('releases',1))");
    assert(!passed.includes(copy)&&passed.includes("1 passed / 1"));
});

await scenario("Published history, pending writer, missing decision and unloaded evidence on all five surfaces",()=>{
    for(const [status,label] of [["published","Not recorded"],["active","Pending"],["retry","Pending"],
        ["failed","Writer failed · No entry decision"],["ineligible","Writer ineligible · No entry decision"],["published","Not loaded"]]){
        const s=base(),entry=s.rows.publication_items[0][1];
        s.rows.publications[0][1].status=status;
        if(label==="Not loaded"){delete entry.result;}
        else{entry.result=null;}
        deliver("snapshot",s);
        assert.equal(run("publicationFacts(H('publications',1)).rejected"),null);
        for(const view of ["feedPane","publications","publication","buildPage","tryPage"]){
            const html=run("id=1;"+view+"()");
            assert(html.includes(label),view+" "+status+" "+label);
            assert(!html.includes("0 rejected"),view);
        }
        assert.equal(run("planRows(D.publication_items,1)[0].result"),entry.result);
    }
    patch({rows:{publication_items:[[[1,0],{result:"published"}]]}});
    assert.match(run("feedPane()"),/0 rejected/);
});
await scenario("B1 sparse positions cannot establish zero",()=>{
    const s=base();
    s.tries=s.tries.filter(t=>!t.publication_id);
    s.rows.publication_items[0][0][1]=3;
    deliver("snapshot",s);
    assert.equal(run("publicationFacts(H('publications',1)).rejected"),null);
});
await scenario("B1 H1 H2 directory, pinned page and writer exception",()=>{
    patch({publication_ids:Array.from({length:72},(_,n)=>n+2),rows:{publications:[[[1],{status:"retry"}]]}});
    const recent=run("feedPane()");
    assert.equal(recent.match(/data-key="pub\d+"/g).length,6);
    assert.match(recent,/data-key="pub1"/);
    const list=run("page='publications';id=51;publications()");
    assert.equal(list.match(/data-key="pub\d+"/g).length,25);
    assert.match(list,/pub51/);
    assert.doesNotMatch(list,/pub52/);
    assert.match(list,/not loaded/i);
});
await scenario("H3 outputs pinned ID",()=>{
    const s=base();
    s.rows.outputs=Array.from({length:112},(_,i)=>[[i+1],s.rows.outputs[0][1]]);
    deliver("snapshot",s);
    const list=run("page='outputs';sub='77';outputs()");
    assert.equal(list.match(/data-key="out\d+"/g).length,50);
    assert.match(list,/out77/);
    assert.doesNotMatch(list,/out78/);
});
await scenario("E4 E6 J10 timing and conclusion",()=>{
    assert.match(run("dur(604800)"),/7 d/);
    assert.match(run("dur(288)"),/4 min 48 s/);
    patch({rows:{attempts:[[[1],{conclusion:null}]]}});
    assert.match(run("id=1;tryPage()"),/not observed/i);
});
await scenario("E7 writer backoff is not report grace",()=>{
    assert.equal(run("attemptDeadline({completed_at:123,outcome:'failed'},'publish')"),undefined);
});
await scenario("G1 evaluation without output",()=>{
    const s=base();
    s.rows.releases.push([[2],{...s.rows.releases[0][1],version:"1.0.1"}]);
    s.rows.items.push([[2],{...s.rows.items[0][1],release_id:2,attempt_id:null}]);
    s.rows.prerequisite_selections=[[[1],{item_id:2,prerequisite:"a",producer_id:1,output_id:null}]];
    deliver("snapshot",s);
    assert.equal(run("releaseRelations(H('releases',1)).dependent.size"),0);
    patch({rows:{prerequisite_selections:[[[2],{item_id:2,prerequisite:"a",producer_id:1,output_id:1}]]}});
    assert.equal(run("releaseRelations(H('releases',1)).dependent.size"),1);
});
await scenario("G2 J5 catalog and crumb",()=>{
    const s=base();
    s.rows.targets[0][1].environment.distribution_label="Example OS";
    deliver("snapshot",s);
    assert.match(run("brief(H('targets',1))"),/Example OS/);
    assert.match(run("id=1;releasePage().split('pagehead')[0]"),/v1.0.0/);
});
await scenario("Catalog identities drive local marks independently of labels",()=>{
    const s=catalogSnapshot(source);
    s.rows.targets[0][1].environment.distribution_label="Example OS";
    s.rows.targets.at(-1)[1].environment.distribution_label="Debian";
    deliver("snapshot",s);
    const lists=[run("home()"),run("distributionIndex()"),run("matrix([H('releases',1)])")];
    for(const [name,[,color]] of Object.entries(catalog)){
        const mark=run("osIcon('"+name+"')");
        assert.ok(mark.includes(color),name);
        assert.doesNotMatch(mark,/https?:|<image/);
        for(const html of lists){
            assert.ok(html.includes(mark),name);
        }
        assert.ok(run("id='"+name+"';distributionPage()").includes(mark));
        assert.ok(run("sub='stable';distributionPage()").includes(mark));
        run("sub=undefined");
    }
    assert.match(run("osIcon('openwrt')"),/#002B49/);
    assert.ok(run("neighborhood(H('items',1))").includes(run("osIcon('debian')")));
    assert.match(run("osIcon('Debian')"),/#i-server/);
    assert.match(run("osIcon(undefined)"),/#i-server/);
    assert.ok(lists[1].includes(run("osIcon('debian')")+"<strong>Example OS</strong>"));
    if(directory){
        const actual=new Set(read("baseline").rows.targets.map(([,t])=>t.environment.distribution));
        assert.deepEqual(actual,new Set(Object.keys(catalog).filter(key=>key!=="constructor")));
    }
});
await scenario("Distribution browsing follows committed targets across replacement and resume",()=>{
    const s=catalogSnapshot(source);
    const root="https://mirror.invalid:8443/other/tree/next";
    const [key,target]=s.rows.targets.at(-1),env=target.environment;
    const directory="lab-2/free_port/v1.3";
    const change=(version,path)=>({version,rows:{targets:[[key,{environment:{...env,distribution_browse_path:path}}]]}});
    const show=()=>run("id='constructor';sub=undefined;distributionPage()").match(/<a class="textlink browseLink".*?<\/a>/g)?.join("")||"";
    const patchAt=delta=>deliver("patch",delta,"fixture:"+delta.version);
    const cold=structuredClone(s);
    cold.package_browse_root=root;
    cold.rows.targets.at(-1)[1].environment.distribution_browse_path=directory;
    cold.version=2;
    deliver("snapshot",cold);
    const initial=show();
    assert(initial.includes('href="'+root+'/'+directory+'"'));
    assert.equal((initial.match(/aria-label="Browse Other Linux packages"/g)||[]).length,1);
    assert.equal(run("sub='stable';distributionPage()").includes(root+'/'+directory),true);
    assert.equal(run("distributionIndex().includes('Browse Debian packages')"),false);

    s.package_browse_root=root;
    deliver("snapshot",s);
    assert.doesNotMatch(show(),/browseLink/);
    const add=change(2,directory);
    patchAt(add);
    assert.equal(show(),initial);
    patchAt(change(3,"next/path"));
    const updated=show();
    assert(updated.includes(root+"/next/path")&&!updated.includes(directory));
    deliver("snapshot",s);
    patchAt(add);
    patchAt(change(3,"next/path"));
    deliver("caught-up","fixture:3","fixture:3");
    assert.equal(show(),updated);
    patchAt({version:4,rows:{targets:[[key,{environment:env}]]}});
    assert.doesNotMatch(show(),/browseLink/);
    patchAt({version:5,rows:{targets:[[key,{environment:null}]]}});
    assert.doesNotMatch(show(),/Other Linux|browseLink/);
    assert.doesNotMatch(run("distributionIndex()"),/Other Linux/);
    patchAt({version:6,rows:{targets:[[key,cold.rows.targets.at(-1)[1]]]}});
    assert.equal(show(),initial);

    const extra={...env,distribution:"nova",distribution_label:null,distribution_browse_path:"alt/linux"};
    patchAt({version:7,rows:{targets:[[[82],{name:"new-target",environment:extra}]]}});
    assert.match(run("distributionIndex()"),/Browse nova packages/);
    patchAt({version:8,rows:{targets:[[[82],null]]}});
    assert.doesNotMatch(run("distributionIndex()"),/Browse nova packages/);

    const other=structuredClone(cold);
    for(const value of [undefined,"","http://mirror.invalid","https://mirror.invalid/../x","https://user@other.invalid"]){
        other.package_browse_root=value;
        deliver("snapshot",other);
        assert.doesNotMatch(show(),/browseLink/);
    }
    other.package_browse_root="https://separate.invalid/tree/release";
    deliver("snapshot",other);
    assert(show().includes(other.package_browse_root+'/'+directory));
    for(const path of ["","/a","a/","a//b","a/..","./a","a\\b","a\nb","a%2fb","?x","#x","z".repeat(256),42,null]){
        other.rows.targets.at(-1)[1].environment.distribution_browse_path=path;
        deliver("snapshot",other);
        assert.doesNotMatch(show(),/browseLink/);
    }
    assert.deepEqual(requests,[]);
});
await scenario("F1 F3 attention counts and location",()=>{
    assert.match(run("attention()"),/Open \d+ groups/);
    run("handle('all')");
    assert.match(context.location.hash,/attention\/0\/all/);
});
await scenario("C4 G1 wave attribution and pass",()=>{
    const s=base();
    s.rows.releases[0][1].admitted_by="webhook";
    deliver("snapshot",s);
    const view=run("id=2;wavePage()");
    assert.match(view,/Admission via webhook/);
    assert.doesNotMatch(view,/#unknown/);
    assert.match(run("id=1;buildPage()"),/Pass #3/);
});
await scenario("D1 D2 D3 foreign output and direct End",()=>{
    const s=base();
    const history=structuredClone(s);
    history.rows.frozen_bindings=[[[1,9201],{position:0}]];
    history.rows.outputs=[];
    history.rows.availability_changes=[[[91],{output_id:7,at:s.waves[2].at-1,available:true}]];
    history.rows.prerequisite_selections=[[[4],{item_id:1,bound_at:s.waves[2].at,prerequisite:"p",output_id:null}]];
    piece("/api/waves/2?representation=2",history);
    piece("/api/dispatch-changes",{keys:s.keys,rows:{}});
    run("id=2;page='wave';beginPlayback();playback.pos=playback.ticks.length-1");
    assert.match(run("playbackPage()"),/#9201/);
    assert(run("playback.ticks.every((t,i,ts)=>!i||t>ts[i-1])"));
});
function control(view,prefix) {
    const value=view.match(new RegExp('data-act="('+prefix+'[^"]*)"'));
    assert(value);
    return value[1].replaceAll("&amp;","&").replaceAll("&quot;",'"');
}

await scenario("A2 selected dispatch desire survives another operator",async ()=>{
    const act=control(run("shell()"),"dispatch");
    patch({rows:{dispatch_changes:[[[999],{paused:true}]]}});
    context.act=act;
    run("handle(act)");
    assert.equal(run("modal.payload.paused"),true);
    await run("send()");
    assert.deepEqual(requests,[["/api/dispatch-paused",'{"paused":true}']]);
});
await scenario("A2 A3 guarded repeat across unrelated updates",async ()=>{
    const s=base();
    const response={keys:s.keys,rows:{attempts:[s.rows.attempts[0]]},actions:["rebuild"],expected_canceled_event_id:71};
    let reply;
    context.network=(path,options)=>{
        requests.push([path,options.body]);
        return options.method==="POST"?Promise.resolve(Response.json({error:false,message:"ok"})):new Promise(resolve=>{reply=resolve;});
    };
    context.act=control(run("itemButtons(H('items',1))"),"rebuild:");
    const opening=run("handle(act)");
    patch({capacity:12});
    reply(Response.json(response));
    await opening;
    await settle();
    assert.equal(run("modal.payload.expected_canceled_event_id"),71);
    deliver("patch",{version:3,capacity:13},"fixture:3");
    await run("send()");
    assert.deepEqual(requests.map(r=>r[0]),["/api/builds/1","/api/rebuild"]);
    assert.deepEqual(JSON.parse(requests[1][1]),{item:run("itemKey(D,H('items',1))"),request:s.rows.documents[0][1].operation,attempt:1,expected_canceled_event_id:71});
});
await scenario("A2 changed writer cannot inherit identity",async ()=>{
    const s=base();
    piece("/api/publications/1",{keys:s.keys,rows:s.rows,actions:["retry"]});
    context.act=control(run("page='publication';id=1;ensurePage();publication()"),"pubretry:");
    patch({tries:[{...s.tries.at(-1),id:700,publication_id:1}],rows:{publications:[[[1],{status:"active"}]]}});
    await run("handle(act)");
    await run("send()");
    assert(!requests.some(r=>r[1]));
});
await scenario("A2 restore membership change requires another confirmation",async ()=>{
    const s=base();
    piece("/api/publications/1",{keys:s.keys,rows:s.rows,restore:{point_id:1,allowed:true}});
    context.act=control(run("page='point';id=1;ensurePage();pointPage()"),"restore:");
    await run("handle(act)");
    patch({rows:{outputs:[[[1],{effective:false}]]}});
    await run("send()");
    assert(!requests.some(r=>r[1]));
    assert.match(run("dialog.innerHTML"),/reinstate[^<]*1/i);
    await run("send()");
    assert.equal(requests.filter(r=>r[1]).length,1);
});
await scenario("A2 A3 state record changed during held confirmation",async ()=>{
    const s=base();
    s.failures={1:{attention:true}};
    s.actions={1:["acknowledge"]};
    deliver("snapshot",s);
    context.act=control(run("itemButtons(H('items',1))"),"ack:");
    await run("handle(act)");
    patch({rows:{item_state_changes:[[[900],{item_id:1,state:"failed",at:123}]]}});
    await run("send()");
    assert.equal(requests.filter(r=>r[1]).length,0);
    assert.match(run("$('.formerror').textContent"),/state record/i);
});

await scenario("B1 complete empty plan, key-only retirement and replacement",()=>{
    const s=base();
    s.tries=s.tries.map(t=>({...t,publishes:[]}));
    delete s.rows.publication_items;
    delete s.rows.publication_retirements;
    deliver("snapshot",s);
    assert.match(run("publicationFacts(H('publications',1)).label"),/empty plan/i);
    piece("/api/publications/1",{keys:s.keys,rows:{publications:s.rows.publications}});
    assert.match(run("hydrate('publications',1);publicationFacts(H('publications',1)).label"),/empty plan/i);
    patch({rows:{publication_retirements:[[[1,8],{}]]}});
    assert.match(run("publicationFacts(H('publications',1)).label"),/retirement only/i);
    deliver("patch",{version:3,rows:{publication_retirements:[[[1,8],null]]}},"fixture:3");
    run("mergeScope({keys:M.keys,rows:{publication_retirements:[[[1,8],{}]]}})");
    assert(!run("H('publication_retirements',1,8)"));
    deliver("snapshot",s);
    assert.match(run("publicationFacts(H('publications',1)).label"),/empty plan/i);
});
await scenario("A3 R10 remains attached through unrelated commits",async ()=>{
    let reply;
    context.network=path=>{
        requests.push(path);
        return new Promise(resolve=>{reply=resolve;});
    };
    const read=run("readHistory('dispatch-changes')");
    patch({capacity:12});
    reply(Response.json({keys:{dispatch_changes:["id"]},rows:{}}));
    await settle();
    assert.equal(run("readHistory('dispatch-changes')")===read,true);
    assert.equal(requests.length,1);
});
await scenario("A2 frozen bulk survives one skipped state",async ()=>{
    const pairs=[{item:"a/1.0.0/t1",state_change:17},{item:"b/1.0.0/t2",state_change:19}];
    context.pairs=pairs;
    run("selected=new Map([[1,pairs[0]],[2,pairs[1]]])");
    context.act=control(run("attention()"),"bulk:");
    run("handle(act)");
    patch({actions:{1:[]}});
    context.network=async (path,options)=>{
        requests.push([path,options.body]);
        return Response.json({error:false,acknowledged:1,skipped:[pairs[0]],message:""});
    };
    await run("send()");
    assert.deepEqual(JSON.parse(requests[0][1]),{items:pairs});
    assert.equal(run("commands[0].response.skipped[0].state_change"),17);
});
await scenario("B3 source settlement and rollback identity",()=>{
    assert.match(run("points()"),/Source .*Publication #1.*settled/);
    patch({rows:{publications:[[[1],{settled_at:null}]]}});
    assert.doesNotMatch(run("points()"),/settled/);
});
await scenario("C2 C3 shared work and recorded blocker",()=>{
    const s=base();
    s.rows.items.push([[8],{...s.rows.items[0][1],attempt_id:null,state:"enrolled",disposition:"blocked",reason:"needs package a"}]);
    s.rows.item_state_changes.push([[300],{item_id:8,blocker_id:1,at:1,state:"enrolled",disposition:"blocked"}]);
    s.failures={8:{attention:false}};
    Object.assign(s.waves[2],{running:true,items:[1,8]});
    s.waves[9]={...s.waves[2],id:9};
    deliver("snapshot",s);
    assert.match(run("wavesPage()"),/Distinct items<\/dt><dd>2/);
    assert.match(run("page='wave';id=2;wavePage()"),/1 blocked.*needs package a.*#build\/1/);
});

await scenario("J4 J5 consistent parent and version",()=>{
    assert.match(run("page='release';id=1;releasePage()"),/#repositories.*#repo\/1.*v1.0.0/);
    assert.match(run("page='try';tryPage()"),/#slots.*Executions/);
    assert.match(run("page='try';id=6;tryPage()"),/#slots.*Executions/);
});
await scenario("J6 J7 J8 execution naming and ordinals",()=>{
    assert.match(run("slotsPage()"),/<h1>Executions/);
    assert.match(run("tryRow(H('attempts',1))"),/Try #1 · build try 1 · operation attempt 1/);
    assert.doesNotMatch(run("id=2;wavePage()"),/Starting event|#unknown/);
});
await scenario("J9 point noun and restore verb",()=>{
    assert.match(run("page='point';id=1;pointPage()"),/Restore feed/);
});
await scenario("J12 destination on bar and count",()=>{
    const view=run("repositoryProgress()");
    assert.match(view,/aria-label="Open repository /);
    assert.match(view,/aria-label="Open release /);
});
await scenario("J13 J15 unchanged primary routes and inspector",()=>{
    for(const name of ["home","repositories","distributions","waves","slots","publications","attention","controls"]) {
        assert(run("navPanel()").includes('href="#'+name+'"'));
    }
    assert(run("inspector(H('items',1))").includes("Open build"));
});
await scenario("K2-K6 diagnostics through Controls",()=>{
    assert.doesNotMatch(run("foot()"),/SSE |#connection|#gaps|#reads/);
    const controls=run("page='controls';settings()");
    for(const name of ["connection","reads","gaps"]) {
        assert(controls.includes('href="#'+name+'"'));
    }
    assert.match(run("connection()"),/View rows/);
});
await scenario("E4 missing conclusion column",()=>{
    const s=base();
    delete s.rows.attempts[0][1].conclusion;
    deliver("snapshot",s);
    assert.match(run("id=1;tryPage()"),/conclusion<\/dt><dd>not loaded/i);
});
await scenario("E7 one phase per claimed attempt",()=>{
    patch({rows:{attempts:[[[1],{settled:false,run_state:"claimed",completed_at:null,outcome:null,reason:""}]]}});
    const content=run("tryRow(H('attempts',1))");
    assert.match(content,/Executing/);
    assert.doesNotMatch(content,/awaiting report/i);
});
await scenario("A2 stale action and cancellation guard",async ()=>{
    const s=base(),d={keys:s.keys,rows:{attempts:[s.rows.attempts[0]]},actions:["rebuild"],expected_canceled_event_id:71};
    piece("/api/builds/1",d);
    context.act=control(run("page='build';id=1;ensurePage();itemButtons(H('items',1))"),"rebuild:");
    await run("handle(act)");
    patch({waves:{71:{...s.waves[2],id:71,repeated_attempt_id:1,dispatch:"canceled"}}});
    piece("/api/builds/1",{...d,expected_canceled_event_id:72});
    await run("send()");
    assert.equal(requests.filter(r=>r[1]).length,0);
    assert.match(run("$('.formerror').textContent"),/canceled intent/i);
});

await scenario("R5 rejects an R4 directory atomically",()=>{
    for(const broken of ["directory","keys"]){
        const s=base();
        if(broken==="directory"){s.publication_ids.push(100);}else{delete s.keys.publication_items;delete s.rows.publication_items;}
        context.incomplete=s;
        assert.throws(()=>run("install('snapshot',incomplete,'fixture:1')"),/Incomplete publication/);
        assert.equal(run("client.m===M&&M.publication_ids.length===1"),true);
    }
});
await scenario("Run destinations use the configured web base and exact decimal ID",()=>{
    const s=base();
    s.workflow_repository="owner/project+test";
    s.github_web_base="https://github.example.org:8443/hosted";
    for(const [,a] of s.rows.attempts){a.run_id="18446744073709551614";}
    deliver("snapshot",s);
    piece("/api/publications/1",{keys:s.keys,rows:s.rows});
    for(const code of ["id=1;tryPage()","id=1;buildPage()","id=1;publication()","inspector(H('items',1))"]){
        assert.match(run(code),/href="https:\/\/github.example.org:8443\/hosted\/owner\/project%2Btest\/actions\/runs\/18446744073709551614"/);
    }
    for(const run_id of [9007199254740992,"01","-1","0","4x","1e4","../5","18446744073709551616"]){
        context.bad=run_id;
        assert.doesNotMatch(run("runLink({run_id:bad})"),/href/);
    }
    for(const repo of ["one","three/part/name","owner/..","/project","owner/space here","owner/\\path"]){
        context.bad=repo;
        assert.doesNotMatch(run("M.workflow_repository=bad;runLink({run_id:42})"),/href/);
    }
    run("M.workflow_repository='group/workflows'");
    for(const base of ["http://untrusted.invalid","https://user@unsafe.invalid","https://127.0.0.1",
                       "https://a.0x7f","https://0x7f.0x1","https://-bad.invalid","https://host.invalid:0",
                       "https://host.invalid:65536","https://host.invalid/./x","https://host.invalid/a/..",
                       "https://host.invalid/a//b","https://host.invalid/%2f","https://host.invalid/?x",
                       "https://host.invalid/#x","https://host.invalid/\\","https://host.invalid/a b"]){
        context.bad=base;
        assert.equal(run("M.github_web_base=bad;runLink({run_id:42})"),"<code>42</code>");
    }
    assert.equal(run("M.github_web_base='https://good.invalid';runLink({job_id:42})"),"not observed");
    assert.doesNotMatch(run("delete M.github_web_base;runLink({run_id:'1'})"),/href/);
    assert.deepEqual(requests,[]);
});

if(directory) {
    const snapshot={...base(),...read("baseline"),generated_at:1797848640};
    await scenario("F2 F4 J11 exact target with independent retry offers",()=>{
        deliver("snapshot",snapshot);
        const view=run("page='attention';problemMode='open';attention()");
        assert.equal(view.match(/5 open records on this target/g)?.length,5);
        const offers=view.match(/data-act="retry:[^"]+"[^>]*>/g);
        assert.equal(offers?.length,5);
        assert(offers.every(tag=>!tag.includes("aria-disabled")));
        assert.equal(view.match(/>Retry<\/button>/g)?.length,5);
        assert.match(view,/sid riscv64/);
        assert.doesNotMatch(view,/timed out|timeout cause/i);
        assert.equal(requests.length,0);
    });
    for (const key of [26,33,35,39,"39-extended"]) {
        const n=parseInt(key);
        await scenario("D1 B2 replay "+key,()=>{
            const s=structuredClone(snapshot),w=s.waves[n];
            if (n===39) {
                w.running=false;
                w.settled_at=null;
            }
            const dispatch=read("dispatch-changes");
            if(key==="39-extended") {
                w.last+=3;
                for(let offset=0;offset<3;offset++) {
                    (dispatch.rows.dispatch_changes??=[]).push([[10000+offset],{changed_at:w.last-offset,paused:offset===1}]);
                }
            }
            deliver("snapshot",s);
            piece("/api/waves/"+n+"?representation=2",read("waves"+n));
            piece("/api/dispatch-changes",dispatch);
            run("id="+n+";page='wave';beginPlayback()");
            const steps=run("playback.ticks.length");
            console.log({n,steps,states:run("countStages(waveProgress(M.waves[id]).states)")});
            assert.equal(steps,({26:146,33:83,35:44,39:56,"39-extended":59})[key]);
            for(let pos=steps-1;pos>=0;--pos) {
                run("playback.pos="+pos);
                const view=run("playbackPage()");
                assert(view.includes((pos+1)+" / "+steps+" moments"));
                assert(view.includes('value="'+pos+'"'));
                assert.equal((view.match(/class="trackrow"/g)||[]).length,(view.match(/data-key="ra\d+"/g)||[]).length);
            }
        });
    }
    for(const [n,pattern] of [[1,/Not recorded/],[100,/Try #/],[520,/Rejected entries<\/dt><dd>0/],[528,/retirement.only/i]]) {
        await scenario("B1 detail "+n,()=>{
            const s=structuredClone(snapshot);
            const detail=read("publications"+n);
            if(n===100) {
                s.rows.attempts=s.rows.attempts.filter(([[a]])=>a!==detail.rows.publication_items[0][1].attempt_id);
            }
            deliver("snapshot",s);
            piece("/api/publications/"+n,detail);
            const html=run("page='publication';id="+n+";ensurePage();bind();publication()");
            assert.match(html,pattern);
            if(n===1||n===100){
                assert.equal(html.split("Not recorded").length-1,n===1?3:24);
                assert.match(html,/Rejected entries<\/dt><dd>Unknown/);
            }
        });
    }
    for(const n of [3087,2293]) {
        await scenario("E2 E3 E5 execution "+n,()=>{
            deliver("snapshot",snapshot);
            piece("/api/tries/"+n,read("tries"+n));
            const view=run("page='try';id="+n+";ensurePage();bind();tryPage()");
            assert.match(view,n===3087?/GitHub failed · no accepted report/:/6 h/);
            assert.match(view,n===3087?/#try\/3088/:/cancelled/);
            assert.match(view,/core-ci observation/i);
        });
    }
}
const graph=(paths,active,size)=>dependencySnapshot(source,paths,active,size);
const loadGraph=(...args)=>deliver("snapshot",graph(...args));
const change=(rows,meta={})=>{
    const version=run("M.version")+1;
    deliver("patch",{version,rows,...meta},"fixture:"+version);
};
const causes=n=>run("[...dependencies().get("+n+").causes.values()].map(s=>[s.source.i.id,s.depth]).join('|')");
const fail=n=>change({items:[[[n],{state:"failed",reason:"compile error"}]]});

await scenario("Bucket ownership follows merges, grouping mutations and stream replacement",()=>{
    assert.equal(run(`(()=>{
        const keys={frozen_bindings:['request_id','output_id']},d=blank(keys),table=d.frozen_bindings;
        const change=(pair,c)=>merge(d,keys,'frozen_bindings',pair,c);
        change([100,300],{position:0});
        const old=planRows(table,100,'request_id');
        change([100,300],null);
        change([200,400],{position:1});
        const following=planRows(table,1,'position');
        change([200,400],{position:2});
        return old[0].output_id===300&&planRows(table,100,'request_id').length===0&&
            planRows(table,'200','request_id')[0].output_id===400&&following[0].position===1&&
            planRows(table,1,'position').length===0&&planRows(table,2,'position')[0].request_id===200
    })()`),true);
    loadGraph();
    const bucket=run("planRows(D.items,2,'release_id')");
    const original=run("dependencies()");
    assert.equal(run("receive('event: patch\\nid: fixture:2\\ndata: '+json({version:2,rows:{items:[[[2],{release_id:3}]],publication_items:[[[1],null]]}})+'\\n\\n')"),false);
    assert.equal(run("planRows(D.items,2,'release_id')"),bucket);
    run("transport='live'");
    assert.equal(run("dependencies()"),original);
    change({items:[[[2],{release_id:3}]]});
    assert.equal(bucket[0].release_id,2);
    assert.equal(run("planRows(D.items,2,'release_id').length"),0);
    assert.equal(run("planRows(D.items,3,'release_id').length"),2);
    assert.equal(run("planRows(D.items,788,'scope_id').length"),0);
    assert(run("mergeScope({keys:M.keys,rows:{items:[[[2],{scope_id:788,release_id:1}]]}})"));
    assert.equal(run("planRows(D.items,788,'scope_id')[0].release_id"),3);
    loadGraph();
    assert.equal(run("planRows(D.items,788,'scope_id').length"),0);
});

await scenario("Only meaningful attempt changes rebuild dependencies, lazy Overview and visible matrices",()=>{
    loadGraph();
    run("picked=0;home()");
    assert.equal(run("!!dependencyView"),false);
    assert.match(run("matrix([H('releases',2)])"),/Potential rebuilds 1/);
    const original=run("dependencies()"),old=run("H('attempts',5)");
    change({attempts:[[[5],{poll_at:123817}]]});
    assert.equal(run("H('attempts',5).poll_at"),123817);
    assert.notEqual(run("H('attempts',5)"),old);
    assert.equal(run("dependencies()"),original);
    change({attempts:[[[5],{poll_at:123818,run_state:"failed"}]]});
    assert.equal(causes(2),"");
    for(const delta of [
        {attempts:[[[5],{document_id:1}]]},{attempts:[[[5],{cancel_requested:true}]]},
        {attempts:[[[5],null]]},{attempts:[[[5],{poll_at:1}]]},
        {outputs:[[[1],{effective:false}]]},{edges:[[[2,1],null]]},
        {frozen_bindings:[[[2,1],null]]},{prerequisite_selections:[[[1],null]]},
        {retention_marks:[[[1],{publication_id:1}]]},{disabled_rebuilds:[[[2,1],{}]]}
    ]){
        const before=run("dependencies()");
        change(delta);
        assert.notEqual(run("dependencies()"),before,JSON.stringify(delta));
    }
    const before=run("dependencies()");
    change({},{waves:{1:null}});
    assert.notEqual(run("dependencies()"),before);
    loadGraph();
    assert.equal(causes(3),"1,2");
    assert.deepEqual(requests,[]);
});

await scenario("Each reciprocal direction retains its own output, revision and gate",()=>{
    loadGraph([[1,2],[2,1]],[]);
    change({disabled_rebuilds:[[[1,2],{}]] ,requests:[[[2],{revision:8}]]});
    for(const html of ["neighborhood(H('items',1))","inspector(H('items',1))"]){
        const body=run(html);
        assert.equal(body.split('href="#build/2"').length-1,1);
        assert.match(body,/Input → #1 · Declared · Selected output #2 · Bound r8 · Propagation disabled/);
        assert.match(body,/#1 → Consumer · Declared · Selected output #1 · Bound r1 · Compatible · Propagation enabled/);
    }
    const card=run("id=1;releasePage()");
    assert.match(card,/Selected output #2 · Bound r8 · Propagation disabled/);
    assert.match(card,/Selected output #1 · Bound r1 · Compatible/);
    assert.deepEqual(requests,[]);
});

await scenario("Live graph removes failed causes and never changes committed state or progress",()=>{
    loadGraph();
    assert.equal(causes(2),"1,1");
    assert.equal(causes(3),"1,2");
    const states="countState([H('items',2),H('items',3)])";
    const progress=run(states);
    assert.match(progress,/2 published .*100%/);
    assert.doesNotMatch(run("mix([H('items',2),H('items',2)])"),/Potential rebuild/);
    assert.match(run("neighborhood(H('items',3))"),/via Bravo v1.0.2/);
    assert.match(run("neighborhood(H('items',2))"),/Bound r1/);
    assert.match(run("inspector(H('items',1))"),/Potential rebuilds · 2/);
    assert.match(run("page='release';id=1;releasePage()"),/Dependent releases.*1 selected · 1 bound.*Potential rebuilds · 2/s);
    const old=run("dependencies()");
    change({},{capacity:99});
    assert.equal(run("dependencies()"),old);
    fail(1);
    assert.equal(causes(2)+causes(3),"");
    assert.equal(run(states),progress);
    assert.equal(run("stage(H('items',1))"),"Failed");
    assert.doesNotMatch(run("matrix([H('releases',2)])"),/refresh-cw|Potential rebuild/);
    const retry={...run("byTry[5]"),id:9,number:2};
    change({attempts:[[[9],{document_id:5,run_state:"dispatched"}]],items:[[[1],{state:"processing",attempt_id:9}]]},{tries:[retry]});
    assert.equal(causes(3),"1,2");
    change({attempts:[[[9],{run_state:"superseded"}]]});
    assert.equal(causes(2),"");
    assert.deepEqual(requests,[]);
});

await scenario("Multiple sources, shortest surviving routes, diamond, cycle and failed intermediate",()=>{
    loadGraph([[1,2],[2,3],[4,3]],[1,4]);
    assert.equal(causes(3),"4,1|1,2");
    fail(1);
    assert.equal(causes(2),"");
    assert.equal(causes(3),"4,1");
    assert.doesNotMatch(run("forecast(H('items',3))"),/Alpha|Bravo/);
    fail(4);
    assert.equal(causes(3),"");

    loadGraph([[1,2],[1,4],[2,3],[4,3],[3,2],[1,3]]);
    assert.equal(causes(3),"1,1");
    assert.equal(run("dependencies().get(1).affected.length"),3);
    change({edges:[[[3,1],null]]});
    assert.equal(causes(3),"1,2");
    assert.equal(run("dependencies().get(3).causes.values().next().value.parents.size"),2);
    const diamond=run("neighborhood(H('items',1))");
    assert.equal(diamond.split('href="#build/3"').length-1,1);
    assert.match(diamond,/#2 #4 → #3/);
    fail(2);
    assert.match(run("forecast(H('items',3))"),/via Extra/);
    change({disabled_rebuilds:[[[3,4],{}]]});
    assert.equal(causes(3),"");
    assert.match(run("neighborhood(H('items',3))"),/Propagation disabled/);
    assert.equal(run("stage(H('items',2))"),"Failed");
    change({items:[[[2],{state:"enrolled",disposition:"blocked"}]]});
    assert.equal(run("stage(H('items',2))"),"Blocked");
    assert.equal(causes(2),"");
    assert.deepEqual(requests,[]);
});

await scenario("Graph evidence gates, same-target isolation, exact identities and recipient ranking",()=>{
    for(const rows of [
        {repositories:[[[1],{propagation_paused:true}]]},
        {disabled_rebuilds:[[[2,1],{}]]},
        {outputs:[[[2],{effective:false}]]},
        {retention_marks:[[[2],{publication_id:7}]]},
        {items:[[[2],{target_id:2}]]},
        {frozen_bindings:[[[2,1],null]]},
        {outputs:[[[2],null]]},
        {requests:[[[2],null]]},
        {items:[[[2],{state:"enrolled",disposition:"queued"}]]},
        {releases:[[[1],{check_number:3}]]},
        {releases:[[[2],{check_number:7}]]},
        {attempts:[[[5],{cancel_requested:true}]]},
        {requests:[[[5],{family:"apk",registered:false}]]},
        {requests:[[[5],{revision:1}]]}
    ]){
        loadGraph();
        change(rows);
        assert.equal(causes(2)+causes(3),"",JSON.stringify(rows));
    }
    loadGraph();
    change({releases:[[[4],{package_id:2,version:"4.0.0",check_number:7}]],requests:[[[4],{revision:99}]]});
    assert.equal(causes(2),"1,1");
    change({releases:[[[4],{check_number:0}]]});
    assert.equal(causes(2),"","a newer published recipient need not depend on Alpha");
    assert.match(run("neighborhood(H('items',2))"),/Outside current recipient/);
    change({retention_marks:[[[4],{publication_id:9}]]});
    assert.equal(causes(2),"1,1");
    change({releases:[[[4],{package_id:1}]],retention_marks:[[[4],null]],edges:[[[2,4],{}]]});
    assert.equal(causes(2),"","a newer available provider would keep its precedence");
    change({releases:[[[4],{check_number:7}]]});
    assert.equal(causes(2),"1,1","a legacy published Check cannot outrank the Stable provider");
    assert.match(run("neighborhood(H('items',2))"),/Check excluded/);
    change({frozen_bindings:[[[2,1],null],[[2,4],{position:0}]]});
    assert.equal(causes(2),"1,1","a Stable replacement can change the former Check binding");
    assert.match(run("neighborhood(H('items',2))"),/Bound r99 · Check excluded/);
    change({releases:[[[4],{check_number:0}]],frozen_bindings:[[[2,4],null],[[2,1],{position:0}]]});
    change({edges:[[[2,4],null]],prerequisite_selections:[[["9007199254740993"],{item_id:2,prerequisite:"Alpha",output_id:4,producer_id:4}]]});
    assert.equal(causes(2),"");
    change({prerequisite_selections:[[["9007199254740994"],{item_id:2,prerequisite:"Alpha",output_id:null,producer_id:null}]]});
    assert.equal(causes(2),"1,1");
    assert.equal(run("releaseRelations(H('releases',2)).depending.get(1).filter(([,e])=>e.selected).length"),0);
    assert.equal(run("releaseRelations(H('releases',2)).dependent.get(3).filter(([,e])=>e.selected).length"),1);
    change({releases:[[[2],{check_number:1}]]});
    assert.match(run("neighborhood(H('items',2))"),/Bound r1.*Initial Check only/);
    assert.equal(causes(3),"");
    assert.deepEqual(requests,[]);
});

await scenario("Publication handoff, exhaustion, rejection, enrollment and connection boundaries",()=>{
    loadGraph();
    change({items:[[[1],{state:"built"}]],attempts:[[[5],{run_state:"completed",outcome:"built"}]]});
    assert.equal(causes(3),"1,2");
    change({attempts:[[[5],{retry_at:200}]]});
    assert.equal(causes(3),"1,2","temporary writer delay preserves build authority");
    change({items:[[[1],{disposition:"publication failed"}]]});
    assert.equal(causes(3),"");
    assert.equal(run("stage(H('items',1))"),"Failed");
    change({items:[[[1],{state:"failed",disposition:""}]],publications:[[[1],{status:"published"}]],
        publication_items:[[[1,0],{attempt_id:5,result:"rejected"}]]},{publication_ids:[1]});
    assert.equal(causes(2),"");
    assert.equal(run("stage(H('items',1))"),"Rejected");
    for(const changed of [true,false]){
        loadGraph();
        change({items:[[[1],{state:"published"}]],attempts:[[[5],{run_state:"completed",outcome:"built"}]],
            outputs:[[[5],{effective:true,request_id:5,artifact_attempt_id:5}]],prerequisite_selections:changed?
                [[[3],{item_id:2,prerequisite:"Alpha",producer_id:1,output_id:5}]]:[]});
        assert.equal(causes(2)+causes(3),"");
        assert.doesNotMatch(run("neighborhood(H('items',2))"),/Rebuild triggered|Potential rebuild/);
    }
    loadGraph();
    change({items:[[[2],{state:"enrolled",disposition:"queued",pending_event_id:1}]]});
    fail(1);
    assert.equal(run("stage(H('items',2))"),"Queued");
    loadGraph();
    change({},{waves:{1:{...run("M.waves[1]"),dispatch:"canceled"}}});
    assert.equal(causes(3),"");
    loadGraph();
    run("transport='reconnecting'");
    assert.equal(causes(3),"");
    deliver("caught-up","fixture:1","fixture:1");
    assert.equal(causes(3),"1,2");
    run("playback={}");
    assert.equal(causes(2),"");
    run("playback=null");
    loadGraph();
    change({frozen_bindings:[[[2,1],null]]});
    assert.match(run("neighborhood(H('items',2))"),/Unknown input or output/);
    loadGraph();
    change({},{dependencies:[[3,2]]});
    assert.match(run("neighborhood(H('items',2))"),/Permission unknown/);
    assert.equal(causes(2),"");
    loadGraph([],[]);
    assert.equal(causes(2),"");
    assert.deepEqual(requests,[]);
});

assert.deepEqual(failures,[]);
