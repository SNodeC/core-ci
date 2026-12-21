// Feed the repository reader three real transports at a common committed version.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {context,run,deliver} from "./reader.mjs";

const {live,resumed,fresh}=JSON.parse(readFileSync(0,"utf8"));
const cursor=fresh.run+":"+fresh.version;
assert.equal(live.at(-1).id,cursor);
assert.deepEqual(resumed.at(-1),{event:"caught-up",data:cursor});
function project(sequence) {
    for (const {event,id,data} of sequence) {
        deliver(event,data,id);
    }
    const model=JSON.parse(run("json(M)"));
    assert.equal(model.version,fresh.version);
    assert.deepEqual(model.failures,{});
    assert.deepEqual(model.actions[1] || [],[]);
    assert.equal(run("H('items',1).state"),"enrolled");
    for (const [table,rows] of Object.entries(fresh.rows)) {
        for (const [parts,columns] of rows) {
            context.lookup={table,parts};
            const row=JSON.parse(run("json(H(lookup.table,...lookup.parts))"));
            for (const [field,value] of Object.entries(columns)) {
                assert.deepEqual(row[field],value,table+" "+parts+" "+field);
            }
        }
    }
    delete model.generated_at;
    model.actions=Object.fromEntries(Object.entries(model.actions).filter(([,verbs])=>verbs.length));
    return model;
}
const continuous=project(live);
assert.deepEqual(project([live[0],...resumed]),continuous);
assert.deepEqual(project([{event:"snapshot",id:cursor,data:fresh}]),continuous);
console.log("committed views agree",fresh.version,live.length,resumed.length);
