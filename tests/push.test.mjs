// While pixie is on screen its window tells the news and the device shows no notification; otherwise the device does.
//   node tests/push.test.mjs [another sw.js]
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const file = process.argv[2] || new URL("../sw.js", import.meta.url);
const CHROME = "Mozilla/5.0 Chrome/140.0 Safari/537.36", SAFARI = "Mozilla/5.0 Version/18.0 Safari/605.1.15";

async function push(windows, data, ua = CHROME) {
    const on = {}, shown = [], got = [];
    let badge = 0;
    const self = {
        addEventListener: (k, f) => (on[k] = f),
        location: { origin: "https://pixie.test" },
        navigator: { userAgent: ua, setAppBadge: async () => void badge++ },
        registration: {
            scope: "https://pixie.test/",
            showNotification: async (title, o) => shown.push({ title, tag: o.tag, close() { shown.splice(shown.indexOf(this), 1); } }),
            getNotifications: async ({ tag }) => shown.filter((n) => n.tag === tag),
        },
        clients: {
            matchAll: async () => windows.map((w, i) => ({
                url: "https://pixie.test/", focused: false, visibilityState: "visible", ...w,
                postMessage(m, [port] = []) { if (!w.deaf) { got.push([i, m.type]); port?.postMessage("ok"); } },
            })),
        },
    };
    vm.runInNewContext(fs.readFileSync(file, "utf8"), { self, URL, MessageChannel: Channel, setTimeout, clearTimeout, console, caches: {}, fetch });
    let work;
    on.push({ data: { json: () => data }, waitUntil: (p) => (work = p) });
    await work;
    return { shown: shown.map((n) => n.title), got, badge };
}
class Channel {
    port1 = {};
    port2 = { postMessage: (data) => setTimeout(() => this.port1.onmessage({ data })) };
}

const post = { title: "Ann posted a new pixie", body: "a cat", type: "record", record_id: "r1" }, like = { title: "pixie", body: "Ann liked your pixie" };
for (const news of [post, like]) {
    assert.deepEqual(await push([{ focused: true }], news), { shown: [], got: [[0, "PUSH"]], badge: 0 }, "on screen");
    assert.deepEqual(await push([{}, { focused: true }], news), { shown: [], got: [[1, "PUSH"]], badge: 0 }, "two windows: the one in front, once");
    assert.deepEqual(await push([], news), { shown: [news.title], got: [], badge: 1 }, "closed");
    assert.deepEqual(await push([{ visibilityState: "hidden" }], news), { shown: [news.title], got: [], badge: 1 }, "open but hidden");
    assert.deepEqual(await push([{ deaf: true }], news), { shown: [news.title], got: [], badge: 1 }, "a window that is still loading");
    assert.deepEqual(await push([{ focused: true }], news, SAFARI), { shown: [], got: [[0, "PUSH"]], badge: 0 }, "Safari: shown and closed");
}
console.log("push: ok");
