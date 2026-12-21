// Inspect the production reader's joins at the actual committed snapshot.
import {readFileSync} from "node:fs";
import {context,run} from "./reader.mjs";

context.wire=readFileSync(0,"utf8");
run('const input=parseWire(wire); install("snapshot",input,input.run+":"+input.version); bind()');
process.stdout.write(run(`(()=>{
    const items=Object.fromEntries(R("items").map(i=>{
        const state=latest(D,i), blocker=H("items",state?.blocker_id);

        return [i.id,{...issues[i.id],item_id:i.id,id:itemKey(D,i),release_id:i.release_id,
            stage:stage(i),reason:state?.reason,blocker:blocker&&itemKey(D,blocker),actions:M.actions[i.id]}];
    }));
    const slots=capacityNow().map(a=>{
        const i=itemOf(D,a);
        const previous=i&&M.last_build_seconds[pkg(D,rel(D,i)).name+"/"+targ(D,i).name];

        return {item:i&&itemKey(D,i),since:a.claimed_at??a.dispatched_at,
            previous_seconds:previous,stage:a.claimed_at?"running":"queued_on_github"};
    });
    const publications=publicationIndex().map(p=>({...p,plan:publicationFacts(p).entries.map(row=>{
        const i=itemOf(D,H("attempts",row.attempt_id));

        return {item:i&&itemKey(D,i),disposition:i?.disposition};
    })}));
    const published=publications.find(p=>p.status==="published");
    const history=R("dispatch_changes").sort(by("id")), pause=last(history);

    return json({items,slots,publications,history:dict(history),paused:gate(D),paused_by:pause?.changed_by,
        paused_at:pause?.changed_at,last_publication:published&&{id:published.id,at:published.settled_at},
        generated_at:M.generated_at,outputs:dict(R("outputs")),retained:R("retention_marks").map(m=>m.output_id)});
})()`));
