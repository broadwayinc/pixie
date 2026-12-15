/*
    editor.js: the pixel editor, for 16 x 16, 24 x 24 and 32 x 32 art.

    new PixelEditor(canvas, { onChange }) draws on a <canvas> with the mouse, a pen or a finger:
    - tools: "pen", "eraser", "fill" (flood fill) and "picker" (pick a color from the art)
    - mirror: everything drawn on one half is drawn on the other half too
    - undo / redo (100 steps), a grid you can hide, and a highlight on the pixel under the pointer
    The art is an array of NES palette numbers (TRANSPARENT for empty pixels), see nes.js. Its length tells the
    size of the canvas, so undo and redo bring back the size too.
*/
import { SIZE, NES, TRANSPARENT, BLACK, artSize, emptyPixels, encode, decode, resizePixels } from "./nes.js";

const MAX_UNDO = 100;

export class PixelEditor {
    constructor(canvas, { size = SIZE, onChange = () => { }, onPick = () => { } } = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.onChange = onChange;
        this.onPick = onPick;
        this.pixels = emptyPixels(size);
        this.color = BLACK;
        this.tool = "pen";
        this.mirror = false;
        this.grid = true;
        this.undoStack = [];
        this.redoStack = [];
        this.hover = -1;
        this.drawing = false;
        this.last = -1;
        this.pointerId = null;

        canvas.addEventListener("pointerdown", (e) => this.down(e));
        canvas.addEventListener("pointermove", (e) => this.move(e));
        canvas.addEventListener("pointerup", (e) => this.up(e));
        canvas.addEventListener("pointercancel", (e) => this.up(e));
        canvas.addEventListener("pointerleave", () => {
            this.hover = -1;
            this.render();
        });
        canvas.addEventListener("contextmenu", (e) => e.preventDefault());
        new ResizeObserver(() => this.resize()).observe(canvas);
        this.resize();
    }

    /* ---------------------------------------------------------- state */

    // 16, 24 or 32: the pixels on a side.
    get size() {
        return artSize(this.pixels);
    }

    /*
        Put other art on the canvas. When its size is another one, what the pointer was doing is dropped: its cell
        numbers belong to the old size.
    */
    replace(pixels) {
        if (pixels.length !== this.pixels.length) {
            this.hover = this.last = -1;
            this.drawing = false;
            this.pointerId = null;
        }
        this.pixels = pixels;
        this.render();
    }

    /*
        Change the size of the canvas, keeping the art on it (resizePixels() in nes.js). One undo step.
        Returns true when part of the art did not fit and was cut off.
    */
    setSize(size) {
        if (size === this.size) return false;
        const before = this.pixels;
        this.snapshot();
        this.replace(resizePixels(before, size));
        this.changed();
        const painted = (pixels) => pixels.filter((c) => c !== TRANSPARENT).length;
        const centered = before.length * 4 !== this.pixels.length && before.length !== this.pixels.length * 4;
        return centered && painted(this.pixels) < painted(before);
    }

    get value() {
        return encode(this.pixels);
    }

    set value(str) {
        this.replace(decode(str));
    }

    load(str, { keepHistory = false } = {}) {
        if (keepHistory) this.snapshot();
        else {
            this.undoStack = [];
            this.redoStack = [];
        }
        this.value = str;
        this.changed();
    }

    setPixels(pixels) {
        this.snapshot();
        this.replace(pixels.slice());
        this.changed();
    }

    isEmpty() {
        return this.pixels.every((c) => c === TRANSPARENT);
    }

    snapshot() {
        this.undoStack.push(encode(this.pixels));
        if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
        this.redoStack = [];
    }

    undo() {
        if (!this.undoStack.length) return false;
        this.redoStack.push(encode(this.pixels));
        this.replace(decode(this.undoStack.pop()));
        this.changed();
        return true;
    }

    redo() {
        if (!this.redoStack.length) return false;
        this.undoStack.push(encode(this.pixels));
        this.replace(decode(this.redoStack.pop()));
        this.changed();
        return true;
    }

    clear() {
        if (this.isEmpty()) return;
        this.snapshot();
        this.replace(emptyPixels(this.size));
        this.changed();
    }

    // Move the whole picture one pixel; what falls off one side comes back on the other.
    shift(dx, dy) {
        this.snapshot();
        const { size } = this;
        const out = emptyPixels(size);
        for (let i = 0; i < out.length; i++) {
            const x = (i % size + dx + size) % size;
            const y = (Math.floor(i / size) + dy + size) % size;
            out[y * size + x] = this.pixels[i];
        }
        this.pixels = out;
        this.render();
        this.changed();
    }

    flip() {
        this.snapshot();
        const { size } = this;
        const out = emptyPixels(size);
        for (let i = 0; i < out.length; i++) out[Math.floor(i / size) * size + (size - 1 - (i % size))] = this.pixels[i];
        this.pixels = out;
        this.render();
        this.changed();
    }

    changed() {
        this.onChange(this);
    }

    /* ---------------------------------------------------------- pointer */

    cellAt(e) {
        const { size } = this;
        const r = this.canvas.getBoundingClientRect();
        const x = Math.floor(((e.clientX - r.left) / r.width) * size);
        const y = Math.floor(((e.clientY - r.top) / r.height) * size);
        if (x < 0 || y < 0 || x >= size || y >= size) return -1;
        return y * size + x;
    }

    down(e) {
        if (e.button !== undefined && e.button > 0 && e.pointerType === "mouse" && e.button !== 2) return;
        const cell = this.cellAt(e);
        if (cell < 0) return;
        e.preventDefault();
        // Right click erases, like most pixel editors.
        const tool = e.button === 2 ? "eraser" : this.tool;
        if (tool === "picker") {
            this.onPick(this.pixels[cell]); // a transparent pixel picks "transparent"
            return;
        }
        this.snapshot();
        if (tool === "fill") {
            this.fill(cell, this.color);
            if (this.mirror) this.fill(this.mirrorOf(cell), this.color);
            this.render();
            this.changed();
            return;
        }
        this.drawing = tool;
        this.pointerId = e.pointerId;
        this.canvas.setPointerCapture?.(e.pointerId);
        this.last = cell;
        this.paint(cell, tool);
        this.render();
    }

    move(e) {
        const cell = this.cellAt(e);
        if (!this.drawing) {
            if (cell !== this.hover) {
                this.hover = cell;
                this.render();
            }
            return;
        }
        if (e.pointerId !== this.pointerId || cell < 0) return;
        e.preventDefault();
        // Fast strokes skip cells: draw the line between the last cell and this one.
        for (const c of line(this.last, cell, this.size)) this.paint(c, this.drawing);
        this.last = cell;
        this.hover = e.pointerType === "mouse" ? cell : -1;
        this.render();
    }

    up(e) {
        if (!this.drawing || (e.pointerId !== undefined && e.pointerId !== this.pointerId)) return;
        this.drawing = false;
        this.pointerId = null;
        if (e.pointerType !== "mouse") this.hover = -1;
        this.render();
        this.changed();
    }

    mirrorOf(cell) {
        const { size } = this;
        return Math.floor(cell / size) * size + (size - 1 - (cell % size));
    }

    paint(cell, tool) {
        const value = tool === "eraser" ? TRANSPARENT : this.color;
        this.pixels[cell] = value;
        if (this.mirror) this.pixels[this.mirrorOf(cell)] = value;
    }

    fill(start, value) {
        const { size } = this;
        const target = this.pixels[start];
        if (target === value) return;
        const stack = [start];
        while (stack.length) {
            const i = stack.pop();
            if (this.pixels[i] !== target) continue;
            this.pixels[i] = value;
            const x = i % size, y = Math.floor(i / size);
            if (x > 0) stack.push(i - 1);
            if (x < size - 1) stack.push(i + 1);
            if (y > 0) stack.push(i - size);
            if (y < size - 1) stack.push(i + size);
        }
    }

    /* ---------------------------------------------------------- drawing */

    /*
        The canvas has exactly the device pixels it is shown on, so nothing is ever scaled (a scaled grid loses
        lines). A cell's edges are rounded to whole device pixels: edge(k) is where column or row k starts.
    */
    resize() {
        const rect = this.canvas.getBoundingClientRect();
        if (!rect.width) return;
        const px = Math.round(rect.width * (window.devicePixelRatio || 1));
        if (this.canvas.width !== px) this.canvas.width = this.canvas.height = px;
        this.ready = true;
        this.render();
    }

    edge(k) {
        return Math.round((k * this.canvas.width) / this.size);
    }

    render() {
        if (!this.ready) return;
        const { ctx, size } = this;
        const full = this.canvas.width;
        const edges = Array.from({ length: size + 1 }, (_, k) => this.edge(k));
        // Transparent pixels show a soft checkerboard, as in every paint program.
        for (let i = 0; i < this.pixels.length; i++) {
            const col = i % size, row = Math.floor(i / size);
            const x = edges[col], y = edges[row];
            const w = edges[col + 1] - x, h = edges[row + 1] - y;
            const c = this.pixels[i];
            if (c === TRANSPARENT) {
                const hw = w >> 1, hh = h >> 1;
                ctx.fillStyle = "#fcfcfc";
                ctx.fillRect(x, y, w, h);
                ctx.fillStyle = "#e8e4f0";
                ctx.fillRect(x, y, hw, hh);
                ctx.fillRect(x + hw, y + hh, w - hw, h - hh);
            } else {
                ctx.fillStyle = NES[c];
                ctx.fillRect(x, y, w, h);
            }
        }
        if (this.grid) {
            ctx.fillStyle = "rgba(20, 16, 40, 0.16)";
            const strong = size === 16 ? 4 : 8; // a thicker line every 4 pixels, or every 8 on the bigger canvases
            for (let k = 1; k < size; k++) {
                const w = k % strong === 0 ? 2 : 1;
                ctx.fillRect(edges[k] - Math.floor(w / 2), 0, w, full);
                ctx.fillRect(0, edges[k] - Math.floor(w / 2), full, w);
            }
        }
        if (this.mirror) {
            ctx.fillStyle = "rgba(228, 0, 88, 0.55)";
            ctx.fillRect(edges[size / 2] - 1, 0, 2, full);
        }
        if (this.hover >= 0 && !this.drawing) {
            const marks = [this.hover];
            if (this.mirror && this.tool !== "picker") marks.push(this.mirrorOf(this.hover));
            for (const m of marks) {
                const x = edges[m % size], y = edges[Math.floor(m / size)];
                const w = edges[(m % size) + 1] - x, h = edges[Math.floor(m / size) + 1] - y;
                const lw = Math.max(2, Math.round(w / 10));
                ctx.strokeStyle = "#000";
                ctx.lineWidth = lw;
                ctx.strokeRect(x + lw / 2, y + lw / 2, w - lw, h - lw);
                ctx.strokeStyle = "#fff";
                ctx.lineWidth = Math.max(1, lw / 2);
                ctx.strokeRect(x + lw * 1.25, y + lw * 1.25, w - lw * 2.5, h - lw * 2.5);
            }
        }
    }
}

// The cells on the straight line between two cells (Bresenham).
function line(a, b, size) {
    let x0 = a % size, y0 = Math.floor(a / size);
    const x1 = b % size, y1 = Math.floor(b / size);
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    const out = [];
    for (; ;) {
        out.push(y0 * size + x0);
        if (x0 === x1 && y0 === y1) break;
        const e2 = 2 * err;
        if (e2 >= dy) {
            err += dy;
            x0 += sx;
        }
        if (e2 <= dx) {
            err += dx;
            y0 += sy;
        }
    }
    return out;
}
