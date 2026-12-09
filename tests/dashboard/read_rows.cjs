// Exercise the same relational joins the dashboard uses, without a DOM.
const fs = require("node:fs");
const vm = require("node:vm");
const model = JSON.parse(fs.readFileSync(0,"utf8"));
const source = fs.readFileSync(require("node:path").join(__dirname,"../../app/dashboard/rows.js"),"utf8");
const store = vm.runInNewContext(source+"; new DashboardRows(model)",{model,sortName:new Intl.Collator("en",{numeric:true})});
const history = store.history(model);
const items = Object.fromEntries(history.builds.map(b=>[b.item_id,b]));
const last = [...store.tables.publications.values()].filter(p=>p.status==="published").at(-1);
const pause = Object.values(model.dispatch_changes).at(-1);
process.stdout.write(JSON.stringify({items, slots:model.slots, publications:history.publications, writer_changes:history.writer_changes,
    history:model.dispatch_changes, paused:model.paused, paused_by:pause?.changed_by, paused_at:pause?.changed_at,
    last_publication:last && {id:last.id,at:last.settled_at}, generated_at:model.generated_at}));
