// The scheduler supplies owner directories, rows and actual outcomes. Keep the
// projection immediately before each transition separate from the next snapshot.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {deliver,run} from "./reader.mjs";

const cases=JSON.parse(execFileSync(process.argv[2],["--forecast"],{maxBuffer:16*1024*1024}));
const expected={
    chain:[2,3],poll:[2,3],long:[2,3,4,5,6,7,8,9,10],checks:[2],version:[2],older:[3],targets:[3],
    pair:[],provider:[],diamond:[2,3,4],failed:[2,3],unequal:[2,3,4,5],shared:[2,3]
};
const snapshot=s=>deliver("snapshot",s);
const ids=items=>Array.from(items,x=>x.i.id).sort((a,b)=>a-b);
const sorted=items=>[...new Set(items)].sort((a,b)=>a-b);
const events=[];
for(const [name,recipients] of Object.entries(expected)){
    const [first,...rest]=cases[name];
    snapshot(first);
    const initial=run("dependencies()");
    const potential=sorted([...initial.values()].filter(n=>n.causes.size).map(n=>n.i.id));
    assert.deepEqual(potential,name==="failed"?[2,3,4]:recipients,name);
    if(name==="shared"){assert.deepEqual(ids(initial.get(3).causes.keys()),[1,4]);}
    if(name==="unequal"){assert.equal(initial.get(5).causes.get(initial.get(1)).depth,2);}
    if(name==="checks"){
        assert.equal(initial.get(3).r.check_number,1);
        assert.equal(initial.get(4).i.state,"passed");
    }
    const started=[];
    for(const next of rest){
        const before=run("dependencies()");
        const last=run("M.tries.at(-1).id");
        const saved=new Map();
        for(const n of before.values()){
            if(n.i.state==="built"){
                saved.set(n.i.id,ids(n.affected.filter(c=>c.causes.get(n).depth===1)));
            }
        }
        snapshot(next);
        const after=run("dependencies()");
        const builds=next.tries.filter(t=>t.id>last&&t.item_id);
        for(const [id,predicted] of saved){
            const source=before.get(id);
            if(after.get(id).i.state==="published"){
                const actual=builds.map(t=>t.item_id);
                const delayed=(name==="diamond"||name==="unequal")&&id===2;
                const conflict=name==="failed"&&id===3;
                if(delayed||conflict){
                    assert.deepEqual(predicted,[name==="unequal"?5:4]);
                    assert.deepEqual(actual,[]);
                }else{
                    assert.deepEqual(actual,predicted,name+" immediate "+id);
                }
                events.push({name,source:id,target:source.i.target_id,attempt:source.i.attempt_id,predicted,actual,
                    decision:delayed?"pending join":conflict?"failed sibling":"direct"});
            }
        }
        for(const t of builds){
            const recipient=after.get(t.item_id),prior=before.get(t.item_id);
            assert.equal(recipient.i.attempt_id,t.id);
            assert.equal(recipient.q.document_id,t.document_id);
            assert.equal(recipient.causes.size,0);
            assert(t.parents.length>0);
            const waves=[];
            for(const parent of t.parents){
                const producer=next.tries.find(a=>a.id===parent);
                const node=after.get(producer.item_id);
                waves.push(...producer.waves);
                assert.equal(node.i.target_id,recipient.i.target_id);
                const use=recipient.uses.get(node);
                assert(use.candidate);
                assert.equal(use.bound.document_id,producer.document_id);
                assert.equal(use.bound.revision,node.q.revision);
                assert.equal(use.bound.output_id,node.o.id);
                assert.notEqual(prior.uses.get(before.get(node.i.id))?.bound?.output_id,node.o.id);
                assert(initial.get(node.i.id).causes.size||initial.get(node.i.id).affected.length);
            }
            assert.deepEqual(t.waves,sorted(waves));
            started.push(t.item_id);
        }
        if(name==="failed"&&after.get(2).i.state==="failed"&&after.get(3).i.state!=="published"){
            assert.deepEqual(ids(after.get(4).causes.keys()),[3]);
            assert.match(run("forecast(H('items',4))"),/Other inputs unresolved/);
        }
    }
    assert.deepEqual(started,recipients,name+" eventual");
    assert.equal(run("[...dependencies().values()].some(n=>n.causes.size)"),false);
    console.log(name,{potential,started});
}
console.log(JSON.stringify(events));
for(const [index,revision] of [[0,1],[6,2]]){
    snapshot(cases.chain[index]);
    const indirect=new RegExp("Indirect (input|consumer) · Bound r"+revision+" via bbb v1.0.0");
    for(const html of ["id=3;buildPage()","inspector(H('items',3))","id=3;releasePage()","id=1;releasePage()"]){
        const body=run(html);
        assert.match(body,indirect);
        assert.doesNotMatch(body,/Historical input/);
    }
    assert.equal(run("dependencies().get(3).uses.get(dependencies().get(1)).candidate"),undefined);
}
assert.deepEqual(cases.chain.at(-1).tries.filter(t=>t.item_id&&t.id>7).map(t=>[t.id,t.item_id,t.parents]),[[9,2,[7]],[11,3,[9]]]);
snapshot(cases.chain[2]);
assert.equal(run("H('items',3).state"),"published");
assert.match(run("neighborhood(H('items',3))"),/Indirect input · Bound r1 · intermediate unknown/);

snapshot(cases.mutual[0]);
for(const page of ["id=1;buildPage()","inspector(H('items',1))"]){
    const chain=run(page).split('data-key="chain-1"')[1].split('class="prospects"')[0];
    assert.equal(chain.split('href="#build/2"').length-1,1);
    assert.match(chain,/Input → #1 · Declared · Compatible/);
    assert.match(chain,/#1 → Consumer · Declared · Compatible/);
}
for(const name of ["apk","ipk"]){
    snapshot(cases[name][0]);
    assert.match(run("H('items',2).reason"),/lacks openwrt_register/);
    assert.equal(run("dependencies().get(2).causes.size"),0);
}
snapshot(cases.polling);
const before=run("dependencies()");
assert.deepEqual(cases.observation,{attempts:[[[7],{poll_at:123817}]]});
deliver("patch",{version:2,rows:cases.observation},"fixture:2");
assert.equal(run("H('attempts',7).poll_at"),123817);
assert.equal(run("dependencies()"),before);
assert.deepEqual(ids(before.get(1).affected),[2,3]);
console.log("PASS scheduler projection, direct transitions, binding identities, causal waves, closure and poll");
