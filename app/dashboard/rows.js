"use strict";

// Keys and column names come from the daemon's DDL bindings, including composite keys.
class DashboardRows {
    constructor(snapshot) {
        this.keys = snapshot.keys;
        this.tables = Object.fromEntries(Object.keys(this.keys).map(name=>[name,new Map()]));
        this.apply(snapshot.rows);
    }
    apply(tables) {
        for (const [table,changes] of Object.entries(tables || {})) {
            const rows = this.tables[table], names = this.keys[table];
            for (const [parts,columns] of changes) {
                const key = parts.length===1 ? parts[0] : JSON.stringify(parts);
                if (columns===null) {
                    rows.delete(key);
                } else {
                    const row = rows.get(key) || Object.fromEntries(names.map((name,i)=>[name,parts[i]]));
                    rows.set(key,Object.assign(row,columns));
                }
            }
        }
    }
    history(workflowRepository) {
        const t = this.tables;
        const releases = new Map(), builds = new Map(), attempts = new Map(), outputs = new Map();
        for (const r of t.releases.values()) {
            const pkg = t.packages.get(r.package_id);
            releases.set(r.id,{...r,id:pkg.name+"/"+r.version,repository:t.repositories.get(pkg.repository_id).name,
                commit:r.source_commit});
        }
        for (const i of t.items.values()) {
            const release = releases.get(i.release_id), target = t.targets.get(i.target_id);
            const env = target.environment || {};
            builds.set(i.id,{id:release.id+"/"+target.name,release:release.id,target:target.name,revision:i.selected_revision,
                distribution:env.distribution_label ?? env.distribution ?? target.name,architecture:env.arch ?? target.name,
                enrolled_at:i.enrolled_at,state:i.disposition || i.state,reason:i.reason,published_at:null,
                outputs:[],attempts:[],pending:[],changes:[]});
        }
        for (const c of t.item_state_changes.values()) {
            builds.get(c.item_id).changes.push({...c,attempt:c.attempt_id,blocker:builds.get(c.blocker_id)?.id ?? null});
        }
        for (const build of builds.values()) {
            build.changes.sort((a,b)=>a.id-b.id);
            if (build.changes.at(-1)?.disposition==="waiting") { build.state="waiting"; }
        }
        for (const out of t.outputs.values()) {
            const request = t.requests.get(out.request_id), build = builds.get(request.item_id);
            const output = {...out,revision:request.revision,changes:[]};
            outputs.set(out.id,output);
            build.outputs.push(output);
            if (build.revision===request.revision) { build.published_at=out.published_at; }
        }
        for (const c of t.availability_changes.values()) {
            outputs.get(c.output_id).changes.push({...c,publication:c.publication_id,restore:c.restore_id});
        }
        for (const output of outputs.values()) { output.changes.sort((a,b)=>a.id-b.id); }
        const parents = new Map();
        const bindings = new Map();
        for (const b of [...t.frozen_bindings.values()].sort((a,b)=>a.position-b.position)) {
            const producer = t.requests.get(t.outputs.get(b.output_id).request_id).item_id;
            const consumer = t.requests.get(b.request_id).item_id;
            const direct = t.edges.has(JSON.stringify([consumer,producer]));
            if (direct) {
                if (!parents.has(consumer)) { parents.set(consumer,new Set()); }
                parents.get(consumer).add(producer);
            }
            if (!bindings.has(b.request_id)) { bindings.set(b.request_id,[]); }
            bindings.get(b.request_id).push({producer:builds.get(producer).id,output:b.output_id,direct});
        }
        const publicationByDoc = new Map([...t.publications.values()].map(p=>[p.document_id,p]));
        const restoreByDoc = new Map([...t.restores.values()].map(r=>[r.document_id,r]));
        const publications = [], other = [], plans = new Map();
        for (const a of t.attempts.values()) {
            const attempt = {...a,outcome:a.outcome || a.run_state,timings:{},
                run:a.run_id ? "https://github.com/"+workflowRepository+"/actions/runs/"+a.run_id : null};
            attempts.set(a.id,attempt);
            const request = t.requests.get(a.document_id), pub = publicationByDoc.get(a.document_id);
            if (request) {
                attempt.revision=request.revision;
                attempt.bound=bindings.get(a.document_id) || [];
                builds.get(request.item_id).attempts.push(attempt);
            } else if (pub) {
                if (!plans.has(pub.id)) { plans.set(pub.id,[]); }
                Object.assign(attempt,{number:pub.id,attempt:a.number,commit:pub.resulting_commit,settled_at:pub.settled_at,plan:plans.get(pub.id)});
                publications.push(attempt);
            } else {
                other.push({id:a.id,start:a.dispatched_at,end:a.completed_at,kind:t.documents.get(a.document_id).kind});
            }
        }
        for (const timing of t.attempt_timings.values()) { attempts.get(timing.attempt_id).timings[timing.name]=timing.seconds; }
        for (const action of t.attempt_actions.values()) { attempts.get(action.attempt_id)[action.action]=action; }
        for (const p of [...t.publication_items.values()].sort((a,b)=>a.position-b.position)) {
            const request = t.requests.get(t.attempts.get(p.attempt_id).document_id);
            plans.get(p.publication_id)?.push({...p,item:builds.get(request.item_id).id,attempt:p.attempt_id});
        }
        const writer_changes = [...t.writer_state_changes.values()].map(c=>({...c,kind:t.documents.get(c.document_id).kind,
            number:(publicationByDoc.get(c.document_id) || restoreByDoc.get(c.document_id)).id}));
        const links = [];
        for (const [child,sources] of parents) {
            for (const parent of sources) { links.push({producer:builds.get(parent).id,consumer:builds.get(child).id}); }
        }
        return {builds:[...builds.values()],releases:[...releases.values()],links,publications,other,writer_changes};
    }
}
