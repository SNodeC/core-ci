// A current R5 projection with one earlier output per item, optional replacement
// attempts, and explicit frozen membership. Pairs are [provider, consumer].
export function dependencySnapshot(example,paths=[[1,2],[2,3]],active=[1],size=4) {
    const s=structuredClone(example);
    Object.assign(s,{run:"fixture",version:1,publication_ids:[],retained_points:[],current_publication:null,
        tries:[],dependencies:[],waves:{},failures:{},actions:{},output_waves:{},rows:{targets:structuredClone(example.rows.targets)}});
    const rows=s.rows;
    const add=(name,key,data={})=>{
        (rows[name]??=[]).push([key,data]);
    };
    const original=table=>example.rows[table][0][1];
    const label=n=>["","Alpha","Bravo","Charlie","Extra"][n]||"Unit"+n;
    for(let id=1;id<=size;id++){
        const building=active.includes(id),attempt=building?id+size:id;
        const name=label(id);
        const declaration={...original("releases").declaration,package:name,depends_on:[]};
        add("repositories",[id],{...original("repositories"),name:"owner/"+name,declaration});
        add("packages",[id],{name,repository_id:id});
        add("releases",[id],{...original("releases"),package_id:id,version:"1.0."+id,declaration});
        add("items",[id],{...original("items"),release_id:id,attempt_id:attempt,selected_revision:building?2:1,
            next_revision:building?3:2,state:building?"processing":"published",reason:""});
        add("outputs",[id],{request_id:id,effective:true,artifact_attempt_id:id,published_at:example.generated_at-20});
        s.waves[id]={...example.waves[2],id,release_id:id,attempts:[attempt],items:[id],repositories:[id],
            running:building,settled_at:building?null:example.generated_at-20};
        for(const n of building?[id,attempt]:[id]){
            add("documents",[n],{kind:"build",operation:"fixture."+n});
            add("requests",[n],{...original("requests"),item_id:id,revision:n===id?1:2});
            add("attempts",[n],{...original("attempts"),event_id:id,document_id:n,run_id:n,
                ...n===id?{}:{outcome:null,completed_at:null,settled:false,run_state:"claimed",report_digest:null}});
            s.tries.push({...example.tries[0],document_id:n,id:n,event_id:id,item_id:id,waves:[id]});
        }
    }

    for(const [provider,consumer] of paths){
        const id=s.dependencies.push([consumer,provider]);
        const q=rows.items[consumer-1][1].attempt_id;
        rows.releases[consumer-1][1].declaration.depends_on.push({package:label(provider),version:">=1.0.0"});
        add("edges",[consumer,provider]);
        add("frozen_bindings",[q,provider],{position:rows.releases[consumer-1][1].declaration.depends_on.length-1});
        add("prerequisite_selections",[id],{item_id:consumer,prerequisite:label(provider),producer_id:provider,
            output_id:provider,bound_at:example.generated_at});
    }

    return s;
}
