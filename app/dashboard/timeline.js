"use strict";

// Playback belongs to a wave's lifetime. Other entities always show their current state.
const Timeline=(()=>{
    let id=null,live=true,playing=false,mounted=false,cursor=0,left=0,right=1,lower=0,upper=1,steps=[],speed=1000,stamp=0,frameId;
    function svg(tag,attributes={}) {
        const node=document.createElementNS("http://www.w3.org/2000/svg",tag);
        for (const [name,value] of Object.entries(attributes)) { node.setAttribute(name,value); }
        return node;
    }
    function seconds(value,reference) {
        const wall=Date.parse(value+"Z")/1000, candidate=wall+new Date(reference*1000).getTimezoneOffset()*60;
        const matches=t=>Number.isFinite(t) && localDate(t)===new Date(wall*1000).toISOString().slice(0,19);
        const local=Number.isFinite(wall) && matches(candidate) ? candidate : Date.parse(value)/1000;
        return Number.isFinite(wall) && matches(local) ? local : NaN;
    }
    function save() {
        const address=new URL(location.href);
        if (live) { address.searchParams.delete("t"); }
        else { address.searchParams.set("t",String(Math.floor(cursor))); }
        address.searchParams.set("range",[Math.round(left),Math.round(right)].join(","));
        history.replaceState(null,"",address);
    }
    function wave() {
        const value=id==null ? null : snapshot?.waves[String(id)];
        return value && (value.at!=null || value.last!=null) ? value : null;
    }
    function updateBounds() {
        const current=wave();
        if (current) {
            const attempts=[...pageHistory.attempts.values()].filter(a=>current.attempts.includes(a.id));
            lower=current.at ?? (attempts.length ? Math.min(...attempts.map(a=>a.dispatched_at)) : current.last);
            upper=Math.max(lower+1,current.running ? currentTime() : current.last);
            steps=[...new Set([lower,upper,...attempts.flatMap(a=>[a.dispatched_at,a.claimed_at,a.completed_at].filter(t=>t!=null))])].sort((a,b)=>a-b);
            if (live) { cursor=upper; }
        }
    }
    function draw() {
        const current=wave();
        $("timeline").hidden=!current;
        if (current) {
            if (!mounted) { bind(); }
            const previous=upper, atEnd=right>=upper;
            updateBounds();
            if (live && atEnd) { right=upper; if (left>lower) { left+=upper-previous; } }
            left=Math.max(lower,Math.min(left,upper-1)); right=Math.min(upper,Math.max(left+1,right));
            const axis=$("tsvg"), width=1000, height=34;
            axis.setAttribute("viewBox","0 0 "+width+" "+height);
            const x=t=>(t-left)*width/(right-left);
            const attempts=[...pageHistory.attempts.values()].filter(a=>current.attempts.includes(a.id));
            const samples=[left,...steps.filter(t=>left<t && t<right),right];
            const intervals=samples.slice(0,-1).map((at,i)=>({at,end:samples[i+1],count:attempts.filter(a=>a.dispatched_at<=at && (a.completed_at==null || a.completed_at>at)).length}));
            let bars=axis.querySelector("g");
            if (!bars) { bars=svg("g"); axis.append(bars,svg("line",{id:"tcur",y1:0,y2:height,stroke:"var(--ink)","stroke-width":3})); }
            syncRows(bars,intervals,p=>p.at,()=>svg("rect"),(rect,p)=>{
                const h=Math.min(height,Math.max(1,p.count*height/Math.max(1,snapshot.capacity)));
                for (const [k,v] of Object.entries({x:x(p.at),y:height-h,width:Math.max(0,x(p.end)-x(p.at)),height:h,fill:"var(--build)",opacity:p.count ? .6 : .1})) { rect.setAttribute(k,v); }
            });
            const line=$("tcur"); line.setAttribute("x1",x(cursor)); line.setAttribute("x2",x(cursor));
            const thumb=$("zoom-thumb"); thumb.style.left=(left-lower)*100/(upper-lower)+"%"; thumb.style.width=(right-left)*100/(upper-lower)+"%";
            writeText($("play"),playing ? "Pause" : "Run");
            $("play").title=playing ? "Pause playback (Space)" : "Run playback (Space)";
            $("liveTag").hidden=!live; $("speed").hidden=live;
            if (document.activeElement!==$("tl-time")) { $("tl-time").value=localDate(cursor); }
            writeText($("clock").firstElementChild,localStamp(cursor)); $("clock").title=fullClock(cursor);
        }
    }
    function stop() { playing=false; cancelAnimationFrame(frameId); }
    function modeLive() { stop(); live=true; updateBounds(); right=upper; save(); render(); }
    function seek(value) {
        stop(); cursor=Math.max(lower,Math.min(upper,value)); live=cursor>=upper;
        save(); render();
    }
    function range(a,b) {
        const size=Math.max(1,Math.min(b-a,upper-lower));
        left=Math.max(lower,Math.min(a,upper-size)); right=left+size; save(); draw();
    }
    function step(direction) {
        const next=direction>0 ? steps.find(t=>t>cursor) : steps.findLast(t=>t<cursor);
        seek(next ?? (direction>0 ? upper : lower));
    }
    function frame(at) {
        if (playing) {
            const previous=Math.floor(cursor);
            cursor=Math.min(upper,cursor+(at-stamp)*speed/1000); stamp=at;
            if (cursor>=upper) { modeLive(); }
            else {
                if (Math.floor(cursor)!==previous) { render(); }
                frameId=requestAnimationFrame(frame);
            }
        }
    }
    function play() {
        if (playing) { stop(); save(); render(); }
        else {
            live=false; if (cursor>=upper) { cursor=left; }
            playing=true; stamp=performance.now(); save(); frameId=requestAnimationFrame(frame); render();
        }
    }
    function bind() {
        mounted=true;
        const axis=$("tsvg"), bar=$("zoom-bar");
        const focus=event=>{
            const rect=axis.getBoundingClientRect();
            return left+Math.max(0,Math.min(1,(event.clientX-rect.x)/rect.width))*(right-left);
        };
        const navigate=(a,b)=>{ stop(); range(a,b); };
        const fit=()=>navigate(lower,upper);
        const zoom=(factor,at)=>navigate(at-(at-left)/factor,at+(right-at)/factor);
        const first=()=>{ range(lower,lower+right-left); seek(lower); };
        $("first").onclick=first; $("back").onclick=()=>step(-1); $("fwd").onclick=()=>step(1);
        $("play").onclick=play; $("liveTag").onclick=modeLive;
        $("speed").onchange=event=>{
            if (event.target.value==="live") { modeLive(); event.target.value=String(speed); }
            else {
                speed=Number(event.target.value);
                try { sessionStorage.setItem("speed/wave/"+id,String(speed)); } catch { /* optional preference */ }
            }
        };
        $("tl-time").setAttribute("aria-label","Cursor time ("+browserZone+")");
        $("tl-time").onchange=()=>{
            const value=seconds($("tl-time").value,cursor);
            if (Number.isFinite(value)) {
                if (value<left || value>right) { range(value-(right-left)/2,value+(right-left)/2); }
                seek(value);
            }
        };
        axis.ondblclick=fit;
        axis.addEventListener("wheel",event=>{
            if (event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaX)>Math.abs(event.deltaY)) {
                event.preventDefault();
                const units=event.deltaMode===1 ? 16 : event.deltaMode===2 ? axis.clientWidth : 1;
                if (event.ctrlKey || event.metaKey) { zoom(Math.exp(Math.max(-1,Math.min(1,-event.deltaY*units*.002))),focus(event)); }
                else { const delta=(event.deltaX || event.deltaY)*units*(right-left)/axis.clientWidth; navigate(left+delta,right+delta); }
            }
        },{passive:false});
        let gesture;
        for (const host of [axis,bar]) {
            host.onpointerdown=event=>{
                if (event.button===0 && (host===axis || $("zoom-thumb").contains(event.target))) {
                    host.setPointerCapture(event.pointerId);
                    gesture={x:event.clientX,y:event.clientY,left,right,drag:false,edge:event.target.dataset.edge,scrub:event.target.id==="tcur"};
                }
            };
            host.onpointermove=event=>{
                if (host===axis) { axis.parentElement.title=fullClock(left)+" – "+fullClock(right)+" · "+fullClock(focus(event)); }
                if (gesture && host.hasPointerCapture(event.pointerId)) {
                    const dx=event.clientX-gesture.x;
                    gesture.drag ||= Math.hypot(dx,event.clientY-gesture.y)>=4;
                    if (gesture.scrub) { seek(focus(event)); }
                    else if (gesture.drag) {
                        const delta=dx*(host===bar ? upper-lower : gesture.left-gesture.right)/host.clientWidth;
                        if (gesture.edge==="start") { navigate(Math.max(lower,Math.min(gesture.right-1,gesture.left+delta)),gesture.right); }
                        else if (gesture.edge==="end") { navigate(gesture.left,Math.min(upper,Math.max(gesture.left+1,gesture.right+delta))); }
                        else { navigate(gesture.left+delta,gesture.right+delta); }
                    }
                }
            };
            host.onpointerup=event=>{ if (gesture && host===axis && !gesture.drag) { seek(focus(event)); } gesture=null; };
            host.onlostpointercapture=host.onpointercancel=()=>{ gesture=null; };
        }
        window.addEventListener("keydown",event=>{
            if (wave() && !event.target.closest("input,select,textarea") && !(event.key===" " && event.target.closest("button,a")) && !event.altKey && !event.ctrlKey && !event.metaKey) {
                const keys={ArrowLeft:()=>step(-1),ArrowRight:()=>step(1)," ":play,Home:first,End:modeLive,
                    "+":()=>zoom(1.25,cursor),"=":()=>zoom(1.25,cursor),"-":()=>zoom(.8,cursor),Z:()=>{ if (event.shiftKey) { fit(); } }};
                if (keys[event.key]) { event.preventDefault(); keys[event.key](); }
            }
        });
    }
    function open(value) {
        stop(); id=value; live=true;
        $("timeline").hidden=!wave();
        if (wave()) {
            if (!mounted) { bind(); }
            updateBounds(); left=lower; right=upper;
            const params=new URL(location.href).searchParams, at=Number(params.get("t"));
            if (params.has("t") && Number.isFinite(at)) { cursor=Math.max(lower,Math.min(upper,at)); live=cursor>=upper; }
            const saved=params.get("range")?.split(",").map(Number);
            if (saved?.length===2 && saved.every(Number.isFinite) && saved[0]<saved[1]) { left=Math.max(lower,saved[0]); right=Math.min(upper,saved[1]); }
            try { speed=Number(sessionStorage.getItem("speed/wave/"+id)) || 1000; } catch { speed=1000; }
            $("speed").value=String(speed); draw();
        }
    }
    function tick() { if (wave() && live) { render(); } }
    return {open,draw,tick,time:()=>!wave() ? currentTime() : live ? upper : cursor,playback:()=>Boolean(wave()) && !live};
})();
