import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const read=name=>readFileSync(new URL("../../app/dashboard/"+name+".js",import.meta.url),"utf8");
const app=read("app");
function block(start,end) {
    const i=app.indexOf(start), j=app.indexOf(end,i);
    assert(i>=0 && j>i);
    return app.slice(i,j);
}
const context=vm.createContext({performance,history:{},document:{getElementById:()=>({})},fetch:null,
    schedule(){},render(){},setConnection(){},navigate(){},feedback(){},writeText(){},connect(){},timeText(){},source:null});
const run=code=>vm.runInContext(code,context);
run([read("rows"),block("const $=","function element"),block("const requests=","const currentTry"),
    block("async function submit(","function actions("),block("function failedTries","function waveDispatchLabel"),
    block("function receive(","function connect("),block("function publication(","    for (const w of pageHistory.waves.filter")+"return entries; }",
    "const publicationLink=String,waveLinks=String;"].join("\n"));
export {context,run};
