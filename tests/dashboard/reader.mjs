// Run the complete shipped scripts. Tests feed the wire and control the network.
// Layout, focus and actual event delivery are covered separately in Chromium.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const noop=()=>{};
const element={classList:{toggle:noop},setAttribute:noop,showModal:noop,close:noop,
    querySelector:()=>({}),replaceChildren:noop,append:noop};
const fields={"#repository":{},"#tag":{}};
const context=vm.createContext({
    performance,AbortController,TextDecoder,URL,URLSearchParams,history:{},location:{hash:"",protocol:"https:"},
    document:{body:element,querySelector:key=>fields[key]??element,createElement:()=>({}),addEventListener:noop},
    matchMedia:()=>({matches:true,addEventListener:noop}),addEventListener:noop,IntersectionObserver:class {},
    requestAnimationFrame:()=>1,setInterval:noop,setTimeout:noop,clearTimeout:noop,
    sessionStorage:{removeItem:noop,setItem:noop},network:null,
    fetch:(path,options)=>path.startsWith("/events") ? new Promise(noop) : context.network(path,options)
});
const run=code=>vm.runInContext(code,context);
for (const name of ["rows","timeline","app"]) {
    run(readFileSync(new URL("../../app/dashboard/"+name+".js",import.meta.url),"utf8"));
}

function deliver(type,data,id=data.run+":"+data.version) {
    context.frame="event: "+type+"\nid: "+id+"\ndata: "+JSON.stringify(data)+"\n\n";
    assert(run("receive(frame)"),run("streamError"));
    run("bind()");
}

export {context,run,deliver};
