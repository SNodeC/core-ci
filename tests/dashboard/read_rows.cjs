// Exercise the same relational joins the dashboard uses, without a DOM.
const fs = require("node:fs");
const vm = require("node:vm");
const model = JSON.parse(fs.readFileSync(0,"utf8"));
const source = fs.readFileSync(require("node:path").join(__dirname,"../../app/dashboard/rows.js"),"utf8");
const store = vm.runInNewContext(source+"; new DashboardRows(model)",{model,sortName:new Intl.Collator("en",{numeric:true})});
const history = store.history(model);
const items = Object.fromEntries(history.builds.map(b=>[b.item_id,b]));
const last = [...store.tables.publications.values()].filter(p=>p.status==="published").at(-1);
const pause = history.dispatch;
const slots=history.slots.map(a=>({kind:a.kind==="publish" ? "publication" : a.kind,item:a.build?.id || a.request,since:a.since,
    previous_seconds:a.build && model.last_build_seconds?.[a.build.package+"/"+a.build.target],stage:a.claimed_at ? "running" : "queued_on_github"}));
const publications=history.publications.map(p=>({...p,completed_at:p.settled_at,plan:p.plan.map(r=>({...r,item:r.build?.id}))}));
process.stdout.write(JSON.stringify({items, slots, publications, writer_changes:[...store.tables.writer_state_changes.values()],
    history:Object.fromEntries([...store.tables.dispatch_changes].sort(([a],[b])=>a-b)), paused:model.paused, paused_by:pause?.changed_by, paused_at:pause?.changed_at,
    last_publication:last && {id:last.id,at:last.settled_at}, generated_at:model.generated_at}));
