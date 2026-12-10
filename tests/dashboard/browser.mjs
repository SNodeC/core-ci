import {checkTimeline} from "./timeline.mjs";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const [origin, profile, screenshots, id, publicationId, publicationRun] = process.argv.slice(2);
const chrome = spawn(process.env.CHROME_BIN || "google-chrome", [
    "--headless", "--no-first-run", "--disable-background-networking", "--ignore-certificate-errors",
    "--remote-debugging-pipe", "--window-size=1440,1080", "--user-data-dir=" + profile
], {stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"]});

const pending = new Map();
let number = 0, buffered = "", sessionId;
chrome.stdio[4].setEncoding("utf8").on("data", chunk => {
    const records = (buffered + chunk).split("\0");
    buffered = records.pop();
    for (const record of records) {
        const {id, result, error} = JSON.parse(record);
        if (pending.has(id)) {
            const {resolve, reject} = pending.get(id);
            pending.delete(id);
            if (error) {
                reject(new Error(error.message));
            } else {
                resolve(result);
            }
        }
    }
});

function command(method, params = {}) {
    const id = ++number;
    return new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject});
        chrome.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + "\0");
    });
}

async function evaluate(expression, awaitPromise = false) {
    const {result, exceptionDetails} = await command("Runtime.evaluate", {expression, returnByValue: true, awaitPromise});
    assert(!exceptionDetails, exceptionDetails?.exception?.description);
    return result.value;
}

async function waitFor(expression) {
    const until = Date.now() + 12000;
    let matched = false;
    while (!matched && Date.now() < until) {
        matched = await evaluate(expression);
        if (!matched) {
            await delay(100);
        }
    }
    if (!matched) {
        assert.fail(expression + "\n" + await evaluate("document.querySelector('main')?.innerText.slice(0,1600)"));
    }
}

async function shot(name) {
    const {cssContentSize: {width, height}} = await command("Page.getLayoutMetrics");
    const {data} = await command("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: true, clip: {x: 0, y: 0, width, height, scale: 1}
    });
    await writeFile(join(screenshots, name + ".png"), Buffer.from(data, "base64"));
}

async function route(hash) {
    await evaluate(`location.hash=${JSON.stringify(hash)}`);
    await waitFor(`location.hash===${JSON.stringify(hash)} && $("timeline-notice").textContent!== "Loading Timeline…"`);
}
const setWidth = width => command("Emulation.setDeviceMetricsOverride",{width,height:1000,deviceScaleFactor:1,mobile:false});
async function capture(page) {
    for (const width of [1440,900,760]) {
        await setWidth(width);
        await evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))');
        assert(await evaluate('document.querySelector("main").scrollWidth<=document.querySelector("main").clientWidth'),page+" exceeds "+width);
        if (page==="build" || page==="overview") {
            const grid = await evaluate(`(()=>{
                const table=$("tl-matrix"), cell=table.querySelector(".tl-cell"), row=cell.closest("tr");
                const x=Array.from(row.querySelector(".cells").children,e=>e.getBoundingClientRect().x);
                return {width:cell.offsetWidth,height:cell.offsetHeight,radius:getComputedStyle(cell).borderRadius,
                    pitch:x.slice(1).map((value,i)=>value-x[i]),grid:table.offsetWidth,
                    mode:[$("liveTag").offsetWidth,$("liveTag").offsetHeight]};
            })()`);
            assert.deepEqual([grid.width,grid.height,grid.radius],[14,14,"3px"]);
            assert(grid.pitch.every(p=>p===16));
            assert.equal(await evaluate('$("gridbox").getBoundingClientRect().top-$("track").getBoundingClientRect().bottom'),6);
            assert.equal(await evaluate('$("window-choice").closest("th").id'),"gname");
            assert.equal(grid.grid,924);
            await evaluate('$("back").click()');
            assert.deepEqual(await evaluate('[$("speed").offsetWidth,$("speed").offsetHeight]'),grid.mode);
            await evaluate('$("speed").value="live";$("speed").dispatchEvent(new Event("change"))');
        }
        await shot(page+"-live-"+width);
        await evaluate('$("back").click()');
        assert(await evaluate('!$("speed").hidden'));
        await shot(page+"-history-"+width);
    }
    await evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))');
}
async function checkStreamNavigation() {
    const {entries, currentIndex} = await command("Page.getNavigationHistory");
    await evaluate(`window.addEventListener("pagehide", () => {
        sessionStorage.setItem("stream-closed-on-leave", String(events.readyState === EventSource.CLOSED));
    }, {once:true})`);
    await command("Page.navigate", {url:"about:blank"});
    await waitFor('location.href==="about:blank"');
    await command("Page.navigateToHistoryEntry", {entryId:entries[currentIndex].id});
    await waitFor('document.querySelector(".fold") && events.readyState===EventSource.OPEN');
    assert.equal(await evaluate('sessionStorage.getItem("stream-closed-on-leave")'), "true");
}
async function checkLocalTimes() {
    await evaluate('$("back").click()');
    const shared = await evaluate('location.href');
    const instant = Number(new URL(shared).searchParams.get("t"));
    assert(Number.isSafeInteger(instant) && instant > 0);
    const samples = ["2026-01-15T12:00:00Z", "2026-07-15T12:00:00Z", "2026-10-25T01:15:00Z", "2026-11-01T06:15:00Z"];
    for (const [zone, localHours] of [
        ["Europe/Vienna", ["13:00", "14:00", "02:15", "07:15"]],
        ["America/New_York", ["07:00", "08:00", "21:15", "01:15"]]
    ]) {
        await command("Emulation.setTimezoneOverride", {timezoneId:zone});
        await command("Page.navigate", {url:shared});
        await waitFor('document.querySelector(".fold") && $("tl-time").value');
        assert.equal(await evaluate('location.href'), shared);
        const date = new Intl.DateTimeFormat("sv-SE", {timeZone:zone, dateStyle:"short", timeStyle:"medium", hourCycle:"h23"});
        assert.equal(await evaluate('$("tl-time").value'), date.format(instant * 1000).replace(" ", "T").slice(0,instant%60 ? 19 : 16));
        for (const [i, iso] of samples.entries()) {
            const stamp = await evaluate("timeFact("+ Date.parse(iso)/1000 +").title");
            assert.equal(stamp.slice(11,16), localHours[i], zone+" "+iso);
            assert(stamp.endsWith(" ("+zone+")"));
        }
        const repeatedHour = Date.parse(samples[zone==="Europe/Vienna" ? 2 : 3])/1000;
        const since = new URL(shared);
        since.searchParams.set("window", repeatedHour);
        await command("Page.navigate", {url:since.href});
        await waitFor('typeof $==="function" && !$("since-time").hidden && $("since-time").value');
        assert.equal(await evaluate('$("since-time").value'), date.format(repeatedHour*1000).replace(" ", "T").slice(0,16));
        await evaluate('$("since-time").dispatchEvent(new Event("change"))');
        assert.equal(await evaluate('new URL(location.href).searchParams.get("window")'), String(repeatedHour));
    }
    await command("Page.navigate", {url:shared});
    await waitFor('document.querySelector(".fold") && $("tl-time").value');
    await evaluate('$("speed").value="live";$("speed").dispatchEvent(new Event("change"))');
}
try {
    const {targetId} = await command("Target.createTarget",{url:"about:blank"});
    ({sessionId} = await command("Target.attachToTarget",{targetId,flatten:true}));
    await command("Emulation.setTimezoneOverride",{timezoneId:"America/Los_Angeles"});
    await mkdir(screenshots,{recursive:true});
    await command("Page.navigate",{url:origin+"/"});
    await waitFor('typeof $==="function" && document.querySelector(".fold")');
    await checkStreamNavigation();
    await checkLocalTimes();
    await evaluate("window.initialStream=events");
    assert.deepEqual(await evaluate('Array.from($("tl-counts").children,b=>b.dataset.key).filter(s=>s!=="unavailable")'),
        ["Published","To publish","Building","Queued","Waiting","Blocked","Failed","Unsupported"]);
    assert.equal(await evaluate('document.querySelector(".dot.d7").textContent'),"–");
    const midnight=await evaluate('new Date(currentTime()*1000).setHours(0,0,0,0)/1000');
    const beforeMidnight=await evaluate('timeFact('+String(midnight-1)+')');
    const afterMidnight=await evaluate('timeFact('+String(midnight)+')');
    assert.match(beforeMidnight.text,/^\d{4}-\d{2}-\d{2} 23:59 .+/);
    assert.match(afterMidnight.text,/^00:00 .+/);
    assert.match(afterMidnight.title,/^\d{4}-\d{2}-\d{2} 00:00:00 .+/);
    assert(await evaluate('(async()=>{await document.fonts.ready;return [...document.fonts].some(f=>f.family==="Geist" && f.status==="loaded");})()',true));
    await evaluate('$("window-choice").value="since";$("since-time").value="2099-01-01T00:00:00";$("window-choice").dispatchEvent(new Event("change"))');
    await waitFor('$("timeline-notice").textContent==="No builds in this window." && !$("tl-matrix").tBodies[0].rows.length');
    await evaluate('$("window-choice").value="all";$("window-choice").dispatchEvent(new Event("change"))');
    await waitFor('document.querySelector(".fold")');
    await evaluate('document.querySelectorAll(".fold").forEach(b=>b.click())');
    const repoLink = 'td.name a[href^="#/repository/"]', releaseLink = 'td.name a[href^="#/release/"]';
    const [repo,release] = await evaluate(`[document.querySelector('${repoLink}').hash,document.querySelector('${releaseLink}').hash]`);
    const supported = await evaluate('document.querySelectorAll(".tl-cell:not([data-state=Unsupported])").length');
    assert(supported>0);
    const unsupported = await evaluate('document.querySelectorAll(".tl-cell[data-state=Unsupported]").length');
    if (publicationId) { assert(unsupported>0); }
    const progress = await evaluate('[...document.querySelectorAll("tr:has(.pipe)")].map(r=>Number(r.cells[1].querySelector(".num").firstChild.textContent.split("/")[1])).reduce((a,b)=>a+b,0)');
    assert.equal(progress,supported);
    await evaluate('document.querySelector("#tl-counts [data-key=Unsupported]").click()');
    assert(await evaluate('document.querySelectorAll(".tl-cell.dim").length')===supported);
    await evaluate('document.querySelector("#tl-counts [data-key=Unsupported]").click()');
    await evaluate(`document.querySelector('${repoLink}').focus()`);
    assert.match(await evaluate('$("tip").innerText'),/Unsupported/);
    await evaluate('document.activeElement.blur()');
    await capture("overview");
    await route(repo);
    await waitFor('!$("admit").hidden && $("dbody").textContent.includes("Pinned declaration")');
    assert(await evaluate('$("dl").hidden'));
    await capture("repository");
    await route(release);
    await waitFor('document.querySelector(".release-record") && document.querySelector(".tl-cell")');
    await capture("release");
    await route("#/build/"+id);
    await waitFor('document.querySelector(".attempts table") && !$("build-actions").hidden');
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".attempts th"),th=>th.textContent)'),
        ["#","Dispatched","Claimed","Finished","Outcome","GitHub run"]);
    assert(await evaluate('$("dg").hidden && $("dd").open && $("tl-counts").innerText.includes("Dispatched")'));
    const detailReads = await evaluate(`(async()=>{
        performance.clearResourceTimings();
        await render();
        return performance.getEntriesByType("resource").filter(r=>new URL(r.name).pathname.startsWith("/api/dashboard/items/")).length;
    })()`,true);
    assert.equal(detailReads,0,"repainting the selected build fetched its details");
    await capture("build");
    await route("#/publication");
    await waitFor('document.querySelector(".publication-record") && !$("restore-actions").hidden');
    if (publicationId) {
        assert(await evaluate(`Boolean(document.querySelector('a[href$="/runs/${publicationRun}"]')) && document.querySelectorAll(".tl-cell.in-plan").length>0`));
    }
    await capture("publication");
    await route("#/dispatch");
    assert(await evaluate('$("timeline").hidden && !$("dispatch-list").hidden'));
    await route("#/");
    await waitFor('document.querySelector(".fold")');
    if (publicationId) {
        await evaluate('$("select-all").click()');
        assert(await evaluate('!$("liveTag").hidden && !$("ack-selected").disabled'));
        assert(await evaluate('!$("attRows").querySelector("[data-key=retry]").disabled'));
        const failed = await evaluate('$("attention").querySelector("a").hash');
        await route(failed);
        await waitFor('$("build-actions").querySelector("[data-key=acknowledge]")?.getAttribute("aria-disabled")==="false"');
        await evaluate('$("first").click()');
        const disabled = 'document.querySelector("#build-actions [data-key=acknowledge]")';
        assert.equal(await evaluate(disabled+'.getAttribute("aria-disabled")'),"true");
        assert.equal(await evaluate(disabled+'.title'),"acts on the current state — return to Live");
        await evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))');
        await waitFor(disabled+'.getAttribute("aria-disabled")==="false" && !$("liveTag").hidden');
        await evaluate(disabled+'.click()');
        await waitFor('$("dbody").textContent.includes("Acknowledged") && '+disabled+'.getAttribute("aria-disabled")==="true"');
        await route("#/");
        await waitFor('$("attention").textContent.includes("Nothing needs attention")');
    }
    await evaluate('$("back").click();$("speed").value="10";$("speed").dispatchEvent(new Event("change"));document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}));$("back").click()');
    assert.equal(await evaluate('$("speed").value'),"10");
    await evaluate('window.historyBeforeReconnect=performance.getEntriesByType("resource").filter(e=>e.name.includes("/timeline/")).length;events.dispatchEvent(new MessageEvent("patch",{lastEventId:snapshot.run+":"+(snapshot.version+2),data:"{}"}))');
    await waitFor('events!==initialStream && $("connection").textContent==="Live" && !$("timeline-notice").textContent');
    assert.equal(await evaluate('performance.getEntriesByType("resource").filter(e=>e.name.includes("/timeline/")).length'),await evaluate("historyBeforeReconnect"));
    assert.equal(await evaluate('$("speed").value'),"10");
    await checkTimeline(evaluate,waitFor,setWidth);
    console.log("Verified page template, recorded history, filters, attempt actions, navigation and playback at 1440 and 760.");
} finally {
    const exited = once(chrome,"exit");
    chrome.kill();
    await exited;
}
