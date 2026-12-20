"use strict";

// Preserve the original decimal token when JavaScript would round a numeric identity.
const parseWire=text=>JSON.parse(text,(_,value,context)=>
    typeof value==="number" && Number.isInteger(value) && !Number.isSafeInteger(value) ? context.source : value);
const routeId=value=>/^\d+$/.test(value) && BigInt(value)>BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
const byId=(a,b)=>BigInt(a.id)<BigInt(b.id) ? -1 : a.id===b.id ? 0 : 1;
const commandBody=body=>JSON.stringify(body,(name,value)=>
    ["wave","expected_sequence","state_change","attempt","expected_canceled_event_id"].includes(name) &&
    typeof value==="string" && /^\d+$/.test(value) ? JSON.rawJSON(value) : value);

// The daemon's schema supplies keys. Pieces fill historical columns; committed rows win.
class DashboardRows {
    constructor(snapshot) {
        this.keys=snapshot.keys;
        this.tables=Object.fromEntries(Object.keys(this.keys).map(name=>[name,new Map()]));
        this.removed=new Set();
        this.apply(snapshot.rows);
    }
    apply(tables,historical=false) {
        for (const [table,changes] of Object.entries(tables || {})) {
            for (const [parts,columns] of changes) {
                const key=parts.length===1 ? parts[0] : JSON.stringify(parts), rows=this.tables[table];
                const identity=table+"/"+key;
                if (columns===null) { rows.delete(key); this.removed.add(identity); }
                else if (!historical || !this.removed.has(identity)) {
                    if (!historical) { this.removed.delete(identity); }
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
            const run=r.check_number ? r.version+"+check."+r.check_number : r.version;
            releases.set(r.id,{...r,id:p.name+"/"+run,release_id:r.id,package:p.name,repository:t.repositories.get(p.repository_id).name});
        }
        const tries=Map.groupBy(directory.values(),a=>a.item_id);
        const changes=Map.groupBy(t.item_state_changes.values().map(c=>({...c,acknowledgement:t.state_acknowledgements.get(c.id)})),c=>c.item_id);
        for (const i of t.items.values()) {
            const r=releases.get(i.release_id), target=t.targets.get(i.target_id), env=target.environment || {};
            builds.set(i.id,{...i,item_id:i.id,id:r.id+"/"+target.name,release:r.id,repo:r.repository,package:r.package,version:r.version,check_number:r.check_number,
                target:target.name,platform:env.release,distribution:env.distribution_label || env.distribution || target.name,architecture:env.arch || target.name,
                revision:i.selected_revision,stage:i.disposition || i.state,changes:changes.get(i.id) || [],tries:tries.get(i.id) || [],
                actions:model.actions?.[i.id] || [],attention:false,...model.failures?.[i.id]});
        }
        for (const a of t.attempts.values()) {
            const doc=t.documents.get(a.document_id), request=t.requests.get(a.document_id), meta=directory.get(a.id);
            attempts.set(a.id,{...a,try:meta?.number,waves:meta?.waves || [],
                request:doc?.operation,kind:doc?.kind || meta?.kind,revision:request?.revision,identity:request?.identity,
                run:a.run_id ? "https://github.com/"+model.workflow_repository+"/actions/runs/"+a.run_id : null});
        }
        for (const b of builds.values()) {
            b.changes.sort(byId);
            b.tries.sort((a,c)=>a.number-c.number);
            const change=b.changes.at(-1), a=attempts.get(b.attempt_id);
            if (!["paused","canceled"].includes(b.stage) && change?.disposition==="waiting") { b.stage="waiting"; }
            if (b.state==="processing") { b.stage=a?.claimed_at ? "build_running" : "queued_on_github"; }
            b.blocker=builds.get(change?.blocker_id)?.id;
            b.acknowledged=Boolean(change?.acknowledgement);
            b.current=a;
            b.request=a?.request; b.attempt=a?.number; b.state_change=change?.id;
        }
        const writerWaves=new Map(directory.values().filter(a=>a.kind!=="build").map(a=>[a.document_id,a.waves]));
        const publications=[...t.publications.values()].map(p=>({...p,canceled:writerWaves.get(p.document_id)?.length && writerWaves.get(p.document_id).every(id=>model.waves[id]?.dispatch==="canceled"),plan:[...t.publication_items.values()].filter(r=>r.publication_id===p.id)
            .sort((a,b)=>a.position-b.position).map(r=>({...r,attempt:attempts.get(r.attempt_id),build:builds.get(directory.get(r.attempt_id)?.item_id ?? t.requests.get(t.attempts.get(r.attempt_id)?.document_id)?.item_id)}))}));
        const slots=[...attempts.values()].filter(a=>["dispatched","claimed"].includes(a.run_state))
            .map(a=>({...a,build:builds.get(t.requests.get(a.document_id)?.item_id),since:a.claimed_at ?? a.dispatched_at}));
        const dispatch=[...t.dispatch_changes.values()].sort(byId).at(-1);
        const actors=new Map(), repeats=new Map();
        for (const w of Object.values(model.waves || {})) {
            if (w.kind==="restore" && w.restore_id!=null) {
                actors.set(w.restore_id,actors.has(w.restore_id) ? null : w.started_by);
            }
            const prior=repeats.get(w.repeated_attempt_id);
            if (w.repeated_attempt_id && (!prior || byId(prior,w)<0)) { repeats.set(w.repeated_attempt_id,w); }
        }
        const operator=r=>r?.restore_id!=null || r?.changed_by==="restore" ? actors.get(r.restore_id) : r?.changed_by;
        model.paused=Boolean(dispatch?.paused);
        const targets=[...t.targets.values()].sort(({environment:a},{environment:b})=>sortName.compare(a?.distribution,b?.distribution) ||
            sortName.compare(b?.release,a?.release) || sortName.compare(a?.arch,b?.arch));
        const rank=new Map(targets.map((t,i)=>[t.id,i])), title=r=>r.declaration?.title || r.name;
        const ordered=[...builds.values()].sort((a,b)=>sortName.compare(a.package,b.package) || sortName.compare(b.version,a.version) || rank.get(a.target_id)-rank.get(b.target_id));
        return {items:builds,builds:ordered,releases:[...releases.values()],attempts,publications,slots,dispatch,directory,operator,repeats,
            waves:Object.values(model.waves || {}),targets,repositories:[...t.repositories.values()].sort((a,b)=>sortName.compare(title(a),title(b)))};
    }
}
