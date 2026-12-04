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

try {
    const {targetId} = await command("Target.createTarget", {url: "about:blank"});
    ({sessionId} = await command("Target.attachToTarget", {targetId, flatten: true}));
    await mkdir(screenshots, {recursive: true});
    await command("Page.navigate", {url: origin + "/"});
    await waitFor('document.querySelectorAll(".overview > section").length === 3');
    assert(await evaluate('document.querySelector(".overview").innerText.includes("Ready now, as of")'));
    assert(await evaluate('document.querySelector(".overview").innerText.includes("No publication waiting")'));
    assert(await evaluate('document.querySelector(".overview button").textContent === "Retry"'));
    assert(await evaluate('document.querySelector(".overview").innerText.includes("Package tests failed")'));
    assert.equal(await evaluate('getComputedStyle(document.querySelector("header")).backgroundColor'), "rgb(20, 35, 57)");
    const queued = 'Array.from(document.querySelectorAll(".overview section:first-child li")).find(row => row.textContent.includes("queued on GitHub"))';
    await waitFor(`Boolean(${queued}?.querySelector("a[href*='/actions/runs/']"))`);
    const duration = `${queued}.querySelector("time")`;
    const before = await evaluate(`${duration}.textContent`);
    assert.match(before, /\d+s$/);
    assert.match(await evaluate(`${duration}.title`), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
    await waitFor(`${duration}.textContent !== ${JSON.stringify(before)}`);
    const publication = `document.querySelector('.overview section:first-child a[href$="/actions/runs/${publicationRun}"]')`;
    assert.equal(await evaluate(`${publication}.textContent`), "Publication " + publicationId);
    assert.match(await evaluate(`${publication}.closest("li").textContent`), / · running · 1 item · \d+s$/);
    const blockerRows = await evaluate(`Array.from(document.querySelectorAll(".overview section:last-child > ul:first-of-type > li"),
        row => [row.textContent, row.querySelectorAll("a").length])`);
    assert.equal(blockerRows.length, 11);
    assert.deepEqual(blockerRows.at(-1), ["2 more", 0]);
    assert.deepEqual(blockerRows.slice(0, 10).map(([, links]) => links), Array(10).fill(3));
    assert(blockerRows.some(([row]) => row === "a/1.0.0/t1 · build running → b/1.0.0/t1, c/1.0.0/t1"));
    await shot("overview");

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
    const target = JSON.stringify(id);
    const targetRow = `document.getElementById(${target})`;
    const params = new URLSearchParams({repository: "owner/a"});
    await evaluate('document.querySelector(\'nav a[href="/?' + params + '"]\').click()');
    await waitFor(`Boolean(${targetRow})`);
    assert(await evaluate("events === window.initialStream"));
    await evaluate("window.history.back()");
    await waitFor('document.querySelector(".overview") !== null');
    await evaluate("window.history.forward()");
    await waitFor(`Boolean(${targetRow})`);
    assert(await evaluate("events === window.initialStream"));
    assert(await evaluate('!document.getElementById("release-0.9.0").open'));
    assert(await evaluate(`!${targetRow}.querySelector("details").open`));
    await evaluate(`${targetRow}.querySelector("summary").click()`);
    await waitFor(`Boolean(${targetRow}.querySelector("details details a[href*='/actions/runs/']"))`);
    await shot("repository");
    const failed = 'document.querySelector(".repository article:has(button)")';
    const failedId = await evaluate(`${failed}.id`);
    const rowAfter = `document.getElementById(${JSON.stringify(failedId)})`;
    await evaluate(`${failed}.querySelector("summary").click()`);
    const completed = `${failed}.querySelector(":scope > details > div > details")`;
    await waitFor(`Boolean(${completed})`);
    assert(await evaluate(`!${completed}.open`));
    const original = await evaluate(`${failed}.querySelector("h3 a").href`);
    await evaluate(`window.preserved = ${targetRow}.querySelector("details");`);
    await evaluate(`${failed}.querySelector("button").click()`);
    await waitFor(`${rowAfter} && !${rowAfter}.querySelector("button")`);
    assert(await evaluate(`${rowAfter}.querySelector("h3 a").href`) === original);

    assert(await evaluate(`${targetRow}.querySelector("details") === window.preserved && window.preserved.open`));
    await evaluate(`events.dispatchEvent(new MessageEvent("patch", {data:'{}', lastEventId:String(sequence + 2)}))`);
    await waitFor(`events !== window.initialStream && sequence > 0 && Boolean(${targetRow}) && document.querySelector("#connection").textContent === "Live"`);

    const item = id.split("/");
    for (const [key, value] of Object.entries({package: item[0], version: item[1], target: item[2], revision: "1"})) {
        params.set(key, value);
    }
    await command("Page.navigate", {url: origin + "/?" + params + "#attempt-1"});
    await waitFor(`document.getElementById(${JSON.stringify(id + "/1#attempt-1")})?.open === true`);
    params.set("revision", "99");
    params.set("ci_commit", "a".repeat(40));
    params.set("identity", "c".repeat(64));
    await command("Page.navigate", {url: origin + "/?" + params});
    await waitFor('document.querySelector("#work h2")?.textContent === "Historical output, no longer retained"');
    const card = 'document.querySelector("#work > div section")';
    assert(await evaluate(`${card}.innerText.includes("1.0.0-99") && ${card}.innerText.includes("${"c".repeat(64)}")`));
    assert(await evaluate(`${card}.querySelector('a[href$="/commit/${"a".repeat(40)}"]') !== null`));
    console.log("Dashboard overview, publication run link, elapsed time, repository and historical fallback passed");
} finally {
    const exited = once(chrome, "exit");
    chrome.kill();
    await exited;
}
