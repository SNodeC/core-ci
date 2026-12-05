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
    assert(matched, expression);
}

async function shot(name) {
    const {cssContentSize: {width, height}} = await command("Page.getLayoutMetrics");
    const {data} = await command("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: true, clip: {x: 0, y: 0, width, height, scale: 1}
    });
    await writeFile(join(screenshots, name + ".png"), Buffer.from(data, "base64"));
}

async function checkWheel() {
    const bounds = () => evaluate(`[...document.querySelectorAll("body > header,.primary > .card,.card-head,.service")].flatMap(e => {
        const r=e.getBoundingClientRect(); return [r.left,r.top,r.right,r.bottom];
    })`);
    const before = await bounds();
    const [x,y,overflow] = await evaluate(`(() => {
        const pane=document.querySelector(".activity"), r=pane.getBoundingClientRect();
        pane.scrollTop=0; return [r.left+r.width/2,r.top+r.height/2,pane.scrollHeight>pane.clientHeight];
    })()`);
    await command("Input.dispatchMouseEvent",{type:"mouseWheel",x,y,deltaX:0,deltaY:360});
    if (overflow) {
        try { await waitFor('document.querySelector(".activity").scrollTop > 0'); }
        catch (error) {
            const hit = await evaluate(`[innerWidth, innerHeight, document.elementFromPoint(${x},${y})?.outerHTML.slice(0,200),document.querySelector(".activity").getBoundingClientRect().toJSON()]`);
            throw new Error(JSON.stringify(hit), {cause:error});
        }
    }
    await delay(120);
    assert.deepEqual(await bounds(),before,"wheel moved the card frame, controls, header or footer");
    await evaluate('document.querySelector(".activity").scrollTop=0');
}

async function checkScroll(view) {
    const reviewSizes = [[1440,960],[760,1024],[390,844]];
    const sizes = view === "overview" ? [...reviewSizes,[701,900],[601,900],[600,900],[320,760]] : reviewSizes;
    for (const [width,height] of sizes) {
        await command("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
        await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",true);
        const box = await evaluate(`(() => {
            const pane = document.querySelector(".activity"), head = document.querySelector("body > header"), foot = document.querySelector(".service");
            const width = pane.clientWidth;
            pane.style.overflowY = "scroll";
            const sameWidth = width === pane.clientWidth;
            pane.style.overflowY = "";
            pane.scrollTop = pane.scrollHeight;
            const result = [window.scrollY,head.getBoundingClientRect().top,foot.getBoundingClientRect().bottom,sameWidth,
                pane.scrollTop === pane.scrollHeight-pane.clientHeight,document.documentElement.scrollWidth];
            pane.scrollTop = 0;
            return result;
        })()`);
        assert.deepEqual(box,[0,0,height,true,true,width], view+" "+width+" scroll bounds");
        assert(await evaluate('[$("connection"),$("stamp")].every(e => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().right <= innerWidth)'));
        if (view === "repository") {
            assert(await evaluate(`(() => {
                const b = [...$("attention").querySelectorAll("button")].find(el => el.textContent === "Acknowledge");
                const r = b.getBoundingClientRect();
                return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === b;
            })()`), view+" "+width+" Acknowledge must be visible and clickable");
        }
        if (view === "overview") {
            assert(await evaluate(`[...document.querySelectorAll("#table td")].every(cell => {
                const r=cell.getBoundingClientRect(), container=cell.closest(".activity").getBoundingClientRect();
                return !r.width || (r.left>=container.left-1 && r.right<=container.right+1 && cell.scrollWidth <= cell.clientWidth+1);
            })`),view+" "+width+" visible job columns");
        }
        await checkWheel();
        if (reviewSizes.some(size => size[0] === width)) { await shot(view+"-"+width); }
    }
    await command("Emulation.setDeviceMetricsOverride",{width:1440,height:960,deviceScaleFactor:1,mobile:false});
}

try {
    const {targetId} = await command("Target.createTarget", {url: "about:blank"});
    ({sessionId} = await command("Target.attachToTarget", {targetId, flatten: true}));
    await mkdir(screenshots, {recursive: true});
    await command("Page.navigate", {url: origin + "/"});
    await waitFor('document.querySelector("#connection").textContent === "Live" && document.querySelectorAll(".metric").length === 6');
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".metric .label")].map(el => el.textContent)'),
        ["Waiting","Queued","Building","To publish","Published","Failed"]);
    const failedCard = 'document.querySelector("[data-filter=failed]")';
    const hint = failedCard + ".lastChild.textContent";
    await evaluate("window.failureCard = " + failedCard);
    assert(!await evaluate('document.querySelector("main").textContent.includes("result reported, run completing")'));
    assert.equal(await evaluate(hint),"↳ from Building · needs review");
    for (const [key,singular,plural] of [["waiting","waits for a dependency","wait for dependencies"],
            ["active","holds a slot on GitHub","hold one slot each on GitHub"],
            ["failed","↳ from Building · needs review","↳ from Building · need review"]]) {
        const sample = await evaluate(`rows.find(i => category(i) === ${JSON.stringify(key)})`);
        assert(sample,key);
        for (const [n,words] of [[1,singular],[2,plural]]) {
            const hint = await evaluate(`(() => {
                const before = rows;
                rows = Array(${n}).fill(${JSON.stringify(sample)});
                renderMetrics();
                const value = document.querySelector("[data-filter=${key}] small").textContent;
                rows = before;
                renderMetrics();
                return value;
            })()`);
            assert.equal(hint,words);
        }
    }
    assert.equal(await evaluate('Number(document.querySelector("[data-filter=active] strong").textContent) + snapshot.slots.filter(s => s.kind !== "build").length'),3);
    for (const [durations, expected] of [[[10, 100], "next slot in ~1m"], [[10, 12], "next slot any moment"], [[10,null], ""]]) {
        const estimate = await evaluate(`(() => {
            const saved = snapshot;
            snapshot = {...saved, paused:false, capacity:2, slots:${JSON.stringify(durations)}.map(d => ({
                kind:"build", stage:"running", since:currentTime()-30, previous_seconds:d
            }))};
            const hint = slotEstimate(1);
            snapshot = saved;
            return hint;
        })()`);
        assert.equal(estimate,expected);
    }
    await evaluate(failedCard + ".click()");
    assert.equal(await evaluate('$("list-title").textContent'),"Failed");
    assert(await evaluate('Boolean(document.querySelector(".release-links a")) && !document.querySelector(".build-matrix")'));
    await evaluate('$("attention").querySelector("a.review").click()');
    await waitFor('location.search === "?view=failed" && $("list-title").textContent === "Failed"');
    await evaluate("history.back()");
    await waitFor('$("list-title").textContent.startsWith("Active jobs")');
    const failureGroup = '[...$("attention").querySelectorAll("details")].find(d => d.textContent.includes("Package tests failed"))';
    assert.equal(await evaluate('$("attention").querySelector("details,button")'),null);
    const publication = `document.querySelector('a[href$="/actions/runs/${publicationRun}"]')`;
    assert.match(await evaluate(`${publication}.closest("tr").textContent`),/Publication 1 · 1 build · 0 more in the next publication/);
    const queued = `[...document.querySelectorAll("#table tr")].find(tr => tr.querySelector(".dot.active") && tr.querySelector('a[href*="/actions/runs/"]'))`;
    await waitFor(`Boolean(${queued}?.querySelector("a[href*='/actions/runs/']"))`);
    const duration = `${queued}.querySelector("time")`;
    const before = await evaluate(`${duration}.textContent`);
    assert.match(before,/\d+s$/);
    assert.match(await evaluate(`${duration}.title`),/ UTC$/);
    await waitFor(`${duration}.textContent !== ${JSON.stringify(before)}`);
    assert.equal(await evaluate('$("list-title").textContent'),"Active jobs · 3");
    await checkScroll("overview");

    const firstSnapshot = () => evaluate(`new Promise((resolve, reject) => {
        const stream = new EventSource("/events");
        let opened;
        stream.onopen = () => { opened = performance.now(); };
        stream.onerror = () => { stream.close(); reject(new Error("Snapshot stream failed")); };
        stream.addEventListener("snapshot", () => { stream.close(); resolve(performance.now() - opened); });
    })`, true);
    // Opening the second stream just after the first snapshot exposes a tick-bound initial send.
    await firstSnapshot();
    assert(await firstSnapshot() < 750, "initial snapshot waited for the one-second update timer");
    await evaluate("window.initialStream = events");
    const cell = `document.querySelector('[data-item="${id}"]')`;
    const params = new URLSearchParams({repository:"owner/a"});
    await evaluate('Array.from($("metrics").children).find(b => b.textContent.includes("Waiting")).click()');
    await waitFor('document.querySelector(".release-links a[href*=ready], .release-links a[href*=waiting]")');
    assert(await evaluate('[...document.querySelectorAll(".release-links a")].every(a => a.pathname === "/repository.html" && a.search.includes("view=waiting"))'));
    assert.equal(await evaluate('document.querySelector(".build-matrix,.family")'),null);
    await checkScroll("waiting");
    await evaluate('document.querySelector("#repo-nav").click()');
    await waitFor('document.querySelectorAll(".repo-overview").length > 1');
    assert.equal(await evaluate('location.pathname'),"/repository.html");
    assert.equal(await evaluate('document.querySelector(".repo-overview").dataset.repo'),"owner/a");
    assert.match(await evaluate('document.querySelector(".repo-overview").innerText'),/1 Failed/);
    await checkScroll("repositories");
    const first = 'document.querySelector(".repo-overview")';
    assert.match(await evaluate(`${first}.innerText`),/Current release · 1\.1\.0/);
    assert.deepEqual(await evaluate(`Array.from(${first}.querySelectorAll(".older-release"),a=>a.textContent)`),["1.0.0 in progress"]);
    await evaluate(`${first}.querySelector(".repo-primary").click()`);
    await waitFor('document.body.dataset.page === "repository" && location.search.includes("version=1.1.0")');
    await evaluate('window.history.back()');
    await waitFor('document.querySelector(".older-release")');
    await evaluate('document.querySelector(".older-release").click()');
    await waitFor(`Boolean(${cell})`);
    assert(await evaluate("events === window.initialStream"));
    await evaluate("window.history.back()");
    await waitFor('document.body.dataset.page === "directory"');
    await evaluate("window.history.forward()");
    await waitFor(`Boolean(${cell})`);
    assert(await evaluate("events === window.initialStream"));
    assert.equal(await evaluate('document.querySelector(".family h3").textContent'),"Test Linux");
    const filterGeometry = await evaluate(`(() => {
        const pane = document.querySelector(".activity"), geometry = () => [pane.clientWidth,$("metrics").getBoundingClientRect().left,$("stamp").getBoundingClientRect().right];
        const frame = pane.closest(".layout"), originalHeight = pane.clientHeight, filter = document.querySelector('[data-filter="published"]');
        const longHeight = $("table").offsetHeight;
        filter.click();
        const shortHeight = $("table").offsetHeight, overhead = frame.offsetHeight-pane.clientHeight;
        filter.click();
        frame.style.flex = "0 0 "+Math.ceil(overhead+(shortHeight+longHeight)/2)+"px";
        const before = geometry(), long = pane.scrollHeight > pane.clientHeight;
        filter.click();
        const after = geometry(), short = pane.scrollHeight <= pane.clientHeight;
        filter.click();
        frame.style.flex = "";
        return {before,after,long,short,restored:pane.clientHeight===originalHeight};
    })()`);
    assert.deepEqual(filterGeometry.after,filterGeometry.before);
    assert(filterGeometry.long && filterGeometry.short && filterGeometry.restored,JSON.stringify(filterGeometry));
    await waitFor(`Boolean(${failureGroup})`);
    assert(await evaluate(`${failureGroup}.open`));
    assert(await evaluate('$("connection").closest("header").contains($("stamp")) && getComputedStyle($("connection"),"::before").backgroundColor === "rgb(102, 239, 158)"'));
    assert.match(await evaluate(`${failureGroup}.innerText`),/Package tests failed/);
    assert.deepEqual(await evaluate(`Array.from(${failureGroup}.querySelectorAll("button"), b => b.textContent)`),["Retry","Acknowledge"]);
    await checkScroll("repository");
    await evaluate(`${cell}.click()`);
    await waitFor('document.querySelector("#build-detail details a.external")');
    assert.equal(await evaluate('document.querySelector("#build-detail details h4").textContent'), "Built with");
    assert.match(await evaluate(`${cell}.textContent`),/Building/);
    await shot("build-detail");
    await evaluate('$("build-detail").close()');
    const failed = 'document.querySelector(".state-cell.failed")';
    await evaluate(`${failed}.click()`);
    const failedId = await evaluate('$("build-detail").dataset.item');
    await waitFor('document.querySelector("#build-detail details")');
    assert(await evaluate('!document.querySelector("#build-detail details").open'));
    await evaluate(`window.preserved = ${cell}`);
    const failedRow = await evaluate("({...byId.get("+JSON.stringify(failedId)+")})");
    await evaluate('[...$("build-detail").querySelectorAll("button")].find(b => b.textContent === "Acknowledge").click()');
    await waitFor('$("build-detail").innerText.toLowerCase().includes("acknowledged")');
    assert.equal(await evaluate('$("attention").textContent.includes("Package tests failed")'),false);
    assert(await evaluate(`Boolean(document.querySelector('[data-item="${failedId}"].failed'))`));
    assert.equal(await evaluate(hint),"none · branches from Building");
    assert.equal(await evaluate(failedCard+".classList.contains('needs-review')"),false);
    assert.equal(await evaluate('$("attention").querySelector(".review")'),null);
    const repositorySession = sessionId;
    const historyUrl = await evaluate("location.href");
    const historyTab = await command("Target.createTarget", {url: origin + "/repository.html"});
    ({sessionId} = await command("Target.attachToTarget", {targetId:historyTab.targetId, flatten:true}));
    await waitFor('document.querySelector(".repo-overview") && $("connection").textContent === "Live"');
    assert.doesNotMatch(await evaluate('document.querySelector("[data-repo=\'owner/a\'] .repo-states").textContent'),/Failed/);
    await command("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:false});
    await command("Page.navigate",{url:historyUrl});
    const historicCell = `document.querySelector('[data-item="${failedId}"].failed')`;
    await waitFor(historicCell);
    assert.match(await evaluate(historicCell+'.closest(".platform-release").querySelector("summary").textContent'),/1 Failed/);
    sessionId = repositorySession;
    await command("Target.closeTarget",{targetId:historyTab.targetId});
    await evaluate('[...$("build-detail").querySelectorAll("button")].find(b => b.textContent === "Retry").click()');
    await waitFor(`!document.querySelector('[data-item="${failedId}"].failed')`);
    assert(await evaluate(`window.preserved === ${cell}`));
    await waitFor(hint+' === "none · branches from Building"');
    assert(await evaluate("window.failureCard === "+failedCard+" && !window.failureCard.classList.contains('needs-review')"));
    assert.equal(await evaluate("getComputedStyle(window.failureCard).transitionDuration.split(',')[0]"),"0.4s");
    await command("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    assert.equal(await evaluate("getComputedStyle(window.failureCard).transitionDuration"),"0s");
    assert.equal(await evaluate("getComputedStyle(window.failureCard).backgroundColor"),"rgb(255, 255, 255)");
    // Replay the captured failed row through EventSource. The gap below reloads the committed snapshot.
    await evaluate(`events.dispatchEvent(new MessageEvent("patch",{lastEventId:String(sequence+1),data:JSON.stringify({
        version:snapshot.version+1,generated_at:snapshot.generated_at,items:{failed:${JSON.stringify(failedRow)}}})}))`);
    await waitFor(hint+' === "↳ from Building · needs review"');
    assert(await evaluate("window.failureCard === "+failedCard+" && window.failureCard.classList.contains('needs-review')"));
    assert.equal(await evaluate("getComputedStyle(window.failureCard).backgroundColor"),"rgb(255, 241, 241)");
    await command("Emulation.setEmulatedMedia",{features:[]});
    await evaluate('events.dispatchEvent(new Event("error"))');
    assert(await evaluate('document.body.classList.contains("stale") && $("connection").textContent === "Reconnecting…"'));
    await shot("stale-connection");
    assert(await evaluate('$("connection").textContent === "Reconnecting…" && getComputedStyle($("connection"),"::before").backgroundColor === "rgb(255, 142, 136)"'));
    await evaluate(`events.dispatchEvent(new MessageEvent("patch", {data:'{}', lastEventId:String(sequence + 2)}))`);
    await waitFor(`events !== window.initialStream && sequence > 0 && Boolean(${cell}) && $("connection").textContent === "Live"`);

    const item = id.split("/");
    for (const [key, value] of Object.entries({package: item[0], version: item[1], target: item[2], revision: "1"})) {
        params.set(key, value);
    }
    await command("Page.navigate", {url: origin + "/?" + params + "#attempt-1"});
    await waitFor(`document.getElementById(${JSON.stringify(id + "/1#attempt-1")})?.open === true`);
    await evaluate('document.querySelector("#build-detail .tool").click()');
    assert(await evaluate('!location.hash && !new URLSearchParams(location.search).has("target")'));
    await command("Page.reload");
    await waitFor('document.querySelector(".state-cell") && $("connection").textContent === "Live"');
    assert(await evaluate('!$("build-detail").open && new URLSearchParams(location.search).get("version")==="1.0.0"'));
    params.set("revision", "99");
    params.set("ci_commit", "a".repeat(40));
    params.set("identity", "c".repeat(64));
    await command("Page.navigate", {url: origin + "/?" + params});
    await waitFor('Array.from(document.querySelectorAll("#build-detail h2")).some(h => h.textContent === "Historical output, no longer retained")');
    const card = 'document.querySelector("#build-detail section")';
    assert(await evaluate(`${card}.innerText.includes("1.0.0-99") && ${card}.innerText.includes("${"c".repeat(64)}")`));
    assert(await evaluate(`${card}.querySelector('a[href$="/commit/${"a".repeat(40)}"]') !== null`));
    console.log("Dashboard overview, publication run link, elapsed time, repository and historical fallback passed");
} finally {
    const exited = once(chrome, "exit");
    chrome.kill();
    await exited;
}
