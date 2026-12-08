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

async function follow(selector,title) {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await waitFor(`$("page-title").textContent === ${JSON.stringify(title)}`);
}
async function capture(page) {
    for (const [width,height] of [[1440,960],[1024,900],[390,844]]) {
        await command("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
        assert(await evaluate("document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight"),page+" overflows "+width);
        await shot(page+"-"+width);
    }
}
try {
    const {targetId} = await command("Target.createTarget",{url:"about:blank"});
    ({sessionId} = await command("Target.attachToTarget",{targetId,flatten:true}));
    await mkdir(screenshots,{recursive:true});
    await command("Page.navigate",{url:origin+"/"});
    await waitFor('document.querySelector(".statusline") && $("connection").textContent === "Live"');
    await evaluate("window.initialStream = events");
    assert(await evaluate('(async()=>{await document.fonts.ready;return [...document.fonts].some(f=>f.family==="Geist" && f.status==="loaded");})()',true));
    const archive = !publicationId;
    const repoLink = 'a[href^="#/repository/"]', releaseLink = 'td a[href^="#/release/"]', buildLink = 'a[href^="#/build/"]';
    const repos = await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(repoLink)}),a=>a.textContent)`);
    assert.deepEqual(repos,[...repos].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})));
    const repo = await evaluate(`decodeURIComponent(document.querySelector(${JSON.stringify(repoLink)}).hash.split("/")[2])`);
    const scope = await evaluate(`document.querySelector(${JSON.stringify(releaseLink)}).hash.slice(10)`);
    assert(!await evaluate('$("content").querySelector("button, dialog, input")'));
    await waitFor('!$("timeline-views").hidden && $("tl-matrix").tBodies.length');
    const chooseWindow = value => evaluate(`$("window-choice").value=${JSON.stringify(value)};$("window-choice").dispatchEvent(new Event("change"))`);
    await chooseWindow("all");
    await waitFor('new URL(location.href).searchParams.get("window")==="all" && !$("timeline-views").hidden');
    await evaluate('$("since-time").value="2099-01-01T00:00:00"');
    await chooseWindow("since");
    await waitFor('$("timeline-notice").textContent==="No builds in this window." && !$("timeline-views").hidden && !$("tl-matrix").tBodies[0].rows.length');
    await chooseWindow("active");
    await waitFor('!$("timeline-views").hidden && $("tl-matrix").querySelector(".tl-cell")');
    await capture("overview");
    const allBuilds = 'a[href="#/builds/all"]';
    const total = await evaluate(`parseInt(document.querySelector('${allBuilds}').textContent)`);
    await follow(allBuilds,"All builds");
    assert.equal(await evaluate('document.querySelectorAll("#content tbody tr").length'),total);
    await follow(".brand","Overview");
    const scoped = '#content td a[href^="#/builds/"]';
    await waitFor(`Array.from(document.querySelectorAll('${scoped}')).some(a=>Number(a.textContent)>0)`);
    const [stateURL,count,stateLabel] = await evaluate(`Array.from(document.querySelectorAll('${scoped}'),link=>
        [link.hash, Number(link.textContent), link.closest("table").tHead.rows[0].cells[link.parentElement.cellIndex].textContent])
        .find(([,n])=>n>0)`);
    const filteredRelease = stateURL.split("/").slice(3).join("/");
    assert(filteredRelease);
    await follow('a[href="'+stateURL+'"]',stateLabel);
    assert.equal(await evaluate('document.querySelectorAll("#content tbody tr").length'),count);
    assert(await evaluate(`Array.from(document.querySelectorAll('#content tbody a')).every(a=>a.hash.startsWith('#/build/${filteredRelease}/'))`));
    await follow(".brand","Overview");
    await follow(repoLink,repo);
    await capture("repository");
    await follow(releaseLink,scope);
    await waitFor('document.querySelector(".arches a")');
    await capture("release");
    const first = await evaluate('document.querySelector(".arches a").hash.slice(8)');
    await follow(".arches a",first);
    await waitFor('$("content").textContent.includes("Build record") && $("content").textContent.includes("Attempts")');
    assert.deepEqual(await evaluate('Array.from($("content").querySelectorAll("thead th"),th=>th.textContent)'),
        ["#","Dispatched","Claimed","Finished","Outcome","GitHub run"]);
    await capture("build");
    await waitFor('!$("timeline-views").hidden && $("tl-repos").firstChild');
    await evaluate('$("tl-first").click();$("tl-zoom-in").click();$("tl-repos").firstChild.click()');
    const viewState = '({href:location.href,time:$("tl-time").value,transform:$("tl-scene").getAttribute("transform"),fold:$("tl-repos").firstChild.getAttribute("aria-expanded")})';
    const linkedView = await evaluate(viewState);
    await command("Page.reload");
    await waitFor(`document.getElementById("page-title")?.textContent === ${JSON.stringify(first)} && $("content").textContent.includes("Dependencies")`);
    await waitFor('!$("timeline-views").hidden && $("tl-repos").firstChild');
    assert.deepEqual(await evaluate(viewState),linkedView);
    await evaluate("window.initialStream = events");
    await follow(".brand","Overview");
    const key = archive ? "published" : "waiting";
    await follow(`a[href="#/builds/${key}"]`,archive ? "Published" : "Waiting");
    await waitFor(`document.querySelector(${JSON.stringify(buildLink)})`);
    await capture("filtered");
    await follow(".brand","Overview");
    await waitFor(`document.querySelector('#tl-lanes a[href="#/publication"]')`);
    await follow('a[href="#/publication"]',"Publication");
    if (!archive) { assert(await evaluate(`$("content").querySelector('a[href$="/runs/${publicationRun}"]') !== null`)); }
    await capture("publication");
    await follow(".brand","Overview");
    await follow('a[href="#/dispatch"]',"Dispatch history");
    if (!archive) { assert.match(await evaluate('$("content").innerText'),/Fixture/); }
    await capture("dispatch");
    await follow(".brand","Overview");
    if (!archive) {
        const failed = await evaluate('document.querySelector("#attention tbody a").hash.slice(8)');
        await follow('#attention tbody a',failed);
        await waitFor('$("content").innerText.includes("Package tests failed")');
        assert.deepEqual(await evaluate('Array.from($("content").querySelectorAll("button"),b=>b.textContent)'),["Retry","Acknowledge"]);
        await capture("failed-build");
        await evaluate('[...$("content").querySelectorAll("button")].find(b=>b.textContent==="Acknowledge").click()');
        await waitFor('$("content").innerText.includes("Acknowledged") && ![...$("content").querySelectorAll("button")].some(b=>b.textContent==="Acknowledge")');
        await follow(".brand","Overview");
        assert.match(await evaluate('$("attention").innerText'),/Nothing needs attention/);
        await follow(`#tl-lanes a[href="#/build/${id}"]`,id);
        assert.match(await evaluate('$("content").innerText'),/Building/);
        await capture("running-build");
        assert(await evaluate("events === window.initialStream"));
        await evaluate('events.dispatchEvent(new Event("error"))');
        assert.equal(await evaluate('$("connection").textContent'),"Reconnecting…");
        await evaluate('events.dispatchEvent(new MessageEvent("patch",{lastEventId:String(sequence+2),data:"{}"}))');
        await waitFor('events !== window.initialStream && $("connection").textContent === "Live"');
    }
    await checkTimeline(evaluate,waitFor);
    console.log("Verified navigation, detail reload and captures at 1440, 1024 and 390.");
} finally {
    const exited = once(chrome,"exit");
    chrome.kill();
    await exited;
}
