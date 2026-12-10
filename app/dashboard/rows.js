"use strict";

// Keys and column names come from the daemon's DDL bindings, including composite keys.
class DashboardRows {
    constructor(snapshot) {
        this.keys = snapshot.keys;
        this.tables = Object.fromEntries(Object.keys(this.keys).map(name=>[name,new Map()]));
        this.apply(snapshot.rows);
    }
    apply(tables, historical=false) {
        for (const [table,changes] of Object.entries(tables || {})) {
            const rows = this.tables[table], names = this.keys[table];
            for (const [parts,columns] of changes) {
                const key = parts.length===1 ? parts[0] : JSON.stringify(parts);
                if (columns===null) {
                    rows.delete(key);
                } else {
                    const row = rows.get(key) || Object.fromEntries(names.map((name,i)=>[name,parts[i]]));
                    rows.set(key,historical ? {...columns,...row} : Object.assign(row,columns));
                }
            }
        }
    }
    history(model) {
        const t = this.tables, workflowRepository = model.workflow_repository;
        const releases = new Map(), builds = new Map(), attempts = new Map(), outputs = new Map();
        for (const r of t.releases.values()) {
            const pkg = t.packages.get(r.package_id);
            releases.set(r.id,{...r,release_id:r.id,id:pkg.name+"/"+r.version,repository:t.repositories.get(pkg.repository_id).name,
                commit:r.source_commit});
        }
        for (const i of t.items.values()) {
            const release = releases.get(i.release_id), target = t.targets.get(i.target_id);
            const env = target.environment || {};
            builds.set(i.id,{...i,item_id:i.id,package:t.packages.get(release.package_id).name,version:release.version,repo:release.repository,id:release.id+"/"+target.name,release:release.id,target:target.name,revision:i.selected_revision,
                distribution:env.distribution_label ?? env.distribution ?? target.name,architecture:env.arch ?? target.name,
                enrolled_at:i.enrolled_at,state:i.disposition || i.state,reason:i.reason,published_at:null,
                outputs:[],attempts:[],selections:[],changes:[]});
        }
        for (const c of t.item_state_changes.values()) {
            const members = c.reason==="cycle" ? c.blocking_subject?.map(id=>builds.get(id).id) : null;
            builds.get(c.item_id).changes.push({...c,cycleMembers:members,acknowledgement:t.state_acknowledgements.get(c.id),attempt:c.attempt_id,blocker:builds.get(c.blocker_id)?.id ?? null});
        }
        for (const build of builds.values()) {
            build.changes.sort((a,b)=>a.id-b.id);
            if (build.changes.at(-1)?.disposition==="waiting") { build.state="waiting"; }
        }
        for (const out of t.outputs.values()) {
            const request = t.requests.get(out.request_id), build = builds.get(request.item_id);
            const output = {...out,identity:request.identity,revision:request.revision,changes:[]};
            outputs.set(out.id,output);
            build.outputs.push(output);
            if (build.revision===request.revision) { build.published_at=out.published_at; }
        }
        for (const c of t.availability_changes.values()) {
            outputs.get(c.output_id).changes.push({...c,publication:c.publication_id,restore:c.restore_id});
        }
        for (const output of outputs.values()) { output.changes.sort((a,b)=>a.id-b.id); }
        const parents = new Map();
        for (const choice of t.prerequisite_selections.values()) {
            const build = builds.get(choice.item_id), source = builds.get(choice.producer_id);
            build.selections.push({...choice,producer:source?.id,output:choice.output_id});
            if (source) {
                if (!parents.has(choice.item_id)) { parents.set(choice.item_id,new Set()); }
                parents.get(choice.item_id).add(choice.producer_id);
            }
        }
        for (const build of builds.values()) { build.selections.sort((a,b)=>a.id-b.id); }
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
            bindings.get(b.request_id).push({triggered:b.triggered_refresh,producer:builds.get(producer).id,output:b.output_id,revision:outputs.get(b.output_id).revision,direct});
        }
        const publicationByDoc = new Map([...t.publications.values()].map(p=>[p.document_id,p]));
        const targets = Map.groupBy(t.wave_event_targets.values(), row=>row.event_id);
        const registrations = Map.groupBy(t.wave_event_registrations.values(), row=>row.event_id);
        const waveEvents = new Map();
        for (const event of t.wave_events.values()) {
            let label = event.kind;
            if (event.kind==="admission") {
                label += " of "+releases.get(event.release_id).id;
            } else if (event.kind==="publication repair") {
                label += " №"+publicationByDoc.get(event.publication_document_id).id;
            } else {
                const subjects = (targets.get(event.id) || []).map(row=>"target "+t.targets.get(row.target_id).name);
                for (const row of registrations.get(event.id) || []) {
                    subjects.push((row.registered ? "registered " : "unregistered ")+t.repositories.get(row.repository_id).name);
                }
                label += " · Packages "+event.catalog_commit+" · "+subjects.join(", ");
            }
            waveEvents.set(event.id,{id:event.id,at:event.at,label:"wave №"+event.id+" · "+label});
        }
        const causes = new Map();
        for (const request of [...t.requests.values()].sort((a,b)=>a.document_id-b.document_id)) {
            const waves = new Set();
            const triggers = (bindings.get(request.document_id) || []).filter(b=>b.triggered);
            if (request.event_id!=null) {
                waves.add(request.event_id);
            }
            let unknown = !waves.size && !triggers.length;
            for (const binding of triggers) {
                const producer = t.outputs.get(binding.output).request_id;
                unknown ||= causes.get(producer).unknown;
                for (const id of causes.get(producer).waves) { waves.add(id); }
            }
            const names = [...waves].map(id=>waveEvents.get(id).label);
            if (unknown && triggers.length) { names.push("unknown originating wave"); }
            const origin = (waves.size>1 ? "shared by " : "")+names.join(", ");
            const cause = triggers.length ? "refresh · "+origin : origin || "unknown cause";
            causes.set(request.document_id,{waves,cause,unknown});
        }
        const restoreByDoc = new Map([...t.restores.values()].map(r=>[r.document_id,r]));
        const publications = [], other = [], plans = new Map();
        for (const a of t.attempts.values()) {
            const attempt = {...a,outcome:a.outcome || a.run_state,timings:{},
                run:a.run_id ? "https://github.com/"+workflowRepository+"/actions/runs/"+a.run_id : null};
            attempts.set(a.id,attempt);
            const request = t.requests.get(a.document_id), pub = publicationByDoc.get(a.document_id);
            if (request) {
                const release = releases.get(t.items.get(request.item_id).release_id);
                Object.assign(attempt,causes.get(request.document_id),{revision:request.revision,request:t.documents.get(a.document_id).operation,
                    identity:request.identity,commit:release.commit,ci_commit:release.declaration?.ci_commit});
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
            const attempt = t.attempts.get(p.attempt_id);
            const request = attempt && t.requests.get(attempt.document_id);
            if (request) { plans.get(p.publication_id)?.push({...p,item:builds.get(request.item_id).id,attempt:p.attempt_id}); }
        }
        const writer_changes = [...t.writer_state_changes.values()].map(c=>({...c,kind:t.documents.get(c.document_id).kind,
            number:(publicationByDoc.get(c.document_id) || restoreByDoc.get(c.document_id)).id}));
        const links = [];
        for (const [child,sources] of parents) {
            for (const parent of sources) { links.push({producer:builds.get(parent).id,consumer:builds.get(child).id}); }
        }
        model.platforms=Object.fromEntries([...t.targets.values()].map(r=>[r.name,r.environment || {arch:r.name,distribution:r.name,release:r.name}]));
        model.packages=Object.fromEntries([...t.packages.values()].map(p=>[p.name,t.repositories.get(p.repository_id).name]));
        model.declarations=Object.fromEntries([...t.repositories.values()].map(r=>[r.name,{...r,commit:r.ci_commit}]));
        model.dispatch_changes=Object.fromEntries(t.dispatch_changes);
        const dispatch=[...t.dispatch_changes.values()].at(-1);
        model.paused=Boolean(dispatch?.paused);
        model.publications=Object.fromEntries([...t.publications].filter(([,p])=>p.status==="failed")
            .map(([id,p])=>[id,{...p,id:t.documents.get(p.document_id).operation}]));
        model.restores=Object.fromEntries([...t.restores].map(([id,r])=>{
            const point=t.rollback_points.get(r.point_id);
            return [id,{...r,publication:point.publication_id,target:point.name}];
        }));
        const rotated=new Set();
        for (const p of t.rollback_points.values()) { rotated.add(t.publications.get(p.publication_id)?.rotate_point); }
        model.rollback_points=[...t.rollback_points.values()].filter(p=>!rotated.has(p.id) && (p.publication_id || p.name==="pre-x"))
            .map(p=>({name:p.name,publication:p.publication_id,commit:p.target_commit}));
        const durations=new Map(), families=new Map();
        for (const [id,b] of builds) {
            b.attempts.sort((a,c)=>a.id-c.id);
            const a=attempts.get(b.attempt_id);
            b.stage=b.state==="processing" ? (a?.claimed_at ? "build_running" : "queued_on_github") : b.state;
            Object.assign(b,{attempt:a?.number,request:a?.request,blocker:b.changes.at(-1)?.blocker,
                acknowledged:Boolean(b.changes.at(-1)?.acknowledgement),actions:model.actions[id] || []});
            const group=b.package+"/"+b.target;
            if (!families.has(group)) { families.set(group,[]); }
            families.get(group).push(b);
            for (const run of b.attempts) {
                if (run.settled && run.outcome==="built" && run.claimed_at!=null && run.completed_at!=null) {
                    const old=durations.get(group), duration=Math.max(0,run.completed_at-run.claimed_at);
                    if (!old || old.at<run.completed_at || (old.at===run.completed_at && old.duration<duration)) {
                        durations.set(group,{at:run.completed_at,duration});
                    }
                }
            }
        }
        model.last_build_seconds=Object.fromEntries([...durations].map(([k,v])=>[k,v.duration]));
        for (const peers of families.values()) {
            peers.sort((a,b)=>sortName.compare(b.version,a.version));
            let published;
            for (const b of peers) {
                if (["failed","blocked","publication failed"].includes(b.state)) {
                    b.attention=!b.acknowledged && !published;
                    b.superseded_by=published;
                    if (peers[0]!==b && published!==peers[0].id) { b.replacement=peers[0].id; }
                }
                if (!published && b.outputs.length) { published=b.id; }
            }
        }
        model.slots=[];
        for (const a of attempts.values()) {
            if (["dispatched","claimed"].includes(a.run_state)) {
                const b=builds.get(t.requests.get(a.document_id)?.item_id);
                const kind=t.documents.get(a.document_id).kind, since=a.claimed_at ?? a.dispatched_at;
                model.slots.push({kind,item:b?.id || t.documents.get(a.document_id).operation,since,
                    previous_seconds:b && model.last_build_seconds[b.package+"/"+b.target],stage:a.claimed_at ? "running" : "queued_on_github"});
            }
        }
        return {builds:[...builds.values()],releases:[...releases.values()],links,publications,other,writer_changes,waveEvents};
    }
}
