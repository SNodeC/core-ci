import {dependencySnapshot} from "./dependencies.mjs";

export const catalog={
    debian:["Debian","#cb1551"],
    fedora:["Fedora","#3268a2"],
    openwrt:["OpenWrt","#00B5E2"],
    raspberrypios:["Raspberry Pi OS","#50912b"],
    rocky:["Rocky Linux","#10B981"],
    ubuntu:["Ubuntu","#ef5d22"],
    constructor:["Other Linux","#i-server"]
};

export function catalogSnapshot(example){
    const s=dependencySnapshot(example);
    const rows=s.rows;
    const target=rows.targets[0][1];
    rows.targets=Object.entries(catalog).map(([distribution,[distribution_label]],index)=>{
        const id=index+1,name="t"+id;
        const environment={...target.environment,id:name,distribution,distribution_label};
        if(index){
            rows.items.push([[10+id],{...rows.items[0][1],target_id:id,state:"published",attempt_id:null}]);
        }
        return [[id],{name,environment}];
    });

    return s;
}
