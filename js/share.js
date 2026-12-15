/*
    share.js: turning a pixie into something to post on Instagram, Threads, TikTok, X...

    - A square 1080 x 1080 picture (what Instagram and Threads like best): the pixie drawn big with crisp pixels
      on pixie's graph paper, with a small credit line: "by <its maker's name>".
    - An animated pixie becomes a video of those pictures (MP4 where the browser can record it, which is what
      Instagram, Threads and TikTok take; WebM otherwise), looping for at least 6 seconds, credited
      "pixie.skapi.com". Browsers record video in real time, so making one takes as long as the video plays: the
      app makes it only when it is asked for.
    - Links to post the pixie's address on the sites that have a "share" page.
*/
import { NES, TRANSPARENT, artSize, decode } from "./nes.js";

export const SHARE_SIZE = 1080;
const ART = 864; // 16 x 54, 24 x 36 or 32 x 27 pixels
const ART_X = (SHARE_SIZE - ART) / 2;
const ART_Y = 84;
const CREDIT_FONT = '26px "Press Start 2P", monospace';
const CREDIT_WIDTH = SHARE_SIZE - 120; // the credit line keeps 60px clear at each side

/*
    text, cut to fit maxWidth (as measure(text) measures it) with "…" at the end when it is cut. Whole characters
    (code points) are kept, so an emoji is never split in half.
*/
export function fitText(text, maxWidth, measure) {
    const chars = Array.from(String(text ?? "").replace(/\s+/g, " ").trim());
    if (measure(chars.join("")) <= maxWidth) return chars.join("");
    while (chars.length && measure(chars.join("").trimEnd() + "…") > maxWidth) chars.pop();
    return chars.length ? chars.join("").trimEnd() + "…" : "";
}

// The credit line of the share picture: "by <name>", or the app's address when there is no name.
export function shareCredit(by) {
    const name = String(by ?? "").replace(/\s+/g, " ").trim();
    return name ? "by " + name : "pixie.skapi.com";
}

let fontReady = null;
function loadFont() {
    if (!fontReady) {
        fontReady = document.fonts?.load?.('26px "Press Start 2P"').catch(() => { }) || Promise.resolve();
    }
    return fontReady;
}

// Draw one frame of the share picture, with the credit line (cut with "…" when it is too long).
export function drawShareFrame(ctx, str, credit = "pixie.skapi.com") {
    const S = SHARE_SIZE;
    ctx.imageSmoothingEnabled = false;
    // Graph paper
    ctx.fillStyle = "#fce0a8";
    ctx.fillRect(0, 0, S, S);
    ctx.fillStyle = "rgba(28, 16, 48, 0.07)";
    for (let k = 0; k <= S; k += 36) {
        ctx.fillRect(k, 0, 3, S);
        ctx.fillRect(0, k, S, 3);
    }
    // The frame: offset shadow, outline, paper
    ctx.fillStyle = "#1c1030";
    ctx.fillRect(ART_X - 10 + 16, ART_Y - 10 + 16, ART + 20, ART + 20);
    ctx.fillRect(ART_X - 10, ART_Y - 10, ART + 20, ART + 20);
    ctx.fillStyle = "#fcfcfc";
    ctx.fillRect(ART_X, ART_Y, ART, ART);
    // The pixels
    const px = decode(str);
    const size = artSize(px);
    const cell = ART / size;
    for (let i = 0; i < px.length; i++) {
        const c = px[i];
        if (c === TRANSPARENT) continue;
        ctx.fillStyle = NES[c];
        ctx.fillRect(ART_X + (i % size) * cell, ART_Y + Math.floor(i / size) * cell, cell, cell);
    }
    // Credit
    ctx.fillStyle = "#1c1030";
    ctx.font = CREDIT_FONT;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(fitText(credit, CREDIT_WIDTH, (t) => ctx.measureText(t).width), S / 2, S - 44);
}

function shareCanvas() {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SHARE_SIZE;
    return canvas;
}

// A still share picture (PNG), credited "by <by>" (the pixie's maker).
export async function makeShareImage(str, { by = "" } = {}) {
    await loadFont();
    const canvas = shareCanvas();
    drawShareFrame(canvas.getContext("2d"), str, shareCredit(by));
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

export function videoSupport() {
    if (typeof MediaRecorder === "undefined" || !HTMLCanvasElement.prototype.captureStream) return null;
    const types = ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    return types.find((t) => MediaRecorder.isTypeSupported(t)) || null;
}

/*
    A video of the frames, each shown frameMs, looped to at least minMs. Resolves to { blob, ext, type }.
    onProgress(0..1) is called as it records. isCancelled() is asked before each frame and on every repaint (30 times
    a second): once it says true, the recording stops within 1/30 s and the promise rejects with an AbortError.
*/
export async function makeShareVideo(frames, frameMs, { minMs = 6000, onProgress = () => { }, isCancelled = () => false } = {}) {
    const mimeType = videoSupport();
    if (!mimeType) throw new Error("This browser can't make videos. Save the GIF instead.");
    await loadFont();
    const canvas = shareCanvas();
    const ctx = canvas.getContext("2d");
    const loops = Math.max(1, Math.ceil(minMs / (frames.length * frameMs)));
    const total = loops * frames.length;
    let current = frames[0];
    drawShareFrame(ctx, current);
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6_000_000 });
    const chunks = [];
    recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) chunks.push(e.data);
    };
    const stopped = new Promise((resolve) => (recorder.onstop = resolve));
    recorder.start(500);
    // Keep painting at 30 fps, so every encoder gets a steady stream of frames. A cancel is noticed here too, so
    // the recording stops within one tick (1/30 s), not at the end of a whole frame.
    let wake = null;
    const painter = setInterval(() => {
        if (isCancelled()) return wake?.();
        drawShareFrame(ctx, current);
    }, 1000 / 30);
    let cancelled = false;
    try {
        for (let i = 0; i < total; i++) {
            if (isCancelled()) {
                cancelled = true;
                break;
            }
            current = frames[i % frames.length];
            drawShareFrame(ctx, current);
            onProgress(i / total);
            await new Promise((r) => {
                wake = r;
                setTimeout(r, frameMs);
            });
        }
    } finally {
        clearInterval(painter);
        recorder.stop();
        await stopped;
        stream.getTracks().forEach((t) => t.stop());
    }
    if (cancelled) throw new DOMException("The video was cancelled", "AbortError");
    onProgress(1);
    const type = mimeType.split(";")[0];
    return { blob: new Blob(chunks, { type }), ext: type === "video/mp4" ? "mp4" : "webm", type };
}

/*
    The link preview picture of a shared pixie (1200 x 630, the size link previews use): the pixie big on the
    left, its caption and maker on the right, on pixie's graph paper. It is stored on the pixie's public share
    card, which the address pixie.skapi.com/__skapi__/og/<card id> shows to Threads, X, KakaoTalk and the like.
*/
export const CARD_W = 1200;
export const CARD_H = 630;

function wrapLines(ctx, text, maxWidth, maxLines) {
    const words = String(text || "").split(/\s+/).filter(Boolean);
    const lines = [];
    let line = "";
    for (const word of words) {
        const next = line ? line + " " + word : word;
        if (ctx.measureText(next).width <= maxWidth) {
            line = next;
            continue;
        }
        if (line) lines.push(line);
        line = word;
        while (ctx.measureText(line).width > maxWidth && line.length > 1) line = line.slice(0, -1);
        if (lines.length === maxLines) break;
    }
    if (line && lines.length < maxLines) lines.push(line);
    if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
        let last = lines[maxLines - 1];
        while (ctx.measureText(last + "…").width > maxWidth && last.length > 1) last = last.slice(0, -1);
        lines[maxLines - 1] = last + "…";
    }
    return lines;
}

export async function makeCardImage(str, { caption = "", by = "", frames = 1 } = {}) {
    await loadFont();
    await document.fonts?.load?.('700 34px "Pixelify Sans"').catch(() => { });
    const canvas = document.createElement("canvas");
    canvas.width = CARD_W;
    canvas.height = CARD_H;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#fce0a8";
    ctx.fillRect(0, 0, CARD_W, CARD_H);
    ctx.fillStyle = "rgba(28, 16, 48, 0.07)";
    for (let k = 0; k <= CARD_W; k += 30) ctx.fillRect(k, 0, 3, CARD_H);
    for (let k = 0; k <= CARD_H; k += 30) ctx.fillRect(0, k, CARD_W, 3);
    // The art: 480 pixels (16 x 30, 24 x 20 or 32 x 15), framed
    const art = 480, x = 70, y = 70;
    ctx.fillStyle = "#1c1030";
    ctx.fillRect(x - 8 + 14, y - 8 + 14, art + 16, art + 16);
    ctx.fillRect(x - 8, y - 8, art + 16, art + 16);
    ctx.fillStyle = "#fcfcfc";
    ctx.fillRect(x, y, art, art);
    const px = decode(str);
    const size = artSize(px);
    const cell = art / size;
    for (let i = 0; i < px.length; i++) {
        if (px[i] === TRANSPARENT) continue;
        ctx.fillStyle = NES[px[i]];
        ctx.fillRect(x + (i % size) * cell, y + Math.floor(i / size) * cell, cell, cell);
    }
    // The words
    const tx = 620, tw = CARD_W - tx - 60;
    ctx.fillStyle = "#1c1030";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.font = '44px "Press Start 2P", monospace';
    ctx.fillText("pixie", tx, 140);
    ctx.fillStyle = "#e40058";
    ctx.font = '18px "Press Start 2P", monospace';
    ctx.fillText(frames > 1 ? `${size}×${size} · ${frames} frames` : `${size}×${size} pixel art`, tx, 190);
    ctx.fillStyle = "#1c1030";
    ctx.font = '700 40px "Pixelify Sans", system-ui, sans-serif';
    const lines = wrapLines(ctx, caption || `A tiny ${size}×${size} pixie`, tw, 4);
    lines.forEach((l, n) => ctx.fillText(l, tx, 270 + n * 52));
    ctx.fillStyle = "#6a5d7b";
    ctx.font = '500 32px "Pixelify Sans", system-ui, sans-serif';
    if (by) ctx.fillText(wrapLines(ctx, "by " + by, tw, 1)[0] || "", tx, 270 + lines.length * 52 + 30);
    ctx.fillStyle = "#1c1030";
    ctx.font = '20px "Press Start 2P", monospace';
    ctx.fillText("pixie.skapi.com", tx, 548);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

/*
    Sites with a "share" page that takes a link. (Instagram and TikTok have none: they only take the video or
    picture itself, through the phone's share sheet or by posting a saved file from their app.)
*/
export function shareLinks(url, text) {
    const u = encodeURIComponent(url);
    const t = encodeURIComponent(text);
    const both = encodeURIComponent(text + " " + url);
    return [
        { name: "Threads", href: `https://www.threads.net/intent/post?text=${both}` },
        { name: "X", href: `https://x.com/intent/post?text=${t}&url=${u}` },
        { name: "Facebook", href: `https://www.facebook.com/sharer/sharer.php?u=${u}` },
        { name: "Bluesky", href: `https://bsky.app/intent/compose?text=${both}` },
        { name: "Reddit", href: `https://www.reddit.com/submit?url=${u}&title=${t}` },
        { name: "WhatsApp", href: `https://wa.me/?text=${both}` },
        { name: "Telegram", href: `https://t.me/share/url?url=${u}&text=${t}` },
        { name: "LINE", href: `https://social-plugins.line.me/lineit/share?url=${u}` },
    ];
}
