/*
    Tests of your avatar in js/app.js (setMyAvatar() and avatarValue()): the last avatar you drew stays in the
    record when you pick a pre-drawn one or the random critter. The functions are cut out of the source as they are
    and run with a fake skapi, so nothing reaches a server.

    Run: node tests/avatars.test.mjs   (or npm test)
*/
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { isValid } from "../js/nes.js";
import { PRESET_AVATARS } from "../js/avatars.js";

const source = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
function cut(name) {
    const m = new RegExp(`^(async )?function ${name}\\([\\s\\S]*?^}`, "m").exec(source);
    if (!m) throw new Error("not found in js/app.js: " + name);
    return m[0];
}

const DRAWN = "B".repeat(576);
const CAT = PRESET_AVATARS.find((a) => a.id === "cat").pixels;

function sandbox(data) {
    const db = data ? [{ record_id: "r0", user_id: "me", data }] : [];
    const ctx = {
        isValid, PRESET_AVATARS, console, AVATAR_TABLE: { name: "avatars" }, avatarCache: {}, me: { user_id: "me" },
        refreshAvatars() { }, renderAvatarPicker() { },
        skapi: {
            getRecords: async () => ({ list: db.slice() }),
            postRecord: async (d, c) => {
                let r = db.find((x) => x.record_id === c.record_id);
                if (!r) db.push(r = { record_id: "r1", user_id: "me" });
                r.data = d;
                return r;
            },
            deleteRecords: async ({ record_id }) => db.splice(db.findIndex((x) => x.record_id === record_id), 1),
        },
    };
    vm.createContext(ctx);
    vm.runInContext(["knownAvatar", "isPreset", "avatarValue", "getAvatar", "setMyAvatar"].map(cut).join("\n"), ctx);
    const read = async () => {
        delete ctx.avatarCache.me; // as another device sees it
        const v = await ctx.getAvatar("me");
        return v && [v.pixels, v.own];
    };
    return { set: ctx.setMyAvatar, read, db };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("a drawn avatar is kept through a pre-drawn one and the critter, and can be picked again", async () => {
    const t = sandbox();
    await t.set(DRAWN);
    await t.set(CAT);
    assert.deepEqual(await t.read(), [CAT, DRAWN]);
    await t.set(null);
    assert.deepEqual(await t.read(), [null, DRAWN]);
    await t.set(DRAWN);
    assert.deepEqual(await t.read(), [DRAWN, DRAWN]);
    assert.equal(t.db.length, 1);
});

test("an avatar drawn before this was kept counts as drawn", async () => {
    const t = sandbox({ pixels: DRAWN });
    await t.set(CAT);
    assert.deepEqual(await t.read(), [CAT, DRAWN]);
});

test("with nothing drawn, going back to the critter deletes the record", async () => {
    const t = sandbox({ pixels: CAT });
    assert.deepEqual(await t.read(), [CAT, null]);
    await t.set(null);
    assert.equal(t.db.length, 0);
    await t.set(null); // already the critter: nothing to do
    assert.equal(t.db.length, 0);
});

let failed = 0;
for (const [name, fn] of tests) {
    try {
        await fn();
        console.log("ok   " + name);
    } catch (err) {
        failed++;
        console.log("FAIL " + name + "\n" + err.stack);
    }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exitCode = failed ? 1 : 0;
