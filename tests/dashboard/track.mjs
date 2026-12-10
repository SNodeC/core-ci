import assert from "node:assert/strict";
import {loadTimelineFixture} from "./timeline.mjs";

// Exercise native browser input rather than dispatching pointer events into the DOM.
export async function checkTrack(page) {
    await page.setViewport({width:1440,height:350});
    await loadTimelineFixture((expression)=>page.evaluate(expression));
    await page.evaluate(async()=>{
        await Timeline.open("overview");
        $("window-choice").value="since";
        $("since-time").value=localDate(130);
        $("since-time").dispatchEvent(new Event("change"));
    });
    await page.waitForFunction(()=>!$("timeline-notice").textContent && !$("since-time").hidden);
    const range=()=>page.evaluate(()=>new URL(location.href).searchParams.get("range")?.split(",").map(Number));
    const cursor=()=>page.evaluate(()=>new URL(location.href).searchParams.get("t"));
    const bounds=()=>page.evaluate(()=>[...document.querySelectorAll("h1,h2,#zoom-bar,#gridbox")].map(e=>e.getBoundingClientRect().top));
    const point=async(selector,fraction=.5)=>{
        const rect=await page.$eval(selector,el=>{
            el.scrollIntoView({block:"center"});
            const r=el.getBoundingClientRect();
            return {x:r.x,y:r.y,width:r.width,height:r.height};
        });
        return {x:Math.round(rect.x+rect.width*fraction), y:Math.round(rect.y+rect.height/2)};
    };
    const position=async(selector,fraction)=>{
        const {x,y}=await point(selector,fraction);
        await page.mouse.move(x,y);
        return {x,y};
    };
    const drag=async(selector,fraction,dx)=>{
        const {x,y}=await position(selector,fraction);
        await page.mouse.down();
        await page.mouse.move(x+dx,y,{steps:5});
        await page.mouse.up();
    };
    const keyWheel=async(key,dx,dy)=>{
        if (key) { await page.keyboard.down(key); }
        await page.mouse.wheel({deltaX:dx,deltaY:dy});
        if (key) { await page.keyboard.up(key); }
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    };
    const initialScroll=await page.evaluate(()=>scrollY);
    const initial=await bounds();
    assert(await page.$eval("#zoom-thumb",el=>el.offsetWidth < el.parentElement.offsetWidth));
    await position("#tsvg",.55);
    const scroll=await page.evaluate(()=>scrollY);
    await keyWheel(null,0,85);
    await page.waitForFunction(y=>scrollY!==y,{},scroll);
    assert.equal(await range(),undefined);
    let at=await position("#tsvg",.55);
    await page.mouse.click(at.x,at.y,{count:2});
    const full=await range();
    assert.equal(full[0],99);
    for (const modifier of ["Control","Meta"]) {
        await keyWheel(modifier,0,-300);
        const zoom=await range();
        assert(zoom[1]-zoom[0]<full[1]-full[0]);
        await page.keyboard.down("Shift");
        await page.keyboard.press("Z");
        await page.keyboard.up("Shift");
        assert.deepEqual(await range(),full);
    }
    if ((await page.browser().version()).includes("Chrome")) {
        const cdp=await page.createCDPSession();
        const pos=await position("#tsvg",.55);
        await cdp.send("Input.synthesizePinchGesture",{...pos,scaleFactor:1.75,gestureSourceType:"mouse"});
        await page.waitForFunction(([a,b])=>{
            const current=new URL(location.href).searchParams.get("range").split(",").map(Number);
            return current[1]-current[0]<b-a;
        },{},full);
        await cdp.detach();
        await page.mouse.click(pos.x,pos.y,{count:2});
    }
    await keyWheel("Control",0,-350);
    let last=await range();
    for (const [modifier,dx,dy] of [[null,75,0],["Shift",0,-65]]) {
        await keyWheel(modifier,dx,dy);
        const next=await range();
        assert.notEqual(next[0],last[0]);
        assert(Math.abs((next[1]-next[0])-(last[1]-last[0]))<=1);
        last=next;
    }
    await drag("#tsvg",.25,-65);
    assert((await range())[0]>last[0]);
    at=await position("#tsvg",.42);
    await page.mouse.click(at.x,at.y);
    const clicked=Number(await cursor());
    const clickView=await range();
    await drag("#tsvg",.65,3);
    assert.deepEqual(await range(),clickView);
    assert(Number(await cursor())>clicked);
    at=await position("#tsvg",.42);
    await page.mouse.click(at.x,at.y);
    const beforeDrag=await range();
    await drag("#tcur",.5,50);
    assert(Number(await cursor())>clicked);
    assert.deepEqual(await range(),beforeDrag);
    await drag("#zoom-thumb",.5,-50);
    const scrolled=await range();
    assert(scrolled[0]<beforeDrag[0]);
    await drag('[data-edge="start"]',.5,35);
    const start=await range();
    assert(start[0]>scrolled[0] && start[1]===scrolled[1]);
    await drag('[data-edge="end"]',.5,-35);
    const end=await range();
    assert(end[0]===start[0] && end[1]<start[1]);
    await page.keyboard.press("+");
    const closer=await range();
    assert(closer[1]-closer[0]<end[1]-end[0]);
    await page.keyboard.press("-");
    const farther=await range();
    assert(farther[1]-farther[0]>closer[1]-closer[0]);
    await page.keyboard.press("Home");
    assert.equal(await cursor(),"99");
    assert.equal((await range())[0],99);
    await page.keyboard.press("End");
    assert.equal(await cursor(),"live");
    assert(await page.$eval("#zoom-thumb",el=>Math.abs(el.getBoundingClientRect().right-el.parentElement.getBoundingClientRect().right)<=1));
    await page.evaluate(y=>window.scrollTo({top:y,behavior:"instant"}),initialScroll);
    assert.deepEqual(await bounds(),initial);
}

if (process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href) {
    const [url,browser,executablePath,userDataDir] = process.argv.slice(2);
    assert(["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname),"Use a local simulator");
    const {default:driver} = await import(process.env.PUPPETEER_MODULE || "puppeteer-core");
    const session = await driver.launch({browser,executablePath,userDataDir,headless:true,acceptInsecureCerts:true});
    try {
        const page=await session.newPage();
        await page.goto(url,{waitUntil:"domcontentloaded"});
        await page.waitForSelector(".fold");
        await checkTrack(page);
        console.log(await session.version(),"Timeline gestures passed");
    } finally { await session.close(); }
}
