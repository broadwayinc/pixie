/*
    Tests of the canvas sizes (16 x 16, 24 x 24, 32 x 32) in js/nes.js and js/editor.js: the pixie string of each
    size, changing the size of a drawing and undoing it, GIF and ICO files, and the random critters.

    Run: node tests/sizes.test.mjs   (or npm test)
*/
import assert from "node:assert/strict";
import { SIZES, TRANSPARENT, artSize, emptyPixels, encode, decode, isValid, resizePixels, gifSize, toGif, toIco, critterFor } from "../js/nes.js";
import { PRESET_AVATARS } from "../js/avatars.js";
import { PixelEditor } from "../js/editor.js";

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
// Art with no two neighbors alike, so a moved or resampled pixel shows.
const pattern = (n) => Array.from({ length: n * n }, (_, i) => ((i % n) * 7 + Math.floor(i / n) * 13) % 13);
const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());

// An editor on a fake canvas.
function makeEditor(options) {
    const ctx = new Proxy({}, { get: () => () => { }, set: () => true });
    globalThis.ResizeObserver ||= class { observe() { } };
    globalThis.window ||= { devicePixelRatio: 1 };
    return new PixelEditor({
        getContext: () => ctx, addEventListener() { }, width: 0, height: 0,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 320 }),
    }, options);
}

test("a pixie string of every size is valid, and its length tells the size", () => {
    for (const n of SIZES) {
        const str = encode(pattern(n));
        assert.equal(str.length, n * n);
        assert.equal(isValid(str), true);
        assert.equal(artSize(str), n);
        assert.deepEqual(decode(str), pattern(n));
        assert.equal(isValid(encode(emptyPixels(n))), false); // nothing drawn
    }
    for (const length of [0, 255, 257, 400, 1025]) assert.equal(isValid("d".repeat(length)), false);
});

test("a bigger canvas and back gives the same art", () => {
    for (const [a, b] of [[16, 24], [16, 32], [24, 32]]) {
        const up = resizePixels(pattern(a), b);
        assert.equal(up.length, b * b);
        assert.deepEqual(resizePixels(up, a), pattern(a));
    }
});

test("16 to 32 doubles every pixel; 16 to 24 centers the art", () => {
    const art = pattern(16);
    const big = resizePixels(art, 32);
    for (const [x, y] of [[0, 0], [5, 9], [31, 31]]) assert.equal(big[y * 32 + x], art[(y >> 1) * 16 + (x >> 1)]);
    const mid = resizePixels(art, 24);
    assert.equal(mid[4 * 24 + 4], art[0]);
    assert.equal(mid[19 * 24 + 19], art[255]);
    assert.equal(mid[3 * 24 + 4], TRANSPARENT);
});

test("the editor: changing the size is one undo step, and undo and redo bring the size back", () => {
    const e = makeEditor({ size: 24 });
    assert.equal(e.size, 24);
    e.setPixels(pattern(24));
    assert.equal(e.setSize(32), false); // all of it fits
    assert.equal(e.size, 32);
    e.undo();
    assert.equal(e.size, 24);
    assert.deepEqual(e.pixels, pattern(24));
    e.redo();
    assert.equal(e.size, 32);
    e.undo();
    assert.equal(e.setSize(16), true); // the edges were cut off
    e.undo();
    assert.deepEqual(e.pixels, pattern(24));
});

test("the editor: flip, nudge, mirror, fill and the pointer work on every size", () => {
    for (const n of SIZES) {
        const e = makeEditor({ size: n });
        e.setPixels(pattern(n));
        e.flip();
        assert.equal(e.pixels[0], pattern(n)[n - 1]);
        e.flip();
        e.shift(1, 0);
        e.shift(-1, 0);
        assert.deepEqual(e.pixels, pattern(n));
        assert.equal(e.mirrorOf(0), n - 1);
        assert.equal(e.cellAt({ clientX: 319, clientY: 319 }), n * n - 1);
        e.clear();
        assert.equal(e.size, n);
        e.fill(0, 5);
        assert.ok(e.pixels.every((c) => c === 5));
    }
});

test("GIF and ICO files have the size of the art", async () => {
    for (const n of SIZES) {
        const str = encode(pattern(n));
        const gif = await bytes(toGif([str], 550, 2));
        assert.equal(gif[6] | (gif[7] << 8), n * 2);
        const ico = await bytes(toIco(str));
        assert.equal(ico[6], n);
        assert.equal(ico.length, 6 + 16 + 40 + n * n * 4 + 4 * n);
    }
});

test("a family that mixes sizes gets a GIF every frame divides", async () => {
    const of = (n) => "d".repeat(n * n);
    assert.equal(gifSize([of(16), of(16)]), 16);
    assert.equal(gifSize([of(16), of(32)]), 32);
    assert.equal(gifSize([of(16), of(24)]), 48);
    assert.equal(gifSize([of(24), of(32), of(16)]), 96);
    const gif = await bytes(toGif([of(16), of(24)], 550));
    assert.equal(gif[6], 48);
});

test("critters and pre-drawn avatars are 16×16 pixies, so the studio can edit them", () => {
    for (let i = 0; i < 300; i++) {
        const art = critterFor("user-" + i);
        assert.ok(isValid(art));
        assert.equal(artSize(art), 16);
        assert.equal(critterFor("user-" + i), art); // the same every time
    }
    for (const a of PRESET_AVATARS) assert.ok(isValid(a.pixels), a.name);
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
