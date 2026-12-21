// Exercise the actual reader functions in Node with no credentials or external network.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createServer} from "node:http";
import {once} from "node:events";
import {context,run,deliver} from "./reader.mjs";

const tables="attempts documents requests publications publication_items state_acknowledgements item_state_changes items releases packages targets repositories dispatch_changes".split(" ");
const keys=Object.fromEntries(tables.map(t=>[t,["id"]]));
keys.disabled_rebuilds=["consumer_id","provider_id"];
keys.publication_items=["publication_id","position"];
keys.publication_retirements=["publication_id","output_id"];

function outcomes() {
    return JSON.parse(run("json(M.tries.slice(0,2).map(t=>H('attempts',t.id)?.outcome))"));
}

async function loadPiece(id) {
    const result=run("readHistory('waves',"+id+")");
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(result.status,200);
    assert(run("hydrate('waves',"+id+")"));
}

const start=1_800_000_000;
const restore=(id,link,actor)=>({kind:"restore",id,restore_id:link,running:false,started_by:actor});
const control={id:31,kind:"admission",running:true,state_changes:[5],attempts:[1,2]};
const rows={attempts:[[[1],{outcome:"failed",conclusion:"cancelled"}]],publications:[[[74],{status:"active"}]],
    disabled_rebuilds:[[[11,12],{}]],dispatch_changes:[[[41],{paused:true,changed_by:"restore",restore_id:212}]]};
const summary={run:"r",discovery_ready:true,version:1,keys,rows,generated_at:start,actions:{9:["retry"]},failures:{9:{attention:true,superseded_by:""}},
    tries:[],publication_ids:[74],waves:{31:control,85:restore(85,211,"A"),87:restore(87,212,"B")},output_waves:{},last_build_seconds:{}};
for (const size of [10,10000]) {
    const tries=Array.from({length:size},(_,i)=>({id:i+1,kind:"build",number:i+1,waves:[31]}));
    const baseline={...summary,tries,waves:{...summary.waves,...Object.fromEntries(tries.map(t=>[100+t.id,{id:100+t.id,running:false}]))}};
    const piece={keys,rows:{attempts:[[[2],{outcome:"built"}]],publications:[[[74],{status:"failed"}]]}};
    let requests=0;
    context.network=async url=>{
        assert.equal(url,"/api/waves/31?representation=2");
        ++requests;
        return Response.json(piece);
    };
    const t=performance.now(), memory=process.memoryUsage().heapUsed;
    deliver("snapshot",baseline);
    assert.equal(run("initiatingActor(last(R('dispatch_changes')))"),"restore · B");
    assert.equal(run("initiatingActor({changed_by:'restore',restore_id:211})"),"restore · A");
    assert.equal(run("initiatingActor({changed_by:'restore'})"),"restore · operator unknown");
    assert.equal(run("initiatingActor({changed_by:'restore',restore_id:213})"),"restore · operator unknown");
    assert.equal(requests,0);
    assert.deepEqual(outcomes(),["failed",null]);
    assert.equal(run("publicationIndex()[0].status"),"active");
    const final={id:31,kind:"admission",running:false,settled_at:start+1};
    const delta={version:2,generated_at:start+1,waves:{31:final},tries:[tries[0]],publication_ids:[74],
        actions:{9:[]},failures:{9:null},current_publication:null,retained_points:[],
        rows:{attempts:[[[1],{conclusion:null}]],publications:[[[74],{status:"published"}]],disabled_rebuilds:[[[11,12],null]]}};
    deliver("patch",delta,"r:2");
    assert.equal(run("M.tries.length"),size);
    assert.equal(run("M.publication_ids.length"),1);
    assert(run("!('state_changes' in M.waves[31]) && !M.actions[9].length && !M.failures[9]"));
    await Promise.all([loadPiece(31),loadPiece(31)]);
    assert.deepEqual(outcomes(),["failed","built"]);
    assert.equal(run("publicationIndex()[0].status"),"published");
    await loadPiece(31);
    assert.equal(requests,1);
    run("mergeScope({keys:M.keys,rows:{attempts:[[[1],{conclusion:'late'}]],disabled_rebuilds:[[[11,12],{}]]}})");
    assert(run("!D.disabled_rebuilds.size && H('attempts',1).conclusion===null"));
    assert.equal(run("H('attempts',1).outcome"),"failed");
    deliver("snapshot",{...baseline,version:2,waves:{...baseline.waves,31:final},rows:{...rows,...delta.rows,
        attempts:[[[1],{outcome:"failed",conclusion:null}],[[2],{outcome:"built"}]],disabled_rebuilds:[]},actions:{},failures:{}});
    assert.deepEqual(outcomes(),["failed","built"]);
    assert.equal(run("publicationIndex()[0].status"),"published");
    console.log({size,requests,detailBytes:Buffer.byteLength(JSON.stringify(piece)),elapsedMs:performance.now()-t,
        heapDelta:process.memoryUsage().heapUsed-memory});

}
// Apply the recorded HTTP stream and compare the resumed suffix independently.
const examples=name=>readFileSync(new URL("../../docs/dashboard-api/"+name,import.meta.url),"utf8");
// A publication GET can see a commit before its attempt reaches this subscriber.
const {after:writer}=JSON.parse(examples("writer.json"));
const arriving=writer.tries.pop();
const ahead=writer.rows.attempts.filter(([[id]])=>id===arriving.id);
assert.equal(ahead.length,1);
writer.rows.attempts=writer.rows.attempts.filter(([[id]])=>id!==arriving.id);
deliver("snapshot",writer);
context.writerDetail={keys:writer.keys,rows:{attempts:ahead}};
const original=run("writerLog(H('publications',1))");
assert.equal(run("mergeScope(writerDetail)"),false);
assert.equal(run("writerLog(H('publications',1))"),original);
deliver("patch",{version:writer.version+1,generated_at:writer.generated_at,tries:[arriving],rows:{}},writer.run+":"+(writer.version+1));
assert(run("mergeScope(writerDetail)"));
assert(run("writerLog(H('publications',1))").includes('data-key="try'+arriving.id+'"'));

const frames=name=>examples(name+".sse").trim().split("\n\n").map(frame=>{
    const row=Object.fromEntries(frame.split("\n").map(line=>[line.slice(0,line.indexOf(":")),line.slice(line.indexOf(":")+2)]));
    return {type:row.event,data:row.data,lastEventId:row.id};
});
function install(frame) {
    deliver(frame.type,JSON.parse(frame.data),frame.lastEventId);
}
const live=frames("live");
for (const frame of live) {
    install(frame);
    if (frame.lastEventId==="r1:9") {
        assert(run("M.waves[2].held===0 && M.waves[2].running && capacityNow().length===1"));
    } else if (frame.lastEventId==="r1:13") {
        assert(run("!('state_changes' in M.waves[2]) && M.failures[1].attention"));
    }
}
assert(run("M.version===18 && M.timing_seconds.batch===37 && !M.actions[1].length && !M.failures[1]"));
const current="JSON.stringify([M.waves,M.tries,M.actions,M.failures,[...D.attempts]])";
const continuous=run(current);
install(live[0]);
for (const frame of frames("resume")) {
    install(frame);
}
assert.equal(run(current),continuous);
let finish;
context.network=()=>new Promise(resolve=>{finish=resolve;});
const late=loadPiece(2);
install({type:"patch",lastEventId:"r1:19",data:JSON.stringify({version:19,rows:{attempts:[[[1],{conclusion:null}]]}})});
const historical=JSON.parse(examples("build.json")).reads["/api/waves/2?representation=2"].response;
finish(Response.json(historical));
await late;
assert(run("H('attempts',1).conclusion===null"));
const postTargets=Object.fromEntries(["settings","build","terminal","restore"].flatMap(file=>
    JSON.parse(examples(file+".json")).commands.filter(c=>c.status===200 && !c.body.expected_canceled_event_id)
        .map(c=>[c.path.slice(5),JSON.stringify(c.body)])));

const first="9007199254740992", second="9007199254740993";
const numeric='{"wave":'+first+',"state_change":'+second+',"expected_sequence":'+first+',"expected_canceled_event_id":'+second+'}';
context.source=numeric;
assert.equal(run("json(parseWire(source))"),numeric);
assert(run("idValue('"+second+"')===parseWire(source).state_change && idValue('"+first+"')!==idValue('"+second+"')"));

// Count requests at the receiving loopback socket even when no response reaches submit.
let status, posts=[];
const server=createServer((req,res)=>{
    let body="";
    req.on("data",chunk=>{body+=chunk;});
    req.on("end",()=>{
        posts.push([req.url,body]);
        if (status==="lost") { req.socket.destroy(); }
        else if (status==="timeout") { setTimeout(()=>res.end("{}"),200); }
        else { res.writeHead(status,{Location:"/unintended"}); res.end('{"message":"fixture"}'); }
    });
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
context.network=(path,init)=>fetch("http://127.0.0.1:"+server.address().port+path,{...init,signal:AbortSignal.timeout(100)});
try {
    for (const key of ["acknowledge","wave-dispatch","retry","rebuild","restore","dispatch-paused","automatic-rebuild","downstream-rebuilds","admit-tag","reconcile"]) {
        const wire=key==="acknowledge" ? '{"item":"pkg/1.0.0/t","state_change":'+second+'}' :
            key==="wave-dispatch" ? '{"wave":'+first+',"dispatch":"paused","expected_sequence":'+second+'}' : postTargets[key];
        assert(wire);
        context.source=wire;
        for (status of [200,"lost","timeout",400,404,409,401,403,307,308,503]) {
            const before=posts.length;
            context.operation=key;
            await run(`(()=>{
                const payload=parseWire(source);
                $('#repository').value=payload.repo;
                $('#tag').value=payload.tag;
                modal={name:operation,payload};

                return send();
            })()`);
            install(live[0]);
            for (const change of live.slice(1)) { install(change); }
            install(live.at(-1));
            assert.deepEqual(posts.slice(before),[["/api/"+key,wire]]);
        }
    }
    const sent=posts.length;
    run("handle('wave:paused:'+(M.waves[2].sequence??0)+':2')");
    deliver("patch",{version:19,waves:{2:{...run("M.waves[2]"),running:false}}},"r1:19");
    await run("send()");
    assert.match(run("$('.formerror').textContent"),/wave is closed/);
    assert.equal(posts.length,sent);
    console.log({posts:posts.length,acknowledgments:posts.filter(([p])=>p==="/api/acknowledge").length,automaticResends:0});
} finally { server.close(); }

await import("./operator.mjs");
