"use strict";

// The daemon's schema supplies keys. Pieces fill historical columns; committed rows win.
class DashboardRows {
    constructor(snapshot) {
        this.keys=snapshot.keys;
        this.tables=Object.fromEntries(Object.keys(this.keys).map(name=>[name,new Map()]));
        this.apply(snapshot.rows);
    }
    apply(tables,historical=false) {
        for (const [table,changes] of Object.entries(tables || {})) {
            for (const [parts,columns] of changes) {
                const key=parts.length===1 ? parts[0] : JSON.stringify(parts), rows=this.tables[table];
                if (columns===null) { rows.delete(key); }
                else {
                    const prior=rows.get(key), row=prior || Object.fromEntries(this.keys[table].map((name,i)=>[name,parts[i]]));
                    rows.set(key,historical ? {...columns,...row} : {...row,...columns});
                }
            }
        }
    }
    history(model) {
        const t=this.tables, releases=new Map(), builds=new Map(), attempts=new Map();
        const directory=new Map((model.tries || []).map(a=>[a.id,a]));
        for (const r of t.releases.values()) {
            const p=t.packages.get(r.package_id);
            releases.set(r.id,{...r,id:p.name+"/"+r.version,release_id:r.id,package:p.name,repository:t.repositories.get(p.repository_id).name});
        }
        for (const i of t.items.values()) {
            const r=releases.get(i.release_id), target=t.targets.get(i.target_id), env=target.environment || {};
            builds.set(i.id,{...i,item_id:i.id,id:r.id+"/"+target.name,release:r.id,repo:r.repository,package:r.package,version:r.version,
                target:target.name,distribution:env.distribution_label || env.distribution || target.name,architecture:env.arch || target.name,
                revision:i.selected_revision,stage:i.disposition || i.state,changes:[],selections:[],attempts:[],tries:[],outputs:[]});
        }
        for (const meta of directory.values()) { builds.get(meta.item_id)?.tries.push(meta); }
        for (const c of t.item_state_changes.values()) {
            builds.get(c.item_id)?.changes.push({...c,acknowledgement:t.state_acknowledgements.get(c.id)});
        }
        for (const c of t.prerequisite_selections.values()) { builds.get(c.item_id)?.selections.push(c); }
        for (const output of t.outputs.values()) {
            const request=t.requests.get(output.request_id);
            if (request) { builds.get(request.item_id)?.outputs.push({...output,revision:request.revision,identity:request.identity}); }
        }
        const bindings=new Map();
        for (const binding of t.frozen_bindings.values()) {
            if (!bindings.has(binding.request_id)) { bindings.set(binding.request_id,[]); }
            const output=t.outputs.get(binding.output_id), request=output && t.requests.get(output.request_id);
            bindings.get(binding.request_id).push({...binding,producer:request && builds.get(request.item_id)?.id,revision:request?.revision});
        }
        for (const a of t.attempts.values()) {
            const doc=t.documents.get(a.document_id), request=t.requests.get(a.document_id), meta=directory.get(a.id);
            const attempt={...a,try:meta?.number,waves:meta?.waves || [],parents:meta?.parents || [],timings:{},bound:bindings.get(a.document_id) || [],
                request:doc?.operation,kind:doc?.kind || meta?.kind,revision:request?.revision,identity:request?.identity,
                run:a.run_id ? "https://github.com/"+model.workflow_repository+"/actions/runs/"+a.run_id : null};
            attempt.bound.sort((a,b)=>a.position-b.position);
            attempts.set(a.id,attempt);
            if (request) { builds.get(request.item_id)?.attempts.push(attempt); }
        }
        for (const timing of t.attempt_timings.values()) {
            const a=attempts.get(timing.attempt_id);
            if (a) { a.timings[timing.name]=timing.seconds; }
        }
        for (const b of builds.values()) {
            b.changes.sort((a,c)=>a.id-c.id);
            b.selections.sort((a,c)=>a.id-c.id);
            b.attempts.sort((a,c)=>a.id-c.id);
            b.tries.sort((a,c)=>a.number-c.number);
            const change=b.changes.at(-1), a=attempts.get(b.attempt_id);
            if (change?.disposition==="waiting") { b.stage="waiting"; }
            if (b.state==="processing") { b.stage=a?.claimed_at ? "build_running" : "queued_on_github"; }
            b.blocker=builds.get(change?.blocker_id)?.id;
            b.acknowledged=Boolean(change?.acknowledgement);
            b.actions=model.actions?.[String(b.item_id)] || [];
            b.current=a;
            b.request=a?.request; b.attempt=a?.number; b.state_change=change?.id;
        }
        const families=new Map();
        for (const b of builds.values()) {
            const group=b.package+"/"+b.target;
            if (!families.has(group)) { families.set(group,[]); }
            families.get(group).push(b);
        }
        for (const peers of families.values()) {
            peers.sort((a,b)=>sortName.compare(b.version,a.version));
            let published;
            for (const b of peers) {
                if (["failed","blocked","publication failed"].includes(b.stage)) {
                    b.attention=!b.acknowledged && !published;
                    b.superseded_by=published;
                }
                if (!published && b.outputs.length) { published=b.id; }
            }
        }
        const publications=[...t.publications.values()].map(p=>({...p,plan:[...t.publication_items.values()].filter(r=>r.publication_id===p.id)
            .sort((a,b)=>a.position-b.position).map(r=>({...r,attempt:attempts.get(r.attempt_id),build:builds.get(directory.get(r.attempt_id)?.item_id ?? t.requests.get(t.attempts.get(r.attempt_id)?.document_id)?.item_id)}))}));
        const slots=[...attempts.values()].filter(a=>["dispatched","claimed"].includes(a.run_state)).map(a=>{
            const request=t.requests.get(a.document_id), b=request && builds.get(request.item_id);
            return {...a,build:b,kind:a.kind,since:a.claimed_at ?? a.dispatched_at};
        });
        const dispatch=[...t.dispatch_changes.values()].sort((a,b)=>a.id-b.id).at(-1);
        model.paused=Boolean(dispatch?.paused);
        return {items:builds,builds:[...builds.values()],releases:[...releases.values()],attempts,publications,slots,dispatch,directory,
            waves:Object.values(model.waves || {}),targets:[...t.targets.values()],repositories:[...t.repositories.values()]};
    }
}
