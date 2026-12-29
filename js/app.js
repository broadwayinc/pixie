/*
    app.js: the pixie social app.

    It is the photo gallery of the Skapi HTML template (database.html), sharing pixel art instead of photos:
    - Every pixie is a record in the table "pixies". The art itself is in the record's data (pixels: a string of
      one character per pixel, 16 x 16, 24 x 24 or 32 x 32, see nes.js), with a caption, tags and, for a remix, the pixie it started from.
      Pixies are fetched with skapi.getRecords() and skapi.getFeed(); the URL hash picks the view.
    - A private pixie goes to the access group "private" and has no likes or comments.
    - A like is a record in "likes" that references the pixie (reference count = number of likes).
    - A comment is a record in "comments" with the index name "comment.<record_id>".
    - Following someone is skapi.subscribe() with get_feed and get_notified: their pixies show in
      "Following" and, once push notifications are on, every new pixie of theirs notifies you.
    - Likes, comments, remixes and follows also notify the other user at once over skapi.postRealtime(),
      or with a push notification when they are not online.

    `skapi`, `userReady`, `pageUrl` and `leavingOnPurpose` come from service.js.
*/
import {
    NES, BLACK, TRANSPARENT, PICKER_ROWS, SIZE, SIZES, artSize, colorName, encode, decode, emptyPixels, isValid, toDataURL,
    toBlob, toIco, toGif, gifSize, scaleFor, pictureToPixels, critterFor,
} from "./nes.js";
import { PixelEditor } from "./editor.js";
import { PRESET_AVATARS } from "./avatars.js";
import { makeShareImage, makeShareVideo, makeCardImage, videoSupport, shareLinks } from "./share.js";

// The table of pixies. The project may hold other tables too (this app grew out of a photo app): only records
// of this table are shown.
const POSTS_TABLE = "pixies";
/*
    Public remixes live in their own table, so the feeds (which read only "pixies") list originals only, however
    many remixes there are. A family's remixes are fetched when someone taps ▶ Remixes. Remixes shared before
    this table existed are in "pixies" (they carry data.remix_root) and the feeds skip them.
*/
const REMIX_TABLE = "remixes";
const PIXIE_TABLES = [POSTS_TABLE, REMIX_TABLE];
// The index (value: its maker's user id) a remix gets when its family's maker unlinks it (see unlinkRemix()).
const UNLINKED_INDEX = "remix_unlinked";

const $ = (id) => document.getElementById(id);
const section_posts = $("section_posts");
const fetchMoreButton = $("fetchMoreButton");
const postButton = $("postButton");

let me = null;
let shownView = null; // the hash of the list on screen (set by initialFetch(); see the back button)

/* ================================================================== small helpers */

// art: a pixie string shown as a small avatar before the text.
function toast(text, { art = null, onClick = null, ms = 3200 } = {}) {
    const t = $("toast");
    t.replaceChildren();
    if (art) {
        const i = document.createElement("img");
        i.className = "avatar sm";
        i.alt = "";
        showAvatar(i, art);
        t.append(i);
    }
    t.append(text);
    t.onclick = () => {
        t.classList.remove("show");
        onClick?.();
    };
    // Only a toast that leads somewhere takes clicks; the others never cover a button.
    t.classList.toggle("actionable", !!onClick);
    t.classList.add("show");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove("show"), ms);
}

function timeAgo(ts) {
    const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return "just now";
    const m = Math.round(s / 60);
    if (m < 60) return m + "m";
    const h = Math.round(m / 60);
    if (h < 24) return h + "h";
    const d = Math.round(h / 24);
    if (d < 7) return d + "d";
    return new Date(ts).toLocaleDateString();
}

function timeEl(ts) {
    const t = document.createElement("time");
    t.dateTime = new Date(ts).toISOString();
    t.title = new Date(ts).toLocaleString();
    t.textContent = timeAgo(ts);
    return t;
}

function svgIcon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    const use = document.createElementNS(ns, "use");
    use.setAttribute("href", "#i-" + name);
    svg.append(use);
    return svg;
}

/*
    What a post or a comment shows as its author.
    A guest (made with skapi.anonymousLogin(), user.anonymous is true) has no name and no email address.
*/
function authorLabel(user) {
    if (!user) return "Someone";
    if (user.anonymous) return "Guest";
    return user.name || user.email || "User";
}

function disableForm(form, disabled) {
    for (const field of form.querySelectorAll("input, textarea, button")) field.disabled = disabled;
}

function lockScroll(on) {
    document.body.classList.toggle("locked", on);
}

/* ================================================================== avatars */

/*
    Everyone starts with a random 16 x 16 critter made from their user id (critterFor() in nes.js).
    Anyone can pick a pre-drawn avatar (avatars.js), edit the one they have, or draw a new one in the studio, on a
    canvas of any size. It is a record in the
    table "avatars" (any logged in user can read it) with data { pixels, own }: pixels is
    the avatar ("" for the critter), own the last one they drew, which stays in the picker when they pick another. Avatars are looked up by the
    reserved index $user_id, so only a user's own records can be their avatar.
*/
const AVATAR_TABLE = { name: "avatars", access_group: "authorized" };
const avatarCache = {}; // user_id -> Promise of { record_id, pixels, own } or null; .value once known

function knownAvatar(user_id, value) {
    const p = Promise.resolve(value);
    p.value = value;
    avatarCache[user_id] = p;
}

function isPreset(pixels) {
    return PRESET_AVATARS.some((a) => a.pixels === pixels);
}

// What an avatar record says. Records saved before "own" was kept have only pixels: drawn, unless it is a pre-drawn one.
function avatarValue(record_id, data) {
    const pixels = isValid(data?.pixels) ? data.pixels : null;
    const own = isValid(data?.own) ? data.own : pixels && !isPreset(pixels) ? pixels : null;
    return { record_id, pixels, own };
}

function getAvatar(user_id) {
    if (!avatarCache[user_id]) {
        const request = skapi.getRecords(
            { table: AVATAR_TABLE, index: { name: "$user_id", value: user_id } },
            { limit: 1, ascending: false }
        ).then((res) => {
            const r = res.list.find((x) => x.user_id === user_id);
            request.value = r ? avatarValue(r.record_id, r.data) : null;
            return request.value;
        }).catch((err) => {
            console.warn("Avatar not loaded", err);
            if (avatarCache[user_id] === request) delete avatarCache[user_id];
            return null;
        });
        avatarCache[user_id] = request;
    }
    return avatarCache[user_id];
}

// The avatar's art as far as it is known now: the user's own, or their random critter.
function avatarPixels(user_id) {
    return avatarCache[user_id]?.value?.pixels || critterFor(user_id);
}

/*
    Show a pixie string on an avatar picture. --art (its size) lets the CSS enlarge it by whole screen pixels only
    (".avatar" in app.css). Art with a background of its own also colors the rim that can leave around it.
*/
function showAvatar(img, art) {
    const size = artSize(art);
    const corners = new Set([art[0], art[size - 1], art[art.length - size], art[art.length - 1]]);
    const rim = corners.size === 1 && art[0] !== "." ? decode(art)[0] : null;
    img.src = toDataURL(art);
    img.style.setProperty("--art", size);
    img.style.background = rim === null ? "" : NES[rim];
}

// --dpr: the screen pixels in a CSS pixel, which changes with the zoom or the screen the window is on.
function updateDpr() {
    document.documentElement.style.setProperty("--dpr", window.devicePixelRatio || 1);
}
updateDpr();
window.addEventListener("resize", updateDpr);

function avatarImg(user_id, size = "md") {
    const img = document.createElement("img");
    img.className = "avatar " + size;
    img.alt = "";
    img.dataset.avatarOf = user_id;
    showAvatar(img, avatarPixels(user_id));
    getAvatar(user_id).then(() => showAvatar(img, avatarPixels(user_id)));
    return img;
}

function refreshAvatars(user_id) {
    for (const img of document.querySelectorAll(`img[data-avatar-of="${CSS.escape(user_id)}"]`)) showAvatar(img, avatarPixels(user_id));
}

// pixels: a pixie string, or null for the random critter. The last avatar you drew is kept either way.
async function setMyAvatar(pixels) {
    const current = await getAvatar(me.user_id);
    if ((current?.pixels || null) === pixels) return;
    const own = pixels && !isPreset(pixels) ? pixels : current?.own || null;
    if (pixels || own) {
        const data = { pixels: pixels || "", own: own || "" };
        const rec = await skapi.postRecord(data, current ? { record_id: current.record_id } : { table: AVATAR_TABLE });
        knownAvatar(me.user_id, avatarValue(rec.record_id, data));
    } else {
        await skapi.deleteRecords({ record_id: current.record_id });
        knownAvatar(me.user_id, null);
    }
    refreshAvatars(me.user_id);
    renderAvatarPicker();
}

function renderAvatarPicker() {
    const box = $("avatarPicker");
    const { pixels: mine = null, own = null } = avatarCache[me.user_id]?.value || {};
    const options = [{ id: "random", name: "Random", pixels: null }];
    if (own) options.push({ id: "own", name: "Yours", pixels: own });
    options.push(...PRESET_AVATARS);
    box.replaceChildren(...options.map((o) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "avatar-opt";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(o.pixels === mine));
        b.title = o.name;
        const img = document.createElement("img");
        img.className = "avatar md";
        img.alt = "";
        showAvatar(img, o.pixels || critterFor(me.user_id));
        const span = document.createElement("span");
        span.textContent = o.name;
        b.append(img, span);
        b.onclick = async () => {
            if (o.pixels === mine) return;
            for (const x of box.querySelectorAll("button")) x.disabled = true;
            try {
                await setMyAvatar(o.pixels);
                toast(o.pixels ? "Avatar saved ✨" : "Back to your random critter");
            } catch (err) {
                alert(err.message);
                renderAvatarPicker();
            }
        };
        return b;
    }));
}

/* ================================================================== the studio (pixel editor) */

/*
    The studio draws pixies, and avatars too: in the profile, "Edit this avatar" opens it in avatar mode with your
    avatar on the canvas (a pre-drawn one, your own or your random critter), "Draw a new one" with an empty one. The drawing you were making stays aside, with its undo history, until you leave avatar mode.
*/
let studioMode = "post";
let stashed = null;

function openAvatarStudio(pixels) {
    setupStudio();
    if (studioMode !== "avatar") {
        stashed = { value: editor.value, undo: editor.undoStack.slice(), redo: editor.redoStack.slice(), remixOf };
        studioMode = "avatar";
    }
    remixOf = null;
    editor.load(pixels);
    closePanels();
    $("studioSheet").hidden = false;
    lockScroll(true);
    showStudioMode();
    editor.resize();
    studioChanged();
}

async function editMyAvatar() {
    await getAvatar(me.user_id); // not known yet when the profile was just opened
    openAvatarStudio(avatarPixels(me.user_id));
}

function leaveAvatarMode() {
    if (studioMode !== "avatar") return;
    studioMode = "post";
    editor.load(stashed.value);
    editor.undoStack = stashed.undo;
    editor.redoStack = stashed.redo;
    remixOf = stashed.remixOf;
    stashed = null;
    showStudioMode();
    studioChanged();
}

function showStudioMode() {
    const avatar = studioMode === "avatar";
    $("studioTitle").textContent = avatar ? "Avatar" : "Studio";
    $("nextButton").textContent = avatar ? "Save" : "Next";
    $("studioAvatarNote").hidden = !avatar;
    showRemixNote();
}

async function saveAvatarFromStudio() {
    if (editor.isEmpty()) return toast("Draw something first ✏️");
    const button = $("nextButton");
    button.disabled = true;
    try {
        await setMyAvatar(editor.value);
        closeStudio();
        toast("Avatar saved ✨");
    } catch (err) {
        alert(err.message);
    } finally {
        button.disabled = editor.isEmpty();
    }
}

let editor = null;
let remixOf = null; // { record_id, user_id, name, root, size } of the pixie being remixed: see activeRemix()
let draftTimer = 0;

/*
    A remix has the size of the pixie it started from, so a family always plays on one grid: its size buttons are
    locked. Undo can still bring back the drawing that was on the canvas before the remix. When that has another
    size it is not a remix (null), until redo brings the remix back.
*/
function activeRemix() {
    return remixOf && studioMode !== "avatar" && remixOf.size === editor.size ? remixOf : null;
}

// The size of a new canvas: the last one chosen on this device.
function savedSize() {
    try {
        const n = Number(localStorage.getItem("pixie:size"));
        if (SIZES.includes(n)) return n;
    } catch (err) { /* storage blocked */ }
    return SIZE;
}

/*
    The 16, 24 and 32 buttons of the studio. The drawing stays on the canvas (resizePixels() in nes.js), and one
    undo brings back the old size with everything on it.
*/
function setCanvasSize(size) {
    if (!editor || size === editor.size || activeRemix()) return;
    remixOf = null; // a remix undone to a drawing of another size stays undone
    const cut = editor.setSize(size);
    if (studioMode !== "avatar") {
        try { localStorage.setItem("pixie:size", String(size)); } catch (err) { /* storage blocked */ }
    }
    if (cut) toast(`The edges didn't fit on ${size}×${size}. Undo brings them back.`);
}

function showCanvasSize() {
    const { size } = editor;
    const locked = !!activeRemix();
    for (const b of $("sizePicker").querySelectorAll("button")) {
        const on = Number(b.dataset.size) === size;
        b.setAttribute("aria-checked", String(on));
        b.disabled = locked && !on;
    }
    $("pixelCanvas").setAttribute("aria-label", `Drawing area: ${size} by ${size} pixels`);
    $("tinyPreview").width = $("tinyPreview").height = size;
    $("tinyPreview2").width = $("tinyPreview2").height = size * 2;
}

function draftKey() {
    return "pixie:draft:" + me.user_id;
}

/*
    The editor is made the first time the studio opens. The drawing on it is saved in this browser as you go
    (the draft), so closing the studio or the app never loses it.
*/
function setupStudio() {
    if (editor) return;
    editor = new PixelEditor($("pixelCanvas"), {
        size: savedSize(),
        onChange: studioChanged,
        onPick: (code) => {
            setColor(code);
            setTool("pen");
        },
    });
    renderPalette();
    let color = BLACK;
    try {
        const saved = Number(localStorage.getItem("pixie:color"));
        if (localStorage.getItem("pixie:color") !== null && (NES[saved] || saved === TRANSPARENT)) color = saved;
    } catch (err) { /* storage blocked */ }
    setColor(color);
    try {
        let saved = localStorage.getItem(draftKey());
        // The drawing in progress of a guest account that was deleted while away (service.js guestEnded()).
        const carried = localStorage.getItem("pixie:draft:carry");
        if (carried) {
            if (!saved) saved = carried;
            localStorage.removeItem("pixie:draft:carry");
        }
        const draft = JSON.parse(saved || "null");
        if (draft && isValid(draft.pixels)) {
            editor.load(draft.pixels);
            remixOf = draft.remixOf ? { ...draft.remixOf, size: artSize(draft.pixels) } : null;
        }
    } catch (err) { /* no draft */ }
    studioChanged();
}

function renderPalette() {
    const box = $("palette");
    box.replaceChildren();
    for (const row of PICKER_ROWS) {
        for (const code of row) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "swatch" + (code === TRANSPARENT ? " clear" : "");
            if (code !== TRANSPARENT) b.style.setProperty("--c", NES[code]);
            b.dataset.code = code;
            b.setAttribute("role", "radio");
            b.setAttribute("aria-checked", "false");
            b.setAttribute("aria-label", colorName(code));
            b.title = colorName(code);
            b.onclick = () => {
                setColor(code);
                if (editor.tool === "eraser" || editor.tool === "picker") setTool("pen");
            };
            box.append(b);
        }
    }
}

function setColor(code) {
    editor.color = code;
    for (const b of $("palette").querySelectorAll(".swatch[data-code]")) {
        b.setAttribute("aria-checked", String(Number(b.dataset.code) === code));
    }
    $("currentSwatch").style.background = code === TRANSPARENT ? "" : NES[code];
    $("currentSwatch").classList.toggle("clear", code === TRANSPARENT);
    $("currentName").textContent = colorName(code);
    try { localStorage.setItem("pixie:color", String(code)); } catch (err) { /* storage blocked */ }
}

function setTool(tool) {
    editor.tool = tool;
    for (const b of document.querySelectorAll(".tool[data-tool]")) b.setAttribute("aria-checked", String(b.dataset.tool === tool));
    $("pixelCanvas").dataset.tool = tool;
}

function setPressed(id, on) {
    $(id).setAttribute("aria-pressed", String(on));
}

function studioChanged() {
    if (!editor) return;
    $("undoButton").disabled = !editor.undoStack.length;
    $("redoButton").disabled = !editor.redoStack.length;
    $("nextButton").disabled = editor.isEmpty();
    const value = editor.value;
    showCanvasSize();
    showRemixNote();
    $("tinyPreview").src = $("tinyPreview2").src = toDataURL(value);
    if (studioMode === "avatar") return; // the drawing in progress is kept aside, not the avatar
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
        try {
            if (editor.isEmpty()) localStorage.removeItem(draftKey());
            else localStorage.setItem(draftKey(), JSON.stringify({ pixels: value, remixOf: activeRemix() }));
        } catch (err) { /* storage full or blocked */ }
    }, 250);
}

function showRemixNote() {
    const remix = editor ? activeRemix() : null;
    for (const id of ["studioRemixNote", "composeRemixNote"]) {
        const p = $(id);
        p.hidden = !remix;
        if (!remix) continue;
        p.replaceChildren(svgIcon("remix"), `Remix of ${remix.name || "someone"}'s pixie · ${remix.size}×${remix.size} `);
        if (id === "studioRemixNote") {
            const drop = document.createElement("button");
            drop.type = "button";
            drop.className = "link-btn";
            drop.textContent = "(not a remix)";
            drop.onclick = () => {
                remixOf = null;
                studioChanged();
            };
            p.append(drop);
        }
    }
}

/*
    Open the studio. With `pixels` (a remix, or a picture shared to pixie) the canvas starts from them;
    whatever was on the canvas before stays one undo away.
*/
function openStudio({ pixels = null, remix = null } = {}) {
    setupStudio();
    leaveAvatarMode();
    if (pixels) {
        if (!editor.isEmpty() && editor.value !== pixels) editor.load(pixels, { keepHistory: true });
        else editor.load(pixels);
        remixOf = remix && { ...remix, size: artSize(pixels) };
    }
    $("studioSheet").hidden = false;
    lockScroll(true);
    showRemixNote();
    editor.resize();
    studioChanged();
}

// Empty the canvas and forget the draft on this device.
function clearDraft() {
    clearTimeout(draftTimer);
    editor.load(encode(emptyPixels(savedSize())));
    remixOf = null;
    clearTimeout(draftTimer);
    try { localStorage.removeItem(draftKey()); } catch (err) { /* storage blocked */ }
}

/*
    Closing the studio with a drawing that isn't shared asks what to do with it: keep it as a draft on this
    device (it comes back next time), or delete it. An empty canvas, or avatar mode, just closes.
*/
function requestCloseStudio() {
    if (studioMode === "avatar" || !editor || editor.isEmpty()) return closeStudio();
    $("draftPreview").src = toDataURL(editor.value);
    openPanel("draftDialog");
}

function closeStudio() {
    leaveAvatarMode();
    $("studioSheet").hidden = true;
    if ($("composeSheet").hidden) lockScroll(false);
}

async function importPicture(file) {
    if (!file) return;
    try {
        setupStudio();
        const pixels = await pictureToPixels(file, editor.size);
        if ($("studioSheet").hidden) openStudio();
        editor.setPixels(pixels);
        remixOf = null;
        showRemixNote();
        studioChanged();
        toast("Picture turned into NES pixels. Undo brings back your drawing.");
    } catch (err) {
        console.error(err);
        toast("This picture could not be opened.");
    }
}

function openCompose() {
    if (!editor || editor.isEmpty()) return toast("Draw something first ✏️");
    $("img_preview").src = toDataURL(editor.value);
    showRemixNote();
    $("composeSheet").hidden = false;
    $("postForm").elements.description.focus({ preventScroll: true });
}

function closeCompose() {
    $("composeSheet").hidden = true;
}

/* ================================================================== posting */

/*
    Share a pixie. The art goes in the record's data: about a kilobyte at most, no file to upload.
*/
async function postPixie(event) {
    event.preventDefault();
    const pixels = editor?.value;
    if (!isValid(pixels)) return toast("Draw something first ✏️");
    const form = event.target;
    disableForm(form, true);
    postButton.textContent = "Sharing…";

    const isPrivate = $("input_private").checked;
    const asRemix = !!activeRemix() && !isPrivate; // a private remix stays in "pixies", with your other private pixies
    const description = form.elements.description.value.trim();
    // "tag1, tag2," becomes ["tag1", "tag2"]: an empty tag would make postRecord() refuse the whole post.
    const tags = $("input_tags").value.split(",").map((t) => t.trim().replace(/^#/, "")).filter(Boolean);
    const data = { pixels, description };
    const remix = activeRemix();
    if (remix) {
        data.remix_of = { record_id: remix.record_id, user_id: remix.user_id, name: remix.name || "" };
        // The first pixie of the remix family: every remix carries it, so one query finds the whole family.
        data.remix_root = remix.root || remix.record_id;
    }

    const params = {
        table: {
            name: asRemix ? REMIX_TABLE : POSTS_TABLE,
            // A private pixie can only be read by its maker. Other pixies can be read by any logged in user.
            access_group: isPrivate ? "private" : "authorized",
            subscription: {
                is_subscription_record: false, // The pixies stay queryable together with everyone else's.
                // Originals go to the "Following" feed of the user's followers, and notify those who turned
                // notifications on. Remixes don't: the feeds list originals.
                upload_to_feed: !isPrivate && !asRemix,
                notify_subscribers: !isPrivate && !asRemix,
            },
        },
        source: {
            prevent_multiple_referencing: true, // Each user can reference (like) a pixie only once.
        },
        tags: tags.length ? tags.slice(0, 10) : null,
    };
    /*
        A remix points to its family with the custom index "remix_root" (value: the record id of the first pixie).
        Not with a Skapi reference: references are the likes here (prevent_multiple_referencing would refuse a
        remix from someone who liked the pixie, and every remix would count as a like).
    */
    if (remix) params.index = { name: "remix_root", value: data.remix_root };
    /*
        A public remix also references the family's remix hub (see getHub()): the hub's owner, the maker of the
        first pixie, can then remove remixes and set the order of the frames. Never the pixie itself:
        references to a pixie are its likes.
    */
    if (remix && !isPrivate) {
        const root = await getRecordOrNull(data.remix_root);
        const hub = root ? await ensureHub(root).catch((err) => (console.warn(err), null)) : null;
        if (hub) {
            params.reference = hub.record_id;
            data.remix_hub = hub.record_id;
        }
    }
    if (!isPrivate && !asRemix) {
        params.notification = {
            title: `${authorLabel(me)} posted a new pixie 👾`,
            body: description.slice(0, 140) || "Tap to see it",
        };
    }

    try {
        const rec = await skapi.postRecord(data, params);
        // Every public pixie can be remixed: its maker makes its hub right away.
        if (!remix && !isPrivate && rec?.record_id) {
            ensureHub({ ...rec, user_id: me.user_id, table: { name: POSTS_TABLE, access_group: "authorized" } }).catch((err) => console.warn(err));
        }
        if (remix && !isPrivate && rec?.record_id) {
            notifyUser(remix.user_id, { kind: "remix", post: rec.record_id }, `🎨 ${authorLabel(me)} remixed your pixie`);
        }
        // Families, remix lists and remix counts changed: read them again.
        for (const key of Object.keys(queryCache)) delete queryCache[key];
        for (const key of Object.keys(hubCache)) delete hubCache[key];
        // A fresh canvas for the next one, and no draft left behind (a save still pending from the last stroke
        // would bring the shared drawing back).
        clearDraft();
        form.reset();
        closeCompose();
        closeStudio();
        toast(isPrivate ? "Saved to your private pixies 🔒" : asRemix ? "Remix shared! ✨" : "Shared! ✨");
        // A new remix isn't in the feeds (they list originals): show it on its own.
        const target = isPrivate ? "#myprivate" : asRemix ? "#post=" + encodeURIComponent(rec.record_id) : "";
        if (location.hash.slice(1) !== target.slice(1)) location.hash = target;
        else initialFetch();
    } catch (err) {
        alert(err.message);
    } finally {
        postButton.textContent = "Share";
        disableForm(form, false);
    }
}

/* ================================================================== fetching posts (as in database.html) */

let fetchQuery = {};
let fetchGeneration = 0;
const pendingLikes = new Set();
const pendingSubscriptions = new Set();
const likeId = {}; // record_id of my like per post
const userInfo = {}; // cached profiles
const subscription_list = {}; // cached subscription per uploader: subscription object or false

function getUserInfo(user_id) {
    if (!userInfo[user_id]) {
        userInfo[user_id] = skapi.getUsers({ searchFor: "user_id", value: user_id })
            .then((res) => res.list[0] || { name: "Unknown user" })
            .catch((err) => {
                console.error(err);
                return { name: "Unknown user" };
            });
    }
    return userInfo[user_id];
}

function getSubscriptionStatus(user_id) {
    if (!subscription_list[user_id]) {
        const request = skapi.getSubscriptions({ subscriber: me.user_id, subscription: user_id }).then((res) => res.list[0] || false);
        subscription_list[user_id] = request;
        request.catch(() => {
            if (subscription_list[user_id] === request) delete subscription_list[user_id];
        });
    }
    return subscription_list[user_id];
}

function showEmptyMessage(text) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = text;
    section_posts.replaceChildren(p);
}

function emptyTextForView() {
    const hash = location.hash.slice(1);
    if (hash === "feed") return "Nothing here yet. Follow people and their new pixies show up here.";
    if (hash === "mostliked") return "None of your pixies has a like yet. Share one and see who likes it!";
    if (hash === "mostcomment") return "None of your pixies has a comment yet.";
    if (hash === "myremixes") return "No remixes yet. Tap Remix on any pixie to make your own version.";
    if (hash === "myposts" || hash === "myprivate") return "No pixies yet. Tap + to paint your first one!";
    return "No pixies yet. Be the first: tap + and paint something! 🎨";
}

// Returns false, and changes nothing, when a newer fetch has started meanwhile.
function showPosts(articles, fetchMore, requestGeneration) {
    if (requestGeneration !== fetchGeneration) return false;
    if (!fetchMore) section_posts.replaceChildren();
    const found = articles.filter(Boolean);
    if (found.length) {
        section_posts.querySelector(":scope > p")?.remove();
        section_posts.append(...found);
    }
    if (!section_posts.querySelector("article")) showEmptyMessage(emptyTextForView());
    return true;
}

function showFetchError(err, fetchMore, retry) {
    if (!navigator.onLine) {
        // The app itself works offline (it is cached); posts come back with the connection.
        if (!section_posts.querySelector("article")) showEmptyMessage("You're offline 📴 Pixies will load as soon as you're back online.");
        else toast("You're offline. More pixies will load when you're back online.");
        fetchMoreButton.disabled = false;
        fetchMoreButton.onclick = retry;
        return;
    }
    if (fetchMore && section_posts.querySelector("article")) {
        toast(`Unable to load more pixies: ${err.message}`);
        fetchMoreButton.disabled = false;
        fetchMoreButton.onclick = retry;
    } else {
        showEmptyMessage(`Unable to load pixies: ${err.message}`);
    }
}

function setMore(endOfList, fn) {
    fetchMoreButton.disabled = endOfList;
    fetchMoreButton.hidden = endOfList;
    fetchMoreButton.onclick = fn;
    if (!endOfList) requestAnimationFrame(loadMoreIfInView);
}

/*
    The observer below loads the next page when "Load more" comes into view. It only fires when the button
    enters or leaves the view, so when a short page leaves the button on screen, nothing would load the next
    page: check again after every page.
*/
function loadMoreIfInView() {
    if (fetchMoreButton.disabled || fetchMoreButton.hidden || !section_posts.querySelector("article")) return;
    const r = fetchMoreButton.getBoundingClientRect();
    if (r.top < window.innerHeight + 400 && r.bottom > -400) fetchMoreButton.click();
}

/*
    Pages hold 6 pixies. When a page turns out mostly hidden (remixes, see hiddenInFeed(), or records of
    other tables in the feed), the next one is twice as big, up to 60, so a long run of hidden records is
    passed quickly. Every new view starts again at 6.
*/
const PAGE = 6;
let pageSize = PAGE;
/*
    The app keeps the page cursor itself (the startKey Skapi returns with each page) instead of fetchMore,
    because fetchMore starts over when the page size changes.
*/
let pageCursor = null;

function pageOptions() {
    return { ascending: false, limit: pageSize, ...(pageCursor ? { startKey: pageCursor } : {}) };
}

function nextPageSize(articles) {
    const shown = articles.filter(Boolean).length;
    pageSize = shown < articles.length / 2 ? Math.min(pageSize * 2, 60) : PAGE;
}

async function getPosts(fetchMore = true) {
    if (!fetchMore) {
        pageSize = PAGE;
        pageCursor = null;
    }
    fetchMoreButton.disabled = true;
    const requestGeneration = ++fetchGeneration;
    let posts;
    try {
        posts = await skapi.getRecords(fetchQuery, pageOptions());
    } catch (err) {
        console.error(err);
        if (requestGeneration === fetchGeneration) showFetchError(err, fetchMore, () => getPosts());
        return;
    }
    if (requestGeneration !== fetchGeneration) return;
    pageCursor = posts.startKey;
    const articles = await Promise.all(posts.list.map((p) => createArticleContent(p)));
    if (!showPosts(articles, fetchMore, requestGeneration)) return;
    nextPageSize(articles);
    setMore(posts.endOfList, () => getPosts());
    // Every pixie of this page was a hidden remix (see hiddenInFeed()): go on to the next page.
    if (!articles.some(Boolean) && !posts.endOfList) return getPosts(true);
}

// The feed holds the posts of the users the user follows.
async function getFeed(fetchMore = true) {
    if (!fetchMore) {
        pageSize = PAGE;
        pageCursor = null;
    }
    fetchMoreButton.disabled = true;
    const requestGeneration = ++fetchGeneration;
    let posts;
    try {
        posts = await skapi.getFeed({ access_group: "authorized" }, pageOptions());
    } catch (err) {
        console.error(err);
        if (requestGeneration === fetchGeneration) showFetchError(err, fetchMore, () => getFeed());
        return;
    }
    if (requestGeneration !== fetchGeneration) return;
    pageCursor = posts.startKey;
    // The feed has every record the people you follow posted to it: only pixies are shown.
    const articles = await Promise.all(posts.list.map((p) => createArticleContent(p)));
    if (!showPosts(articles, fetchMore, requestGeneration)) return;
    nextPageSize(articles);
    setMore(posts.endOfList, () => getFeed());
    if (!articles.some(Boolean) && !posts.endOfList) return getFeed(true);
}

/*
    My most liked and My most commented list your own public pixies, the most liked (or commented) first. Skapi orders
    a query by one index, and the owner is an index too, so "mine, by likes" can't be asked in one query: all
    your public pixies are read (100 a page), and sorted here. Likes are on each record (referenced_count);
    comments are counted per pixie, like the count under each pixie. Ties: newest first. Pixies with no like
    (or no comment) are left out. The sorted list is kept for "Load more", 6 at a time.
*/
let ranked = null; // { by, list }

async function getMyRanked(by, fetchMore = true) {
    fetchMoreButton.disabled = true;
    const requestGeneration = ++fetchGeneration;
    if (!fetchMore || ranked?.by !== by) {
        try {
            const mine = await fetchAll({ table: { name: POSTS_TABLE, access_group: "authorized" }, index: { name: "$user_id", value: me.user_id } }, Infinity);
            const counts = by === "likes" ? mine.map((p) => p.referenced_count || 0) : await commentCounts(mine);
            if (requestGeneration !== fetchGeneration) return;
            ranked = {
                by,
                list: mine.map((p, n) => ({ p, n: counts[n] }))
                    .filter((r) => r.n > 0)
                    .sort((a, b) => b.n - a.n || postTime(b.p) - postTime(a.p))
                    .map((r) => r.p),
            };
        } catch (err) {
            console.error(err);
            if (requestGeneration === fetchGeneration) showFetchError(err, fetchMore, () => getMyRanked(by, false));
            return;
        }
        fetchMore = false;
    }
    const page = ranked.list.splice(0, PAGE);
    const articles = await Promise.all(page.map((p) => createArticleContent(p)));
    if (!showPosts(articles, fetchMore, requestGeneration)) return;
    const endOfList = !ranked.list.length;
    setMore(endOfList, () => getMyRanked(by));
    if (!articles.some(Boolean) && !endOfList) return getMyRanked(by, true);
}

// The number of comments of each pixie (0 when it can't be read), 10 lookups at a time.
async function commentCounts(posts) {
    const counts = [];
    for (let i = 0; i < posts.length; i += 10) {
        counts.push(...await Promise.all(posts.slice(i, i + 10).map((p) =>
            skapi.getIndexes({ table: "comments", index: "comment." + p.record_id })
                .then((info) => info.list[0]?.number_of_records || 0)
                .catch((err) => {
                    console.warn(err);
                    return 0;
                })
        )));
    }
    return counts;
}

// One pixie, for links from notifications (#post=<record_id>).
async function getOnePost(record_id) {
    fetchMoreButton.disabled = true;
    fetchMoreButton.hidden = true;
    const requestGeneration = ++fetchGeneration;
    try {
        const res = await skapi.getRecords({ record_id });
        const article = res.list[0] ? await createArticleContent(res.list[0]) : null;
        if (!showPosts([article], false, requestGeneration)) return;
        if (!article) showEmptyMessage("This pixie was removed.");
    } catch (err) {
        if (requestGeneration === fetchGeneration) showEmptyMessage(err.code === "NOT_EXISTS" ? "This pixie was removed." : `Unable to load the pixie: ${err.message}`);
    }
}

/* ================================================================== a pixie */

/*
    Build the <article> for a pixie. Text from other users is always set with textContent.
    Records of other tables (the feed and the comment index can lead to them) are skipped: null.
*/
async function createArticleContent(p) {
    if (!me || !p || !p.record_id) return null;
    if (!PIXIE_TABLES.includes(p.table?.name) || !isValid(p.data?.pixels)) return null;
    if (hiddenInFeed(p)) return null;
    const record_id = p.record_id;
    const uploader = await getUserInfo(p.user_id);
    const isMine = p.user_id === me.user_id;
    const isPrivate = p.table?.access_group === "private";
    const pixels = p.data.pixels;

    const article = document.createElement("article");
    article.className = "post";
    article.id = "post-" + record_id;
    article.dataset.owner = p.user_id; // who to notify on a like
    article.innerHTML = `
        <header class="post-head">
            <span class="ring"></span>
            <div class="post-who">
                <button type="button" class="uploader"></button>
                <small><span class="when"></span><span class="remix-line" hidden> · remix of <a></a></span><span class="remix-count" hidden></span></small>
            </div>
            <button type="button" class="btn small primary subscribe" hidden disabled>Follow</button>
            <button type="button" class="icon-btn delete" hidden aria-label="Delete pixie"><svg><use href="#i-trash"/></svg></button>
        </header>
        <div class="art">
            <img alt="" width="16" height="16">
            <div class="heart-burst"><svg><use href="#i-heart"/></svg></div>
        </div>
        <div class="post-body">
            <div class="actions">
                <button type="button" class="icon-btn like social" aria-pressed="false" aria-label="Like" disabled><svg><use href="#i-heart"/></svg></button>
                <button type="button" class="icon-btn comment-jump social" aria-label="Comment"><svg><use href="#i-comment"/></svg></button>
                <span class="spacer"></span>
                <button type="button" class="btn small frames-edit" hidden aria-label="Frames" title="Arrange or remove the frames of this remix family"><svg><use href="#i-grid"/></svg> <span class="label">Frames</span></button>
                <button type="button" class="btn small remix" title="Open a copy in your studio"><svg><use href="#i-remix"/></svg> Remix</button>
                <button type="button" class="icon-btn share" aria-label="Share or save" title="Share on Instagram, Threads, X... or save it"><svg><use href="#i-share"/></svg></button>
            </div>
            <p class="likes-line social"><span class="like-count">0</span> <span class="like-word">likes</span></p>
            <p class="caption"><strong class="cap-name"></strong><span class="description"></span></p>
            <p class="tags"></p>
            <section class="comments-block social">
                <h3>Comments (<span class="comment-count">0</span>)</h3>
                <ul class="comments"></ul>
                <button type="button" class="link-btn more-comments" hidden>Show more comments</button>
                <form class="inline-form">
                    <input type="text" name="comment" placeholder="Add a comment…" aria-label="Write a comment" maxlength="300" required>
                    <button type="submit">Post</button>
                </form>
            </section>
        </div>`;

    article.querySelector(".ring").append(avatarImg(p.user_id, "md"));
    const name = authorLabel(uploader);
    const upBtn = article.querySelector(".uploader");
    upBtn.textContent = name;
    upBtn.onclick = () => (location.hash = "user=" + encodeURIComponent(p.user_id));
    article.querySelector(".cap-name").textContent = name;
    article.querySelector(".when").append(timeEl(p.uploaded || p.updated));

    // The art: a tiny PNG (one pixel per art pixel) made from the record's pixels, scaled up with crisp pixels by the CSS.
    const img = article.querySelector(".art img");
    img.src = toDataURL(pixels);
    img.alt = p.data?.description ? `Pixel art: ${p.data.description}` : `Pixel art by ${name}`;
    if (isPrivate) {
        const tag = document.createElement("span");
        tag.className = "private-tag";
        tag.append(svgIcon("lock"), "Private");
        article.querySelector(".art").append(tag);
    }

    // A remix links to the pixie it started from, with its maker's current name.
    const from = p.data?.remix_of;
    if (from?.record_id) {
        const line = article.querySelector(".remix-line");
        const a = line.querySelector("a");
        a.href = "#post=" + encodeURIComponent(from.record_id);
        a.textContent = from.name || "a pixie";
        line.hidden = false;
        if (from.user_id) getUserInfo(from.user_id).then((u) => {
            if (u?.user_id) a.textContent = authorLabel(u);
        });
    }

    article.querySelector(".description").textContent = p.data?.description || "";

    // A pixie with remixes, or a remix, plays its remix family as an animation (loaded when it comes into view).
    const familyRoot = familyRootOf(p);
    if (!isPrivate) watchFamily(article, p, familyRoot);
    if (!p.data?.description) article.querySelector(".caption").classList.add("no-text");

    const tagsP = article.querySelector(".tags");
    if (p.tags?.length) {
        for (const tag of p.tags) {
            const a = document.createElement("a");
            a.href = "#tag=" + encodeURIComponent(tag);
            a.textContent = "#" + tag;
            tagsP.append(a);
        }
    } else {
        tagsP.hidden = true;
    }

    // Remix: a copy in your own studio, credited to this pixie.
    article.querySelector(".remix").onclick = () => {
        if (editor && !editor.isEmpty() && editor.value !== pixels && !confirm("Start a remix? Your current drawing stays one undo away.")) return;
        // Remixing your own pixie is how you make the next frame of an animation.
        const root = familyRootOf(p);
        openStudio({ pixels, remix: { record_id, user_id: p.user_id, name, root } });
    };
    // Share, and saving it as a video, picture, GIF, PNG or icon (the Share panel).
    article.querySelector(".share").onclick = () => openShare(article, p, name);

    // Delete, only on the user's own pixies.
    const deleteButton = article.querySelector(".delete");
    if (isMine) {
        deleteButton.hidden = false;
        deleteButton.onclick = () => deletePost(article, record_id);
    }

    // Follow, only on other users' pixies. Its text is set once the subscription status is known.
    const subscribeButton = article.querySelector(".subscribe");
    if (!isMine) {
        subscribeButton.hidden = false;
        subscribeButton.dataset.userId = p.user_id;
        subscribeButton.onclick = () => subscribe(p.user_id);
        getSubscriptionStatus(p.user_id).then((subscribed) => {
            setFollowButton(subscribeButton, subscribed);
            subscribeButton.disabled = pendingSubscriptions.has(p.user_id);
        }).catch((err) => console.error(err));
    }

    /*
        A private pixie has no likes or comments: a like is a public record and a comment an authorized one,
        so other users could read them, and every user can list the index names (comment.<record_id>).
    */
    if (isPrivate) {
        for (const el of article.querySelectorAll(".social")) el.hidden = true;
        return article;
    }

    article.querySelector(".like-count").textContent = p.referenced_count || 0;
    setLikeWord(article);

    // Like button: enabled once we know whether the user has liked this pixie already.
    const likeButton = article.querySelector(".like");
    likeButton.onclick = () => like(record_id);
    skapi.getRecords({
        table: { name: "likes", access_group: "public" },
        index: { name: "$user_id", value: me.user_id },
        reference: record_id,
    }).then((myLike) => {
        if (myLike.list.length) likeId[record_id] = myLike.list[0].record_id;
        likeButton.setAttribute("aria-pressed", String(!!likeId[record_id]));
    }).catch((err) => {
        console.error(err); // prevent_multiple_referencing still refuses a second like.
    }).finally(() => {
        likeButton.disabled = false;
    });

    // Double tap the art to like.
    let lastTap = 0;
    const art = article.querySelector(".art");
    const burst = () => {
        const b = article.querySelector(".heart-burst");
        b.classList.remove("go");
        void b.offsetWidth;
        b.classList.add("go");
    };
    art.addEventListener("dblclick", () => {
        burst();
        if (!likeId[record_id]) like(record_id);
    });
    art.addEventListener("touchend", (e) => {
        const now = Date.now();
        if (now - lastTap < 300) {
            e.preventDefault();
            burst();
            if (!likeId[record_id]) like(record_id);
        }
        lastTap = now;
    });

    // Comments
    const form = article.querySelector("form");
    form.onsubmit = (event) => addComment(event, record_id, p.user_id);
    article.querySelector(".comment-jump").onclick = () => {
        form.scrollIntoView({ block: "center", behavior: "smooth" });
        form.elements.comment.focus({ preventScroll: true });
    };

    const moreCommentsButton = article.querySelector(".more-comments");
    const commentList = article.querySelector(".comments");
    const loadComments = (fetchMore) => getComments(record_id, fetchMore).then((c) => {
        commentList.append(...c.items);
        moreCommentsButton.hidden = c.endOfList;
    }).catch((err) => console.error(err));
    moreCommentsButton.onclick = () => loadComments(true);
    loadComments(false);

    // The number of comments is the number of records under the pixie's comment index.
    skapi.getIndexes({ table: "comments", index: "comment." + record_id }).then((info) => {
        if (info.list.length) article.querySelector(".comment-count").textContent = info.list[0].number_of_records || 0;
    }).catch((err) => console.error(err));

    return article;
}

/* ================================================================== remix hubs */

/*
    Every public pixie that can start a remix family has a "remix hub": a record in the table "remix_hubs",
    made by the pixie's maker, with data { root, order } and the index root = <the pixie's record id>.
    - Public remixes reference the hub. The hub has can_modify_referencing_records, so its owner can take
      someone's remix out of the family without deleting it (see removeFrame()), can_remove_referencing_records
      (still set, though the app never deletes a remix from the family any more), and
      referencing_index_restrictions, so only records of this family (index remix_root = root) can reference it.
    - order is the order of the frames, set by the hub's owner in the Frames editor.
    A hub is looked up by its index and must belong to the maker of the first pixie, so nobody else's record
    can act as a family's hub.
    The hub is not deleted with its pixie: deleting it would delete every remix that references it.
*/
const HUB_TABLE = { name: "remix_hubs", access_group: "authorized" };
const hubCache = {}; // root record id -> Promise of the hub record, or null
const hubMaking = {}; // root record id -> Promise of the hub ensureHub() is posting for it

function getRecordOrNull(record_id) {
    return skapi.getRecords({ record_id }).then((r) => r.list[0] || null).catch(() => null);
}

function getHub(rootId, ownerId) {
    if (!hubCache[rootId]) {
        const request = skapi.getRecords({ table: HUB_TABLE, index: { name: "root", value: rootId } }, { limit: 10 })
            .then((res) => res.list.find((h) => h.user_id === ownerId && h.data?.root === rootId) || null)
            .catch((err) => {
                console.warn("Remix hub not loaded", err);
                if (hubCache[rootId] === request) delete hubCache[rootId];
                return null;
            });
        request.at = Date.now();
        hubCache[rootId] = request;
    }
    return hubCache[rootId];
}

/*
    The hub of a pixie; its maker makes one if there is none yet (pixies shared before hubs existed). Calls for one
    pixie while its hub is being posted wait for that hub instead of posting another: getHub() picks one hub per
    pixie, and remixes that referenced a second one would drop out of the family.
*/
async function ensureHub(root) {
    if (!root?.record_id) return null;
    const id = root.record_id;
    if (hubMaking[id]) return hubMaking[id];
    const found = await getHub(id, root.user_id);
    if (found || root.user_id !== me.user_id || root.table?.access_group === "private") return found;
    // Another call may have started making it while this one read.
    if (hubMaking[id]) return hubMaking[id];
    const making = makeHub(root);
    hubMaking[id] = making;
    try {
        return await making;
    } finally {
        if (hubMaking[id] === making) delete hubMaking[id];
    }
}

async function makeHub(root) {
    const post = (source) => skapi.postRecord({ root: root.record_id, order: [] }, {
        table: HUB_TABLE,
        index: { name: "root", value: root.record_id },
        source: {
            can_remove_referencing_records: true,
            referencing_index_restrictions: [{ name: "remix_root", value: root.record_id, condition: "=" }],
            ...source,
        },
    });
    let hub;
    try {
        // Unlinking needs the setting now: only the project owner can turn it on for a hub that already exists.
        hub = await post({ can_modify_referencing_records: true });
    } catch (err) {
        // A backend that doesn't know the setting refuses it before writing anything: the hub is made without it,
        // and its owner deletes remixes instead of unlinking them, as before.
        if (err?.code !== "INVALID_PARAMETER" && !String(err?.message).includes("can_modify_referencing_records")) throw err;
        console.warn("Remix hub made without can_modify_referencing_records", err);
        hub = await post({});
    }
    hubCache[root.record_id] = Object.assign(Promise.resolve(hub), { at: Date.now() });
    return hub;
}

/* ================================================================== remix families */

/*
    A remix the family's maker took out of the family (removeFrame()) carries data.remix_unlinked, and keeps it.
    It is never hidden from the feeds, and its maker's app moves it to "pixies" as an original the next time they
    open pixie (promoteUnlinkedRemixes()). It starts a family of its own: remixes of it join that one.
*/
function isUnlinked(p) {
    return !!p?.data?.remix_unlinked;
}

// The record id of the first pixie of p's family.
function familyRootOf(p) {
    if (isUnlinked(p)) return p.record_id;
    return p.data?.remix_root || p.data?.remix_of?.record_id || p.record_id;
}

/*
    Is r a frame of the family of rootId? The first pixie is. A remix is while it still carries the family's
    index (remix_root = rootId) or references its hub, and was not unlinked. The queries already ask for exactly
    that; checking the records again keeps a remix out that changed after a query was cached.
*/
function inFamily(r, rootId, hubId) {
    if (r.record_id === rootId) return true;
    if (isUnlinked(r)) return false;
    return (r.index?.name === "remix_root" && r.index.value === rootId) || (!!hubId && r.reference === hubId);
}

const postTime = (r) => r.uploaded || r.updated || 0;
const MAX_FAMILY = 1000; // frames read for one animation at most

// Every record of a query, page after page (100 per page), up to max.
async function fetchAll(query, max = MAX_FAMILY) {
    const out = [];
    let fetchMore = false;
    for (; ;) {
        const res = await skapi.getRecords(query, { limit: 100, fetchMore });
        out.push(...res.list);
        if (res.endOfList || !res.list.length || out.length >= max) return out;
        fetchMore = true;
    }
}

/*
    Cached queries (a Promise per key, read again after 20 seconds), so pixies of one family loading together
    share one request instead of paging through the same records each.
*/
const queryCache = {};
function cachedQuery(key, run) {
    const cached = queryCache[key];
    if (cached && Date.now() - cached.at < 20000) return cached;
    const request = run().catch((err) => {
        console.warn("Not loaded:", key, err);
        if (queryCache[key] === request) delete queryCache[key];
        return [];
    });
    request.at = Date.now();
    queryCache[key] = request;
    return request;
}

// All the public remixes of a family carrying its index (every remix does): in "remixes", and older ones in "pixies".
function familyMembers(rootId) {
    return cachedQuery("family:" + rootId, async () => {
        const [remixes, older] = await Promise.all([REMIX_TABLE, POSTS_TABLE].map((name) => fetchAll(
            { table: { name, access_group: "authorized" }, index: { name: "remix_root", value: rootId } }
        )));
        return [...older, ...remixes];
    });
}

// All the public remixes that reference a family's hub (in any table).
function hubRemixes(hubId) {
    return cachedQuery("hub:" + hubId, () => fetchAll({ reference: hubId }));
}

/*
    The feeds list originals. Remixes are seen by playing their family (▶ Remixes), in My remixes, your own
    page, and when opened on their own (a notification or a link). Remixes shared before the "remixes" table
    existed are still in "pixies": they are skipped here the same way. A remix that was unlinked from its family
    is a regular pixie: it is never skipped.
*/
function hiddenInFeed(p) {
    // A remix its family's maker unlinked is its maker's regular pixie (see promoteUnlinkedRemixes()), never hidden.
    if (isUnlinked(p)) return false;
    const isRemix = p.table?.name === REMIX_TABLE || !!p.data?.remix_root;
    if (!isRemix || p.table?.access_group === "private") return false;
    const view = location.hash.slice(1);
    if (["myposts", "myprivate", "myremixes", "mostliked", "mostcomment"].includes(view) || view.startsWith("post=")) return false;
    if (view === "user=" + encodeURIComponent(me.user_id)) return false;
    return true;
}

/* ================================================================== remix animations */

/*
    A remix family is the first pixie and every remix of it, or of its remixes (all carry the index
    remix_root = the first pixie's record id). Played in the order they were shared, it is a frame by frame
    animation. A family is fetched once its pixie comes near the screen, and plays only while it is on screen.
*/
const FRAME_MS = 550;

/*
    Nothing is fetched or played until asked. When a pixie comes near the screen, one small lookup tells whether
    it has remixes (its hub's reference count); then a ▶ Remixes button appears. Tapping it fetches the family
    and plays it. A playing animation pauses while off screen and goes on when it comes back.
*/
const familyObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
        const article = e.target;
        if (e.isIntersecting && !article._probed) {
            article._probed = true;
            probeFamily(article);
        }
        article._visible = e.isIntersecting && e.intersectionRatio >= 0.4;
        const anim = article._anim;
        if (!anim) continue;
        anim.visible = article._visible;
        if (anim.visible && anim.wanted) playFrames(anim);
        else stopFrames(anim);
    }
}, { rootMargin: "300px 0px", threshold: [0, 0.4] });

function watchFamily(article, p, rootId) {
    article._family = { p, rootId };
    familyObserver.observe(article);
}

// Does this pixie have a remix family? A remix always does; an original, when its hub has references.
async function probeFamily(article) {
    const { p, rootId } = article._family;
    const isRemix = p.record_id !== rootId;
    let count = 0;
    if (!isRemix) {
        // A remix count older than 20 seconds is read again.
        if (Date.now() - (hubCache[rootId]?.at || 0) > 20000) delete hubCache[rootId];
        const hub = await (p.user_id === me.user_id ? ensureHub(p) : getHub(rootId, p.user_id)).catch(() => null);
        count = hub?.referenced_count || 0;
        if (!count) return;
    }
    if (!article.isConnected) return;
    article._hasFamily = true;
    // The play button lives on the art: "▶ Remixes (N)" until the family is loaded, then the same button is the
    // frame badge that pauses and plays.
    article._familyLabel = isRemix ? "Family" : `Remixes (${count})`;
    const badge = artBadge(article);
    if (!article._anim) idleBadge(article);
    badge.onclick = (e) => {
        e.stopPropagation();
        startFamily(article);
    };
    // The maker of the first pixie can arrange its frames: "Frames", next to Remix.
    if (!isRemix && p.user_id === me.user_id) {
        const edit = article.querySelector(".frames-edit");
        edit.onclick = async () => {
            if (edit.disabled) return;
            edit.disabled = true;
            try {
                if (await familyFrames(article)) openFramesEditor(article);
            } finally {
                edit.disabled = false;
            }
        };
        edit.hidden = false;
        article.querySelector(".actions").classList.add("with-frames");
    }
}

// The family's frames (pixie strings), fetched once; null when there is no family.
async function familyFrames(article) {
    if (!article._hasFamily) return null;
    if (!article._familyInfo) {
        article._familyLoad ||= loadFamily(article).finally(() => (article._familyLoad = null));
        await article._familyLoad;
    }
    return article._familyInfo?.frames.map((f) => f.data.pixels) || null;
}

// The button on the art (bottom left): made once, kept for the life of the pixie on the page.
function artBadge(article) {
    let badge = article.querySelector(".art .frame-badge");
    if (!badge) {
        badge = document.createElement("button");
        badge.type = "button";
        badge.className = "frame-badge";
        badge.innerHTML = `<svg><use href="#i-play"/></svg><span class="frame-no"></span><span class="frame-by"></span>`;
        const stop = (e) => e.stopPropagation();
        badge.addEventListener("dblclick", stop);
        badge.addEventListener("touchend", stop);
        article.querySelector(".art").append(badge);
    }
    return badge;
}

// Before the family is loaded: "▶ Remixes (N)".
function idleBadge(article, text = article._familyLabel) {
    const badge = artBadge(article);
    badge.title = "Play this pixie's remix family as an animation";
    badge.querySelector("use").setAttribute("href", "#i-play");
    badge.querySelector(".frame-no").textContent = text;
    badge.querySelector(".frame-by").textContent = "";
    badge.classList.remove("own");
}

async function startFamily(article) {
    const badge = artBadge(article);
    if (badge.disabled) return;
    badge.disabled = true;
    idleBadge(article, "Loading…");
    try {
        await familyFrames(article);
        if (!article._anim) {
            idleBadge(article, "No remixes");
            return;
        }
        article._anim.wanted = true;
        playFrames(article._anim);
    } finally {
        badge.disabled = false;
    }
}

async function loadFamily(article) {
    const { p, rootId } = article._family;
    const [root, remixes] = await Promise.all([
        rootId === p.record_id
            ? Promise.resolve(p)
            : skapi.getRecords({ record_id: rootId }).then((r) => r.list[0]).catch(() => null), // may be deleted
        familyMembers(rootId),
    ]);
    // The remixes that reference the family's hub, and the order its owner set. The hub is read again for
    // every family load (its owner may have changed the order); pixies of one family loading together share it.
    if (Date.now() - (hubCache[rootId]?.at || 0) > 3000) delete hubCache[rootId];
    const hub = root ? await ensureHub(root).catch(() => null) : null;
    const referencing = hub ? await hubRemixes(hub.record_id) : [];
    const family = new Map();
    for (const r of [root, ...remixes, ...referencing, p]) {
        if (r?.record_id && PIXIE_TABLES.includes(r.table?.name) && r.table?.access_group !== "private" && isValid(r.data?.pixels)) {
            // The pixie on screen joins its family as before (remixes older than the index have only remix_of),
            // unless it was unlinked; the records the queries found must still belong to the family.
            const member = r === p ? r.record_id === rootId || !isUnlinked(r) : inFamily(r, rootId, hub?.record_id);
            if (member) family.set(r.record_id, r);
        }
    }
    resetFrames(article);
    if (family.size < 2 || !article.isConnected) return;
    // The owner's order first; frames it doesn't list yet (newer remixes) follow, oldest first.
    const order = Array.isArray(hub?.data?.order) ? hub.data.order : [];
    const place = (r) => (order.includes(r.record_id) ? order.indexOf(r.record_id) : Infinity);
    const time = postTime;
    const frames = [...family.values()].sort((a, b) => (place(a) - place(b)) || (time(a) - time(b)));
    article._familyInfo = { rootId, root, hub, frames };
    setupFrames(article, p.record_id, frames);
}

// Remove the animation of a pixie (before it is loaded again).
function resetFrames(article) {
    if (article._anim) {
        clearInterval(article._anim.timer);
        article._anim = null;
    }
    // The button stays on the art, waiting to play again.
    if (article._hasFamily) {
        idleBadge(article);
        artBadge(article).onclick = (e) => {
            e.stopPropagation();
            startFamily(article);
        };
    }
    article._familyInfo = null;
    article.querySelector(".remix-count").hidden = true;
}

function reloadFamily(rootId) {
    for (const key of Object.keys(queryCache)) if (key.startsWith("family:" + rootId) || key.startsWith("hub:")) delete queryCache[key];
    for (const a of document.querySelectorAll("article.post")) {
        // Families already loaded are read again, and keep playing if they were.
        if (a._family?.rootId === rootId && a._familyInfo) {
            const wanted = !!a._anim?.wanted;
            loadFamily(a).then(() => {
                if (wanted && a._anim) {
                    a._anim.wanted = true;
                    playFrames(a._anim);
                }
            });
        }
    }
}

/* ------------------------------------------------------------------ the Frames editor */

let framesEdit = null; // { rootId, hub, list }

function openFramesEditor(article) {
    const info = article._familyInfo;
    framesEdit = { rootId: info.rootId, hub: info.hub, list: info.frames.slice() };
    renderFramesEditor();
    openPanel("framesPanel");
}

function renderFramesEditor() {
    const { list, rootId } = framesEdit;
    $("frameList").replaceChildren(...list.map((f, n) => {
        const li = document.createElement("li");
        li.className = "frame-row";
        const img = document.createElement("img");
        img.src = toDataURL(f.data.pixels);
        img.alt = "";
        const text = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = `Frame ${n + 1}`;
        const by = document.createElement("small");
        by.textContent = f.record_id === rootId ? "your original" : "remix";
        getUserInfo(f.user_id).then((u) => {
            by.textContent = (f.record_id === rootId ? "your original" : "remix") + " · " + authorLabel(u);
        });
        text.append(title, by);
        const tools = document.createElement("span");
        tools.className = "frame-tools";
        const btn = (icon, label, fn, disabled = false, cls = "") => {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "btn small icon-only " + cls;
            b.setAttribute("aria-label", label);
            b.title = label;
            const svg = svgIcon(icon === "up" || icon === "down" ? "arrow" : icon);
            if (icon === "up") svg.classList.add("rot-270");
            if (icon === "down") svg.classList.add("rot-90");
            b.append(svg);
            b.disabled = disabled;
            b.onclick = fn;
            return b;
        };
        tools.append(
            btn("up", "Move up", () => moveFrame(n, -1), n === 0),
            btn("down", "Move down", () => moveFrame(n, 1), n === list.length - 1),
        );
        // The first pixie has no remove button: it can't leave its own family. Removing never deletes.
        if (f.record_id !== rootId) tools.append(btn("close", "Take this remix out of the family", () => removeFrame(f), false, "danger"));
        li.append(img, text, tools);
        return li;
    }));
}

function moveFrame(n, d) {
    const list = framesEdit.list;
    [list[n], list[n + d]] = [list[n + d], list[n]];
    renderFramesEditor();
}

/*
    The hub's owner takes a remix out of the family. Nothing is ever deleted here: deleting a pixie is only its own
    trash button. The first pixie of the family can't be taken out of its own family (it has no remove button).
    - Someone else's remix is unlinked. The hub has can_modify_referencing_records, so its owner may update a remix
      that references it, and change only its data, tags and index, or drop the reference. The update drops the
      reference to the hub (reference: null), moves remix_root and remix_hub in its data to remix_unlinked, and
      replaces the remix_root index with remix_unlinked = <its maker's user id>, so no query and no check
      (inFamily()) counts it in the family again. Its maker keeps it, with its art, caption and tags. The hub's
      owner can't move it to another table: the next time its maker opens pixie, their app finds it by that index
      and moves it to "pixies" as their regular pixie (promoteUnlinkedRemixes()). Until then it is under its
      maker's My remixes.
    - Your own remix (a frame you made of your own pixie) is unlinked the same way, with a plain update of your own
      record, and since it is yours it is moved to "pixies" as your regular pixie right away (promoteRemix()). If
      the move fails, the mark stays and your next session finishes it (promoteUnlinkedRemixes()).
    - Someone else's remix that can't be unlinked (a hub made before can_modify_referencing_records existed, which
      only the project owner can turn on for an existing hub; a remix that doesn't reference the hub; or a backend
      that refuses the update) stays in the family, and the hub's owner is told why.
*/
// Whether removeFrame() can take frame f out of the family { rootId, hub } (see above).
function canRemoveFrame(f, edit) {
    const { rootId, hub } = edit || {};
    if (!f?.record_id || f.record_id === rootId) return false;
    if (f.user_id === me.user_id) return true;
    return !!hub?.source?.can_modify_referencing_records && !!hub.record_id && f.reference === hub.record_id;
}

async function removeFrame(f) {
    const { rootId, hub } = framesEdit;
    if (!f?.record_id || f.record_id === rootId) return; // the first pixie stays in its own family
    const mine = f.user_id === me.user_id;
    if (!canRemoveFrame(f, framesEdit)) {
        alert(f.reference && f.reference === hub?.record_id
            ? "This family was made before remixes could be taken out of it, so this remix stays. Nothing was deleted."
            : "This remix was made before remix families could take remixes out, so it stays. Nothing was deleted.");
        return;
    }
    const who = mine ? "" : authorLabel(await getUserInfo(f.user_id));
    if (!confirm(mine
        ? "Take your remix out of this family? It isn't deleted: it stops being a frame here and becomes your regular pixie."
        : `Remove this remix by ${who} from your family? It isn't deleted: it stops being a frame here, and becomes ${who}'s regular pixie the next time they open pixie.`)) return;
    let unlinked;
    try {
        unlinked = await unlinkRemix(f, rootId, hub?.record_id);
    } catch (err) {
        console.warn("Remix not unlinked", err);
        alert(`This remix couldn't be taken out of the family (${err.message}). Nothing was deleted.`);
        return;
    }
    if (framesEdit?.rootId === rootId) {
        framesEdit.list = framesEdit.list.filter((x) => x !== f);
        renderFramesEditor();
    }
    // The animations on screen are read again without it.
    reloadFamily(rootId);
    if (!mine) {
        toast("Remix unlinked: it becomes its maker's regular pixie the next time they open pixie");
        return;
    }
    // Yours: it becomes your regular pixie now, not next session.
    let promoted = null;
    try {
        promoted = await promoteRemix(unlinked);
    } catch (err) {
        console.warn("Your unlinked remix not moved to your pixies yet (tried again next time):", f.record_id, err);
    }
    toast(promoted ? "Remix taken out of the family: it is now your regular pixie"
        : "Remix taken out of the family: it becomes your regular pixie the next time you open pixie");
    if (promoted) await settlePromoted([promoted], me.user_id);
}

/*
    Take a remix out of the family (see removeFrame()). The rest of its data stays as its maker shared it.
    The index marks it for its maker's app (promoteUnlinkedRemixes()), which then reads only these records. The
    hub's remix_root restriction doesn't apply: it holds only for records that reference the hub.
    Returns the record as it is now (the one on screen is not changed in place).
*/
async function unlinkRemix(f, rootId, hubId) {
    const { remix_root, remix_hub, ...data } = f.data || {};
    data.remix_unlinked = { root: remix_root || rootId, hub: remix_hub || hubId };
    const index = { name: UNLINKED_INDEX, value: f.user_id };
    await skapi.postRecord(data, { record_id: f.record_id, reference: null, index });
    return { ...f, data, index, reference: null };
}

/*
    A remix unlinked from its family (removeFrame()) becomes its maker's regular pixie. The family's maker could only
    change its data, index and reference; the table stays "remixes", which only My remixes reads. So its own maker
    moves it: once per session, in the background after signing in (guests too), the app reads your records with
    the index remix_unlinked = <your user id> (unlinkRemix() sets it) in "remixes", and in "pixies" for remixes
    shared before the "remixes" table existed, and updates each in place (same record id, so its likes and comments
    stay) into "pixies", with the settings postPixie() gives an original. Its family fields and credit go
    (remixOriginalData()), so it is an original: its own family's first pixie, with a hub of its own for remixes
    of it. Moving a record doesn't notify anyone (Skapi notifies only when a record is created).

    Two writes, so that nothing is stranded: the first moves it and keeps the index; only when the answer shows it
    in "pixies" does the second drop the index. A remix that wasn't moved, or whose index is still there, is found
    and tried again next session.
*/
// Its data as an original: the family fields and the credit go, remix_unlinked stays (it keeps it out of families).
function remixOriginalData(data) {
    const { remix_root, remix_hub, remix_of, ...rest } = data || {};
    return rest;
}

// The postRecord() config that moves an unlinked remix p into "pixies" as an original (as postPixie() posts one).
// The index is left out, so it stays until the move is confirmed.
function promotionConfig(p) {
    return {
        record_id: p.record_id,
        table: {
            name: POSTS_TABLE,
            access_group: "authorized",
            subscription: { is_subscription_record: false, upload_to_feed: true, notify_subscribers: true },
        },
        source: { prevent_multiple_referencing: true },
        reference: null,
    };
}

// The records promoteUnlinkedRemixes() moves: your own public unlinked remixes still marked with the index.
function toPromote(records, user_id) {
    return records.filter((r) => r?.record_id && r.user_id === user_id && r.table?.access_group !== "private"
        && isUnlinked(r) && r.index?.name === UNLINKED_INDEX);
}

// Move one unlinked remix into "pixies" (see above). Returns the record as it is now.
async function promoteRemix(p) {
    const data = remixOriginalData(p.data);
    const moved = await skapi.postRecord(data, promotionConfig(p));
    if (moved?.table?.name !== POSTS_TABLE) throw new Error(`not moved, still in "${moved?.table?.name}"`);
    // In "pixies" now: the mark goes. Only the config changes (data undefined keeps the data).
    const done = await skapi.postRecord(undefined, { record_id: p.record_id, index: null });
    return { ...p, ...moved, ...done, record_id: p.record_id, user_id: p.user_id, data, table: { name: POSTS_TABLE, access_group: "authorized" } };
}

let promotedFor = null; // the user whose remixes this session has looked at

async function promoteUnlinkedRemixes() {
    const user_id = me?.user_id;
    if (!user_id || promotedFor === user_id) return 0;
    promotedFor = user_id;
    const marked = (await Promise.all([REMIX_TABLE, POSTS_TABLE].map((name) => fetchAll(
        { table: { name, access_group: "authorized" }, index: { name: UNLINKED_INDEX, value: user_id } }, Infinity,
    ).catch((err) => (console.warn(`Unlinked remixes in "${name}" not checked (tried again next time):`, err), []))))).flat();
    const promoted = [];
    for (const p of toPromote(marked, user_id)) {
        try {
            promoted.push(await promoteRemix(p));
        } catch (err) {
            console.warn("Unlinked remix not moved to your pixies yet (tried again next time):", p.record_id, err);
        }
    }
    if (!promoted.length) return 0;
    await settlePromoted(promoted, user_id);
    return promoted.length;
}

// After remixes of user_id were moved to "pixies" (promoteUnlinkedRemixes(), or removeFrame() for your own).
async function settlePromoted(promoted, user_id) {
    // Each is now the first pixie of its own family: its hub is made before anything on screen asks for it.
    const hubs = await Promise.allSettled(promoted.map((p) => ensureHub(p)));
    for (const h of hubs) if (h.status === "rejected") console.warn(h.reason);
    if (me?.user_id === user_id) {
        // Families, remix lists and the lists on screen changed: read them again (the new hubs are kept).
        for (const key of Object.keys(queryCache)) delete queryCache[key];
        for (const key of Object.keys(hubCache)) if (!promoted.some((p) => p.record_id === key)) delete hubCache[key];
        if (location.hash.slice(1) !== "myprivate") initialFetch();
    }
}

async function saveFrameOrder() {
    const { hub, rootId, list } = framesEdit;
    const button = $("saveFramesButton");
    button.disabled = true;
    try {
        const order = list.map((f) => f.record_id);
        const updated = await skapi.postRecord({ ...hub.data, root: rootId, order }, { record_id: hub.record_id });
        hubCache[rootId] = Object.assign(Promise.resolve({ ...hub, ...updated, data: { ...hub.data, root: rootId, order } }), { at: Date.now() });
        closePanels();
        toast("Frame order saved");
        reloadFamily(rootId);
    } catch (err) {
        alert(err.message);
    } finally {
        button.disabled = false;
    }
}

function setupFrames(article, ownId, frames) {
    const img = article.querySelector(".art img");
    const own = Math.max(0, frames.findIndex((f) => f.record_id === ownId));
    const anim = {
        img,
        frames: frames.map((f) => ({ src: toDataURL(f.data.pixels), user_id: f.user_id, name: "" })),
        own,
        i: own,
        timer: 0,
        visible: !!article._visible,
        wanted: false, // playing because someone asked (▶ or the badge)
    };
    article._anim = anim;

    // "3 / 7 · Ann": which frame is showing and who drew it. The same button on the art; tap to pause or play.
    const badge = artBadge(article);
    badge.title = "Remix animation: tap to pause or play";
    anim.badge = badge;
    badge.onclick = (e) => {
        e.stopPropagation();
        anim.wanted = !anim.timer;
        if (anim.timer) stopFrames(anim);
        else playFrames(anim);
    };

    frames.forEach((f, n) => getUserInfo(f.user_id).then((u) => {
        anim.frames[n].name = authorLabel(u);
        if (anim.i === n) showFrame(anim, n);
    }));
    const count = article.querySelector(".remix-count");
    const remixes = frames.length - 1;
    count.textContent = ` · ${frames.length} frames`;
    count.title = `${remixes} remix${remixes === 1 ? "" : "es"} in this family`;
    count.hidden = false;
    showFrame(anim, own);
}

function showFrame(anim, n) {
    anim.i = n;
    anim.img.src = anim.frames[n].src;
    anim.badge.querySelector(".frame-no").textContent = `${n + 1}/${anim.frames.length}`;
    const by = anim.frames[n].name;
    anim.badge.querySelector(".frame-by").textContent = by ? "· " + by : "";
    anim.badge.classList.toggle("own", n === anim.own);
}

function playFrames(anim) {
    if (anim.timer) return;
    anim.badge.querySelector("use").setAttribute("href", "#i-pause");
    anim.timer = setInterval(() => showFrame(anim, (anim.i + 1) % anim.frames.length), FRAME_MS);
}

// Stopped, a pixie shows its own frame.
function stopFrames(anim) {
    clearInterval(anim.timer);
    anim.timer = 0;
    anim.badge.querySelector("use").setAttribute("href", "#i-play");
    showFrame(anim, anim.own);
}

/* ================================================================== sharing on Instagram, Threads, X... */

/*
    The Share panel: the phone's share sheet (Share…), links to post, and "Save and post it yourself"
    (saveChoices()). An animated pixie is shared and saved as a video, a still one as a picture (js/share.js).
    A video takes as long to make as it plays, so it is made only when a button asks for it: Video, or the first
    tap on the share button (browsers open the share sheet only right after a tap, so the next tap shares it).
    It is made once per opening of the panel, and the buttons waiting for it show its progress. Closing the panel,
    or opening it for another pixie, stops it (shareJob). Public pixies can also be posted as a link.
*/
let shareJob = 0;
let sharePreviewTimer = 0;

function stopSharePreview() {
    clearInterval(sharePreviewTimer);
    sharePreviewTimer = 0;
}

function canShareFile(type, ext) {
    try {
        return !!navigator.canShare?.({ files: [new File([""], "pixie." + ext, { type })] });
    } catch (err) {
        return false;
    }
}

/*
    What "Save and post it yourself" offers, in the order of its buttons: { id, label, name, make() } (make()
    gives the file's Blob, or a Promise of it), and { id, label, video: true } for the video, which openShare()
    makes. frames: the family's frames in play order (or the pixie alone); own: this pixie's frame, for the still
    formats; video: what videoSupport() said (null when the browser can't record one); name: the maker's name.
*/
function saveChoices(options) {
    const { base, frames, own, name, video } = options;
    const animated = frames.length > 1;
    const anim = animated ? "-animation" : "";
    const size = artSize(own);
    const pngScale = scaleFor(size, 512);
    const png = size * pngScale;
    // A family can mix sizes: its small GIF is then as big as it takes to show every frame with even pixels.
    const small = gifSize(frames);
    return [
        animated && video ? { id: "saveVideoButton", label: "Video", video: true } : null,
        { id: "saveImageButton", label: "Image", name: `${base}-1080.png`, make: () => makeShareImage(own, { by: name }) },
        { id: "saveGifButton", label: animated ? "GIF animation" : "GIF", name: `${base}${anim}.gif`, make: () => toGif(frames, FRAME_MS, scaleFor(small, 320)) },
        { id: "saveGifSmallButton", label: `${animated ? "GIF animation" : "GIF"} ${small}×${small}`, name: `${base}${anim}-${small}x${small}.gif`, make: () => toGif(frames, FRAME_MS, 1) },
        { id: "savePngButton", label: `PNG ${png}×${png}`, name: `${base}-${png}.png`, make: () => toBlob(own, pngScale) },
        { id: "saveIcoButton", label: `ICO ${size}×${size}`, name: `${base}.ico`, make: () => toIco(own) },
    ].filter(Boolean);
}

const SAVE_BUTTONS = ["saveVideoButton", "saveImageButton", "saveGifButton", "saveGifSmallButton", "savePngButton", "saveIcoButton"];

// The text of a button (after its icon, when it has one).
function setButtonText(button, text) {
    const label = button.querySelector(".label");
    if (label) label.textContent = text;
    else button.textContent = text;
}

// "Making video… 42%" on a button, which fills as the video is made.
function showVideoProgress(button, f) {
    const pct = Math.max(0, Math.min(100, Math.round(f * 100)));
    button.classList.add("busy");
    button.style.setProperty("--progress", pct + "%");
    setButtonText(button, `Making video… ${pct}%`);
}

function endVideoProgress(button) {
    button.classList.remove("busy");
    button.style.removeProperty("--progress");
}

/*
    A Save or share button at work. It is not disabled, since disabling the button that has focus drops focus to
    the page: it is marked aria-disabled (and aria-busy) and keeps focus, and its click does nothing meanwhile.
*/
function setWorking(button, on) {
    if (on) {
        button.setAttribute("aria-disabled", "true");
        button.setAttribute("aria-busy", "true");
    } else {
        button.removeAttribute("aria-disabled");
        button.removeAttribute("aria-busy");
    }
}

function isWorking(button) {
    return button.disabled || button.getAttribute("aria-disabled") === "true";
}

async function openShare(article, p, name) {
    openPanel("sharePanel"); // closing the panels stops what an earlier opening was making (shareJob)
    const job = ++shareJob;
    const shareButton = $("shareFileButton");
    const status = $("shareStatus");
    // Nothing set up for the pixie shared before can be tapped while this one loads.
    for (const b of [...SAVE_BUTTONS.map($), shareButton]) {
        b.disabled = true;
        b.onclick = null;
        setWorking(b, false);
        endVideoProgress(b);
    }
    $("saveVideoButton").hidden = true;
    shareButton.hidden = true;
    const record_id = p.record_id;
    status.textContent = article._hasFamily && !article._familyInfo ? "Loading the remixes…" : "";
    const frames = (await familyFrames(article)) || [p.data.pixels];
    if (job !== shareJob) return;
    status.textContent = "";
    const animated = frames.length > 1;
    const isPrivate = p.table?.access_group === "private";
    const mine = p.user_id === me.user_id;
    const caption = (p.data?.description || "").trim().slice(0, 120);
    const who = mine ? "my pixie" : `a pixie by ${name}`;
    const text = (caption ? `${caption} (${who})` : who.charAt(0).toUpperCase() + who.slice(1)) + " 👾 #pixelart #pixie";
    // The link: the app's address of the pixie, replaced by its preview address once its share card is ready.
    let url = pageUrl("index.html#post=" + encodeURIComponent(record_id));
    const own = frames[article._anim ? article._anim.own : 0];

    // Preview, playing like the post.
    stopSharePreview();
    const preview = $("sharePreview");
    let n = article._anim ? article._anim.own : 0;
    preview.src = toDataURL(frames[n]);
    if (animated) sharePreviewTimer = setInterval(() => (preview.src = toDataURL(frames[(n = (n + 1) % frames.length)])), FRAME_MS);

    // Links (public pixies only: a private one can't be opened by anyone else).
    $("shareLinkBox").hidden = isPrivate;
    $("sharePrivateNote").hidden = !isPrivate;
    const renderLinks = () => $("shareLinks").replaceChildren(...shareLinks(url, text).map((l) => {
        const a = document.createElement("a");
        a.className = "btn small";
        a.href = l.href;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = l.name;
        return a;
    }));
    renderLinks();
    if (!isPrivate) {
        shareCardUrl(p, { frames, own, caption, name }).then((cardUrl) => {
            if (cardUrl && job === shareJob) {
                url = cardUrl;
                renderLinks();
            }
        }).catch((err) => console.warn("No preview link", err));
    }
    $("copyLinkButton").onclick = async () => {
        try {
            await navigator.clipboard.writeText(url);
            toast("Link copied");
        } catch (err) {
            prompt("Copy this link:", url);
        }
    };

    // Saving: each file is made when its button is tapped.
    const base = `pixie-${record_id}`;
    const video = animated ? videoSupport() : null;
    const choices = saveChoices({ base, frames, own, name, video });
    for (const id of SAVE_BUTTONS) $(id).hidden = !choices.some((c) => c.id === id);
    for (const c of choices) {
        const b = $(c.id);
        setButtonText(b, c.label);
        b.disabled = false;
        if (c.video) continue;
        b.onclick = async () => {
            if (isWorking(b)) return;
            setWorking(b, true);
            try {
                const blob = await c.make();
                if (job === shareJob) saveFile(blob, c.name);
            } catch (err) {
                console.error(err);
                if (job === shareJob) status.textContent = err.message;
            } finally {
                if (job === shareJob) setWorking(b, false);
            }
        };
    }

    // The video, made once, on the first tap that asks for it. Its progress is on the buttons waiting for it, and
    // in the status line, which screen readers announce.
    let videoFile = null;
    let videoMaking = null;
    const videoWaiting = new Set(); // the buttons showing its progress
    const makeVideo = () => (videoMaking ||= makeShareVideo(frames, FRAME_MS, {
        onProgress: (f) => {
            if (job !== shareJob) return;
            for (const b of videoWaiting) showVideoProgress(b, f);
            status.textContent = `Making your video… ${Math.max(0, Math.min(100, Math.round(f * 100)))}%`;
        },
        isCancelled: () => job !== shareJob,
    }).then((v) => {
        videoFile = new File([v.blob], `${base}.${v.ext}`, { type: v.type });
        if (job === shareJob && !videoWaiting.has(shareButton)) setButtonText(shareButton, "Share video…");
        return videoFile;
    }, (err) => {
        videoMaking = null; // a later tap tries again
        throw err;
    }));
    // The video for a tap on button: its progress is shown on it, and it can't be tapped again meanwhile (it keeps
    // focus: setWorking()). Null when it couldn't be made (or the panel moved on). idleText() is the button's text
    // afterwards.
    const videoFor = async (button, idleText) => {
        if (videoFile) return videoFile;
        setWorking(button, true);
        videoWaiting.add(button);
        showVideoProgress(button, 0);
        if (videoWaiting.size === 1 && !videoMaking) status.textContent = "Making your video… 0%";
        try {
            return await makeVideo();
        } catch (err) {
            if (err.name !== "AbortError") {
                console.error(err);
                if (job === shareJob) status.textContent = err.message;
            }
            return null;
        } finally {
            videoWaiting.delete(button);
            if (job === shareJob) {
                endVideoProgress(button);
                setButtonText(button, idleText());
                setWorking(button, false);
            }
        }
    };
    const saveVideo = $("saveVideoButton");
    if (!saveVideo.hidden) {
        // It downloads as soon as it is made. That is long after the tap, which some browsers (iOS Safari) may not
        // allow, so the button then reads "Save video": one more tap saves the same video at once.
        saveVideo.onclick = async () => {
            if (isWorking(saveVideo)) return;
            const ready = !!videoFile;
            const file = await videoFor(saveVideo, () => (videoFile ? "Save video" : "Video"));
            if (!file || job !== shareJob) return;
            saveFile(file, file.name);
            if (!ready) status.textContent = "Your video is ready and downloading. If it doesn't, tap Save video.";
        };
    }

    // The phone's share sheet.
    const videoType = video ? video.split(";")[0] : "";
    const kind = video ? "video" : animated ? "GIF" : "image";
    const mime = video ? videoType : animated ? "image/gif" : "image/png";
    const ext = video ? (videoType === "video/mp4" ? "mp4" : "webm") : animated ? "gif" : "png";
    const sheet = canShareFile(mime, ext);
    shareButton.hidden = !sheet;
    if (!sheet) {
        status.textContent = "Pick a site below, or save the " + kind + " and post it from the app.";
        return;
    }
    const share = async (file) => {
        try {
            await navigator.share({ files: [file], title: "pixie", text: `${text} ${isPrivate ? "" : url}`.trim() });
        } catch (err) {
            if (err.name !== "AbortError") toast("Sharing didn't work: " + err.message);
        }
    };
    if (video) {
        // The first tap makes the video; the share sheet opens only right after a tap, so the next one shares it.
        const shareText = () => (videoFile ? "Share video…" : "Make video to share");
        setButtonText(shareButton, shareText());
        shareButton.disabled = false;
        shareButton.onclick = async () => {
            if (isWorking(shareButton)) return;
            if (videoFile) return share(videoFile);
            const file = await videoFor(shareButton, shareText);
            if (file && job === shareJob) status.textContent = "Your video is ready: tap Share video… to post it.";
        };
        return;
    }
    // A picture or a GIF is quick to make: it is ready before the first tap.
    setButtonText(shareButton, `Share ${kind}…`);
    try {
        const file = animated
            ? new File([toGif(frames, FRAME_MS, scaleFor(gifSize(frames), 320))], `${base}-animation.gif`, { type: "image/gif" })
            : new File([await makeShareImage(own, { by: name })], `${base}-1080.png`, { type: "image/png" });
        if (job !== shareJob) return;
        shareButton.onclick = () => share(file);
        shareButton.disabled = false;
    } catch (err) {
        console.error(err);
        if (job === shareJob) status.textContent = err.message;
    }
}

/*
    Link previews. A crawler (Threads, X, KakaoTalk...) can't see pixies (they are for signed-in users) and
    doesn't run the app, so a shared link gets a public share card: a record in "share_cards" (public) with
    the pixie's 1200 x 630 preview picture and data.__skapi__.og (title, description, picture, where to go).
    Skapi hosting answers https://pixie.skapi.com/__skapi__/og/<card id> with a page whose preview tags come from
    that card, and sends a person on to the pixie. One card per pixie per person, made the first time they share
    it. (__skapi__ is Skapi's namespace, in addresses and in record data.)
    The route exists once Skapi hosting serves it: until then, links are the app's own address.
*/
const SHARE_CARD_TABLE = { name: "share_cards", access_group: "public" };
let ogRoute = null;

function ogRouteAvailable() {
    if (!/\.skapi\.(com|app)$/.test(location.hostname)) return Promise.resolve(false);
    // The route answers an unknown card with a redirect; a host without it answers 404.
    ogRoute ||= fetch("/__skapi__/og/probe-0000", { redirect: "manual", cache: "no-store" })
        .then((res) => res.type === "opaqueredirect" || res.status === 302)
        .catch(() => false);
    return ogRoute;
}

async function shareCardUrl(p, { frames, own, caption, name }) {
    if (!(await ogRouteAvailable())) return null;
    const cardAddress = (id) => `${location.origin}/__skapi__/og/${encodeURIComponent(id)}`;
    const key = `pixie:card:${me.user_id}:${p.record_id}`;
    try {
        const saved = localStorage.getItem(key);
        if (saved) return cardAddress(saved);
    } catch (err) { /* storage blocked */ }
    // A card made on another device.
    const found = (await skapi.getRecords(
        { table: SHARE_CARD_TABLE, index: { name: "pixie", value: p.record_id } },
        { limit: 50 }
    ).catch(() => ({ list: [] }))).list.find((r) => r.user_id === me.user_id);
    let id = found?.record_id;
    if (!id) {
        const picture = await makeCardImage(own, { caption, by: name, frames: frames.length });
        const animated = frames.length > 1;
        const size = artSize(own);
        const title = (caption ? `${caption} · ` : "") + `a pixie by ${name}`;
        const rec = await skapi.postRecord(
            {
                pixie: p.record_id,
                // What Skapi hosting reads for the link preview (and nothing else of this record).
                __skapi__: {
                    og: {
                        title: title.slice(0, 190),
                        description: animated
                            ? `A ${frames.length}-frame ${size}×${size} pixel animation on pixie. Tap to watch it, remix it, or paint your own.`
                            : `${size}×${size} pixel art in NES colors on pixie. Tap to see it, remix it, or paint your own.`,
                        image: "card",
                        url: "/index.html#post=" + encodeURIComponent(p.record_id),
                    },
                },
            },
            { table: SHARE_CARD_TABLE, index: { name: "pixie", value: p.record_id } },
            [{ name: "card", file: new File([picture], "card.png", { type: "image/png" }) }]
        );
        id = rec.record_id;
    }
    try { localStorage.setItem(key, id); } catch (err) { /* storage blocked */ }
    return cardAddress(id);
}

// Your share cards of a pixie go with it.
async function deleteShareCards(record_id) {
    const mine = (await skapi.getRecords(
        { table: SHARE_CARD_TABLE, index: { name: "pixie", value: record_id } },
        { limit: 100 }
    ).catch(() => ({ list: [] }))).list.filter((r) => r.user_id === me.user_id).map((r) => r.record_id);
    if (mine.length) await skapi.deleteRecords({ record_id: mine }).catch((err) => console.warn(err));
    try { localStorage.removeItem(`pixie:card:${me.user_id}:${record_id}`); } catch (err) { /* storage blocked */ }
}

function saveFile(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function setLikeWord(article) {
    const n = Number(article.querySelector(".like-count").textContent);
    article.querySelector(".like-word").textContent = n === 1 ? "like" : "likes";
}

function setFollowButton(button, subscribed) {
    button.textContent = subscribed ? "Following" : "Follow";
    button.classList.toggle("primary", !subscribed);
    button.classList.toggle("following", !!subscribed);
    button.setAttribute("aria-pressed", String(!!subscribed));
}

async function deletePost(article, record_id) {
    if (!confirm("Delete this pixie?")) return;
    try {
        await skapi.deleteRecords({ record_id });
        deleteShareCards(record_id);
        article.remove();
        if (!section_posts.querySelector("article")) showEmptyMessage(emptyTextForView());
        toast("Pixie deleted");
    } catch (err) {
        alert(err.message);
    }
}

/*
    Comments are records in the table "comments" with the index name "comment.<record_id>".
    The four newest comments are fetched first; "Show more comments" continues from there.
*/
async function getComments(record_id, fetchMore = false) {
    const comments = await skapi.getRecords(
        { table: { name: "comments", access_group: "authorized" }, index: { name: "comment." + record_id, value: true } },
        { ascending: false, limit: 4, fetchMore }
    );
    const items = [];
    for (const c of comments.list) {
        const commenter = await getUserInfo(c.user_id);
        items.push(createCommentElement(c.user_id, commenter, c.updated, c.data?.comment));
    }
    return { items, endOfList: comments.endOfList };
}

function createCommentElement(user_id, commenter, updated, text) {
    const li = document.createElement("li");
    li.append(avatarImg(user_id, "xs"));
    const body = document.createElement("div");
    const p = document.createElement("p");
    const author = document.createElement("strong");
    author.textContent = authorLabel(commenter);
    author.dataset.author = user_id; // renamed in place if you change your name
    p.append(author, text || "");
    body.append(p, timeEl(updated));
    li.append(body);
    return li;
}

async function addComment(event, record_id, ownerId) {
    event.preventDefault();
    const form = event.target;
    const text = form.elements.comment.value.trim();
    if (!text) return;
    disableForm(form, true);
    try {
        const comment = await skapi.postRecord(
            { comment: text },
            { table: { name: "comments", access_group: "authorized" }, index: { name: "comment." + record_id, value: true } }
        );
        const article = form.closest("article");
        const counter = article.querySelector(".comment-count");
        counter.textContent = Number(counter.textContent) + 1;
        article.querySelector(".comments").prepend(createCommentElement(me.user_id, me, comment.updated, comment.data?.comment));
        form.reset();
        notifyUser(ownerId, { kind: "comment", post: record_id, text: text.slice(0, 100) }, `💬 ${authorLabel(me)} commented: ${text.slice(0, 80)}`);
    } catch (err) {
        alert(err.message);
    } finally {
        disableForm(form, false);
    }
}

/*
    A like is a record in the table "likes" that references the post.
    Because the post was uploaded with prevent_multiple_referencing, each user can like it only once.
    Unliking deletes the like record.
*/
async function like(record_id) {
    const article = document.getElementById("post-" + record_id);
    if (!article || pendingLikes.has(record_id)) return;
    const likeButton = article.querySelector(".like");
    const likeCount = article.querySelector(".like-count");
    pendingLikes.add(record_id);
    likeButton.disabled = true;
    try {
        if (likeId[record_id]) {
            await skapi.deleteRecords({ record_id: likeId[record_id] });
            delete likeId[record_id];
            likeCount.textContent = Math.max(0, Number(likeCount.textContent) - 1);
        } else {
            const record = await skapi.postRecord(null, { table: { name: "likes", access_group: "public" }, reference: record_id });
            likeId[record_id] = record.record_id;
            likeCount.textContent = Number(likeCount.textContent) + 1;
            const ownerId = article.dataset.owner;
            if (ownerId) notifyUser(ownerId, { kind: "like", post: record_id }, `❤️ ${authorLabel(me)} liked your pixie`);
        }
        likeButton.setAttribute("aria-pressed", String(!!likeId[record_id]));
        setLikeWord(article);
    } catch (err) {
        alert(err.message);
    } finally {
        likeButton.disabled = false;
        pendingLikes.delete(record_id);
    }
}

/*
    Follow with skapi.subscribe(): get_feed puts their posts in "Following",
    get_notified sends a push for each new post (once this device has notifications on).
    Unfollow with skapi.unsubscribe().
*/
function updateSubscribeButtons(user_id) {
    const buttons = document.querySelectorAll(`button.subscribe[data-user-id="${CSS.escape(user_id)}"]`);
    getSubscriptionStatus(user_id).then((subscribed) => {
        for (const button of buttons) setFollowButton(button, subscribed);
    }).catch((err) => console.error(err)).finally(() => {
        for (const button of buttons) button.disabled = pendingSubscriptions.has(user_id);
    });
}

async function subscribe(user_id) {
    if (pendingSubscriptions.has(user_id)) return;
    pendingSubscriptions.add(user_id);
    updateSubscribeButtons(user_id);
    try {
        const subscribed = await getSubscriptionStatus(user_id);
        if (subscribed) {
            await skapi.unsubscribe({ user_id });
            subscription_list[user_id] = Promise.resolve(false);
        } else {
            const sub = await skapi.subscribe({ user_id, get_feed: true, get_notified: true });
            subscription_list[user_id] = Promise.resolve(sub);
            notifyUser(user_id, { kind: "follow" }, `✨ ${authorLabel(me)} started following you`);
            toast("Following! Their new pixies show up in Following.");
        }
    } catch (err) {
        alert(err.message);
    } finally {
        pendingSubscriptions.delete(user_id);
        updateSubscribeButtons(user_id);
    }
}

/* ================================================================== views */

function viewTitle(hash) {
    const headings = { "": "Recent", mostliked: "My most liked", mostcomment: "My most commented", myposts: "My pixies", myremixes: "My remixes", myprivate: "My private pixies", feed: "Following" };
    if (headings[hash] !== undefined) return headings[hash];
    if (hash.startsWith("tag=")) return "#" + safeDecode(hash.slice(4));
    if (hash.startsWith("post=")) return "Pixie";
    if (hash.startsWith("user=")) return "Pixies";
    return "Recent";
}

function safeDecode(s) {
    try {
        return decodeURIComponent(s);
    } catch (err) {
        return s;
    }
}

function markCurrentTab(hash) {
    for (const a of document.querySelectorAll("[data-hash]")) {
        if (a.dataset.hash === hash) a.setAttribute("aria-current", "page");
        else a.removeAttribute("aria-current");
    }
}

/*
    The URL hash decides which pixies are shown. initialFetch() runs when the page loads and whenever the hash changes.
*/
async function initialFetch() {
    if (!me) return;
    // App shortcuts and notifications open these; they are actions, not views.
    const action = location.hash.slice(1);
    if (["paint", "camera", "activity", "profile", "shared"].includes(action)) {
        history.replaceState(history.state, "", location.pathname + location.search); // keeps the entry's number (see the back button)
        runAction(action);
    }
    const hash = location.hash.slice(1);
    shownView = hash;
    $("postsHeading").textContent = viewTitle(hash);
    $("viewExtra").replaceChildren();
    markCurrentTab(hash);
    fetchMoreButton.hidden = false;
    showEmptyMessage("Loading pixies…");
    window.scrollTo({ top: 0 });

    switch (hash) {
        case "mostliked":
            return getMyRanked("likes", false);
        case "mostcomment":
            return getMyRanked("comments", false);
        case "myposts":
            fetchQuery = { table: { name: POSTS_TABLE, access_group: "authorized" }, index: { name: "$user_id", value: me.user_id } };
            return getPosts(false);
        case "myremixes":
            fetchQuery = { table: { name: REMIX_TABLE, access_group: "authorized" }, index: { name: "$user_id", value: me.user_id } };
            return getPosts(false);
        case "myprivate":
            fetchQuery = { table: { name: POSTS_TABLE, access_group: "private" }, index: { name: "$user_id", value: me.user_id } };
            return getPosts(false);
        case "feed":
            return getFeed(false);
    }
    if (hash.startsWith("post=")) return getOnePost(safeDecode(hash.slice(5)));
    if (hash.startsWith("user=")) {
        const user_id = safeDecode(hash.slice(5));
        fetchQuery = { table: { name: POSTS_TABLE, access_group: "authorized" }, index: { name: "$user_id", value: user_id } };
        getUserInfo(user_id).then((u) => {
            if (location.hash.slice(1) !== hash) return;
            $("postsHeading").textContent = authorLabel(u);
            if (user_id !== me.user_id) {
                const b = document.createElement("button");
                b.type = "button";
                b.className = "btn small primary subscribe";
                b.dataset.userId = user_id;
                b.onclick = () => subscribe(user_id);
                $("viewExtra").replaceChildren(b);
                updateSubscribeButtons(user_id);
            }
        });
        return getPosts(false);
    }
    // All pixies, newest first. With "#tag=<tag>" only the posts with that tag.
    fetchQuery = { table: { name: POSTS_TABLE, access_group: "authorized" } };
    if (hash.startsWith("tag=")) fetchQuery.tag = safeDecode(hash.slice(4));
    return getPosts(false);
}

// Load the next page when the "Load more" button scrolls into view.
new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting) && !fetchMoreButton.disabled && !fetchMoreButton.hidden && section_posts.querySelector("article")) {
        fetchMoreButton.click();
    }
}, { rootMargin: "400px" }).observe(fetchMoreButton);

/* ================================================================== notifications */

/*
    Realtime: while the app is open, likes, comments and follows arrive at once.
    skapi.postRealtime() with a notification also sends a push to a user who is not connected.
*/
let realtimeReady = null;

function connectRealtime() {
    realtimeReady = skapi.connectRealtime((rt) => {
        // Skapi also delivers a private message back to its sender: only messages from others are news.
        if (rt.type === "private" && rt.message?.app === "pixie" && rt.sender && rt.sender !== me?.user_id) {
            addActivity({ ...rt.message, from: rt.sender, at: Date.now() }, true);
        }
    }).catch((err) => {
        console.warn("Realtime is not available", err);
        realtimeReady = null;
    });
}

async function notifyUser(user_id, payload, text) {
    if (!user_id || user_id === me.user_id) return;
    try {
        if (!realtimeReady) connectRealtime();
        await realtimeReady;
        await skapi.postRealtime(
            { app: "pixie", ...payload, from_name: authorLabel(me) },
            user_id,
            { title: "pixie", body: text }
        );
    } catch (err) {
        console.warn("Could not notify", err);
    }
}

function activityKey() {
    return "pixie:activity:" + me.user_id;
}

function readActivity() {
    try {
        return JSON.parse(localStorage.getItem(activityKey()) || "[]");
    } catch (err) {
        return [];
    }
}

function writeActivity(list) {
    try { localStorage.setItem(activityKey(), JSON.stringify(list.slice(0, 100))); } catch (err) { /* full */ }
}

function activityText(a) {
    const who = a.from_name || "Someone";
    if (a.kind === "like") return `${who} liked your pixie`;
    if (a.kind === "remix") return `${who} remixed your pixie`;
    if (a.kind === "comment") return `${who} commented: ${a.text || ""}`;
    if (a.kind === "push") return a.text || "Something new on pixie"; // the notification's own words
    if (a.kind === "follow") return `${who} started following you`;
    return `${who} sent you something`;
}

function addActivity(item, live) {
    if (item.from && item.from === me?.user_id) return; // never your own likes, comments or follows
    const list = readActivity();
    list.unshift({ ...item, unread: true });
    writeActivity(list);
    renderActivity();
    if (live) {
        toast(activityText(item), {
            art: avatarPixels(item.from),
            onClick: () => openActivityTarget(item),
        });
        if (item.post && (item.kind === "like") && location.hash === "#post=" + item.post) {
            const c = document.querySelector(`#post-${CSS.escape(item.post)} .like-count`);
            if (c) c.textContent = Number(c.textContent) + 1;
        }
    }
}

function openActivityTarget(item) {
    if (item.post) location.hash = "post=" + encodeURIComponent(item.post);
    else if (item.from) location.hash = "user=" + encodeURIComponent(item.from);
}

function renderActivity() {
    const list = readActivity();
    const unread = list.filter((a) => a.unread).length;
    // The number on the installed app's icon.
    if (unread) navigator.setAppBadge?.(unread).catch(() => { });
    else navigator.clearAppBadge?.().catch(() => { });
    for (const b of document.querySelectorAll("#activityButton .badge, #topActivityButton .badge")) {
        b.hidden = !unread;
        b.textContent = unread > 9 ? "9+" : unread;
    }
    const ul = $("activityList");
    ul.replaceChildren(...list.map((a) => {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.className = "activity-item" + (a.unread ? " unread" : "");
        if (a.from) b.append(avatarImg(a.from, "md"));
        const div = document.createElement("div");
        const p = document.createElement("p");
        p.textContent = activityText(a);
        const s = document.createElement("small");
        s.textContent = timeAgo(a.at);
        div.append(p, s);
        b.append(div);
        b.onclick = () => {
            closePanels();
            openActivityTarget(a);
        };
        li.append(b);
        return li;
    }));
    $("activityEmpty").hidden = list.length > 0;
}

function openActivity() {
    openPanel("activityPanel");
    navigator.serviceWorker?.controller?.postMessage({ type: "CLEAR_BADGE" });
    renderActivity();
    // Opening the list marks everything read.
    const list = readActivity();
    if (list.some((a) => a.unread)) {
        writeActivity(list.map((a) => ({ ...a, unread: false })));
        setTimeout(renderActivity, 1500);
    }
    updatePushUi();
}

/* push notifications */

function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const out = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) out[i] = rawData.charCodeAt(i);
    return out;
}

function pushSupported() {
    return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && window.isSecureContext;
}

async function currentPushSubscription() {
    if (!pushSupported()) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
}

async function updatePushUi() {
    const btn = $("pushButton"), status = $("pushStatus");
    if (isIOS && !isStandalone()) {
        btn.hidden = true;
        status.textContent = "On iPhone and iPad, notifications work in the installed app: tap Share, then \u201cAdd to Home Screen\u201d, and open pixie from your Home Screen.";
        return;
    }
    if (!pushSupported()) {
        btn.hidden = true;
        status.textContent = window.isSecureContext
            ? "This browser does not support push notifications. You still get live notifications while pixie is open."
            : "Push notifications need the app on HTTPS. You still get live notifications while pixie is open.";
        return;
    }
    btn.hidden = false;
    const sub = await currentPushSubscription().catch(() => null);
    if (sub) {
        status.textContent = "Notifications are on for this device. 🔔";
        btn.textContent = "Turn off";
        btn.className = "btn ghost";
    } else {
        status.textContent = "Get a notification on this device when someone likes, comments, remixes or follows you, and when people you follow post.";
        btn.textContent = "Turn on notifications";
        btn.className = "btn primary";
    }
}

// Ask for permission, subscribe this device with Skapi's VAPID key and register it for the logged in user.
async function enablePush() {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Notifications were not allowed. You can allow them in the browser's or the phone's settings.");
    const { VAPIDPublicKey } = await skapi.vapidPublicKey();
    const registration = (await swReady) || (await navigator.serviceWorker.register("sw.js"));
    await navigator.serviceWorker.ready;
    const subscription = (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPIDPublicKey),
    })).toJSON();
    await skapi.subscribeNotification(subscription.endpoint, subscription.keys);
    try { localStorage.setItem("pixie:push-user", me.user_id); } catch (err) { /* blocked */ }
    updatePwaBanner();
}

/*
    A device's push subscription belongs to whoever is logged in on it. On every start the subscription
    is sent to Skapi again for the current user (so it survives the browser renewing it, and follows a
    different account logging in on the same device). force: subscribe again if the browser dropped it.
*/
async function syncPushSubscription(force = false) {
    if (!pushSupported() || Notification.permission !== "granted") return;
    try {
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        /*
            A device's subscription must belong to one account only. If it was registered for another account
            (someone else logged in here before, or a guest session ended without logging out), that account's
            notifications would keep arriving on this device. Drop it, so its address stops working, and make
            a fresh one for the account logged in now.
        */
        let owner = null;
        try { owner = localStorage.getItem("pixie:push-user"); } catch (err) { /* blocked */ }
        if (sub && owner !== me.user_id) {
            await sub.unsubscribe().catch(() => { });
            sub = null;
            force = true;
        }
        if (!sub && force) {
            await enablePush();
            return;
        }
        if (!sub) return;
        const json = sub.toJSON();
        await skapi.subscribeNotification(json.endpoint, json.keys);
        try { localStorage.setItem("pixie:push-user", me.user_id); } catch (err) { /* blocked */ }
    } catch (err) {
        console.warn("Could not sync the push subscription", err);
    }
}

async function togglePush() {
    const btn = $("pushButton");
    btn.disabled = true;
    try {
        const existing = await currentPushSubscription();
        if (existing) {
            const json = existing.toJSON();
            await existing.unsubscribe();
            await skapi.unsubscribeNotification(json.endpoint, json.keys);
            toast("Notifications off");
        } else {
            await enablePush();
            toast("Notifications on 🔔");
        }
    } catch (err) {
        alert(err.message);
    } finally {
        btn.disabled = false;
        updatePushUi();
    }
}

/* ================================================================== guests */

/*
    A guest account (skapi.anonymousLogin()) is temporary: logging out deletes it at once, and Skapi deletes it
    30 minutes after the last page holding it was left, with everything it made. It can't become a real account
    and its things can't move to one, so the banner says so and offers the ways in. Closing it hides it for this
    guest account; the next guest session (a new account) shows it again.
*/
function guestBannerKey() {
    return "pixie:guest-banner:" + me.user_id;
}

function updateGuestBanner() {
    let closed = false;
    try { closed = !!localStorage.getItem(guestBannerKey()); } catch (err) { /* storage blocked */ }
    $("guestBanner").hidden = !me?.anonymous || closed;
}

$("guestBannerClose").onclick = () => {
    try { localStorage.setItem(guestBannerKey(), "1"); } catch (err) { /* storage blocked */ }
    $("guestBanner").hidden = true;
};
// Google sends the visitor back to login.html, which signs them in and returns here.
$("guestGoogleButton").onclick = () => googleLogin("index.html");

/* ================================================================== installable app (PWA) */

const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let installPrompt = null;
let updateRequested = false;

window.addEventListener("beforeinstallprompt", (event) => {
    // Keep the browser's install prompt for the Install buttons.
    event.preventDefault();
    installPrompt = event;
    updatePwaBanner();
    updateInstallUi();
});

window.addEventListener("appinstalled", () => {
    installPrompt = null;
    toast("pixie is installed 🎉 Find it on your home screen.");
    updatePwaBanner();
    updateInstallUi();
});

function canInstall() {
    return !isStandalone() && (!!installPrompt || isIOS);
}

async function installApp() {
    if (installPrompt) {
        installPrompt.prompt();
        await installPrompt.userChoice.catch(() => null);
        installPrompt = null;
        updatePwaBanner();
        updateInstallUi();
    } else if (isIOS && !isStandalone()) {
        alert("To install pixie: tap the Share button (the square with an arrow), then \u201cAdd to Home Screen\u201d.");
    }
}

function updateInstallUi() {
    const btn = $("installButton"), status = $("installStatus");
    if (isStandalone()) {
        btn.hidden = true;
        status.textContent = "You're using the pixie app. 🎉";
    } else if (canInstall()) {
        btn.hidden = false;
        status.textContent = isIOS
            ? "Add pixie to your Home Screen: it opens full screen, and on iPhone that is what turns on notifications."
            : "Install pixie: it opens full screen like an app and keeps notifications coming.";
    } else {
        btn.hidden = true;
        status.textContent = "You can install pixie from your browser's menu (\u201cInstall app\u201d or \u201cAdd to Home Screen\u201d).";
    }
}

/*
    One gentle banner above the feed: install the app, or (once installed or where it is not needed)
    turn notifications on. "Not now" hides it for a week.
*/
function bannerDismissed(kind) {
    try {
        return Date.now() - Number(localStorage.getItem("pixie:banner:" + kind) || 0) < 7 * 864e5;
    } catch (err) {
        return false;
    }
}

function updatePwaBanner() {
    const box = $("pwaBanner");
    if (!me) return (box.hidden = true);
    let kind = null;
    if (!isStandalone() && installPrompt && !bannerDismissed("install")) kind = "install";
    else if (!isStandalone() && isIOS && !bannerDismissed("ios")) kind = "ios";
    else if (pushSupported() && Notification.permission === "default" && !bannerDismissed("notify")) kind = "notify";
    box.hidden = !kind;
    if (!kind) return;
    box.dataset.kind = kind;
    const text = {
        install: "Get the pixie app: a full screen studio, and notifications for likes, comments, remixes and new followers.",
        ios: "Install pixie: tap Share, then \u201cAdd to Home Screen\u201d. On iPhone that's what turns on notifications.",
        notify: "Turn on notifications to hear about likes, comments, remixes, new followers and new pixies from people you follow.",
    }[kind];
    $("pwaBannerText").textContent = text;
    $("pwaBannerGo").textContent = { install: "Install", ios: "Got it", notify: "Turn on" }[kind];
}

/*
    The banner closes the moment its button is tapped; the work goes on in the background and ends with a toast.
    (enablePush() asks for permission first thing, still inside the tap, as browsers require.)
*/
$("pwaBannerGo").onclick = () => {
    const kind = $("pwaBanner").dataset.kind;
    $("pwaBanner").hidden = true;
    if (kind === "install") installApp().finally(updatePwaBanner);
    else if (kind === "ios") dismissBanner("ios");
    else if (kind === "notify") {
        enablePush()
            .then(() => {
                toast("Notifications on 🔔");
                updatePwaBanner();
            })
            .catch((err) => {
                // Not allowed, or the prompt was closed: no banner again for a week (Activity can still turn them on).
                dismissBanner("notify");
                toast(err.message, { ms: 6000 });
            });
    }
};
$("pwaBannerLater").onclick = () => dismissBanner($("pwaBanner").dataset.kind);

function dismissBanner(kind) {
    try { localStorage.setItem("pixie:banner:" + kind, String(Date.now())); } catch (err) { /* blocked */ }
    updatePwaBanner();
}

// A new version of the app is ready: offer it, never reload by itself (it could be mid-drawing).
function watchForUpdates(reg) {
    if (!reg) return;
    const offer = (worker) => toast("A new version of pixie is ready. Tap to update ✨", {
        ms: 20000,
        onClick: () => {
            updateRequested = true;
            worker.postMessage({ type: "SKIP_WAITING" });
        },
    });
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        w?.addEventListener("statechange", () => {
            if (w.state === "installed" && navigator.serviceWorker.controller) offer(w);
        });
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (updateRequested) location.reload();
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") reg.update().catch(() => { });
    });
}

// Messages from the service worker: notification clicks, and pushes while pixie is on screen (the device
// shows no notification then, so every kind of push is told here; the answer on the port says it was).
navigator.serviceWorker?.addEventListener?.("message", (event) => {
    const msg = event.data || {};
    if (msg.type === "OPEN" && msg.open) {
        if (["paint", "camera", "activity", "profile", "shared"].includes(msg.open)) runAction(msg.open);
        else location.hash = msg.open;
    } else if (msg.type === "PUSH") {
        const { title, body, type } = msg.data || {};
        // A push that only says "pixie" (a like, a comment, a follow) has its news in the body.
        const text = type === "record" ? title || "New pixie from someone you follow" : title && title !== "pixie" ? title : body;
        const open = msg.open || (type === "record" ? "post=" + msg.data.record_id : "activity");
        // A like, a comment or a follow is pushed only when realtime could not bring it: kept in Activity.
        if (me && type !== "record" && type !== "reference") addActivity({ kind: "push", text, at: Date.now() });
        toast(text || "Something new on pixie", {
            ms: 6000,
            onClick: () => (open.startsWith("post=") ? (location.hash = open) : runAction("activity")),
        });
        event.ports?.[0]?.postMessage("ok");
    } else if (msg.type === "RESUBSCRIBE") {
        syncPushSubscription(true);
    }
});

function runAction(action) {
    // "camera" is the shortcut of the app pixie grew out of: it opens the studio too.
    if (action === "paint" || action === "camera") openStudio();
    else if (action === "activity") openActivity();
    else if (action === "profile") openProfile();
    else if (action === "shared") openSharedPicture();
}

// A picture shared to pixie from another app (see the share target in sw.js and the manifest) becomes NES pixels.
async function openSharedPicture() {
    try {
        const cache = await caches.open("pixie-share");
        const key = new URL("shared-picture", location.href).href;
        const res = await cache.match(key);
        if (!res) return openStudio();
        const blob = await res.blob();
        await cache.delete(key);
        await importPicture(blob);
    } catch (err) {
        console.error(err);
        openStudio();
    }
}

/* ================================================================== panels */

// Close what is on top, the way Escape and the back button do. False when nothing was open.
function closeTopLayer() {
    if (!$("draftDialog").hidden) closePanels();
    else if (!$("composeSheet").hidden) closeCompose();
    else if (!$("studioSheet").hidden) requestCloseStudio();
    else if (document.querySelector(".panel:not([hidden])")) closePanels();
    else return false;
    return true;
}

function openPanel(id) {
    closePanels();
    $(id).hidden = false;
    lockScroll(true);
}

function closePanels() {
    stopSharePreview();
    shareJob++; // what the Share panel was making (a video) stops, and its results are dropped
    for (const p of document.querySelectorAll(".panel")) p.hidden = true;
    if ($("studioSheet").hidden && $("composeSheet").hidden) lockScroll(false);
}

async function openProfile() {
    openPanel("profilePanel");
    updateInstallUi();
    showName();
    renderAvatarPicker();
    getAvatar(me.user_id).then(renderAvatarPicker);
    $("guestNote").hidden = !me.anonymous;
    try {
        const u = (await skapi.getUsers({ searchFor: "user_id", value: me.user_id })).list[0];
        $("statFollowers").textContent = u?.subscribers ?? 0;
        $("statFollowing").textContent = u?.subscribed ?? 0;
    } catch (err) {
        console.error(err);
    }
}

/* ================================================================== your name */

function showName() {
    $("profileName").textContent = authorLabel(me);
    $("nameForm").hidden = true;
    $("profileName").parentElement.hidden = false;
    $("nameHint").textContent = "";
}

function editName() {
    if (me.anonymous) {
        // Skapi does not let a temporary (guest) account edit its profile.
        $("nameHint").innerHTML = 'Guests can\'t change their name. <a href="signup.html">Sign up</a> to choose one.';
        return;
    }
    $("profileName").parentElement.hidden = true;
    $("nameForm").hidden = false;
    $("nameHint").textContent = "";
    const input = $("nameInput");
    input.value = me.name || "";
    input.focus();
    input.select();
}

/*
    skapi.updateProfile({ name }) changes the name on the account. Posts and comments look their authors up
    by user id, so they show the new name from now on; the ones already on screen are updated here too.
*/
async function saveName(event) {
    event.preventDefault();
    const name = $("nameInput").value.replace(/\s+/g, " ").trim();
    if (!name) {
        $("nameHint").textContent = "Please enter a name.";
        return;
    }
    if (name === me.name) return showName();
    const form = $("nameForm");
    disableForm(form, true);
    $("nameHint").textContent = "Saving…";
    try {
        const profile = await skapi.updateProfile({ name });
        me = profile && profile.user_id ? profile : { ...me, name };
        // The cached copy of you that posts and comments use.
        userInfo[me.user_id] = Promise.resolve({ ...(await (userInfo[me.user_id] || Promise.resolve({}))), ...me });
        const label = authorLabel(me);
        for (const article of document.querySelectorAll(`article.post[data-owner="${CSS.escape(me.user_id)}"]`)) {
            article.querySelector(".uploader").textContent = label;
            article.querySelector(".cap-name").textContent = label;
        }
        for (const el of document.querySelectorAll(`[data-author="${CSS.escape(me.user_id)}"]`)) el.textContent = label;
        if (location.hash === "#user=" + encodeURIComponent(me.user_id)) $("postsHeading").textContent = label;
        showName();
        toast("Name changed ✨");
    } catch (err) {
        $("nameHint").textContent = err.message;
    } finally {
        disableForm(form, false);
    }
}

$("editNameButton").onclick = editName;
$("nameForm").onsubmit = saveName;
$("cancelNameButton").onclick = showName;

/* ================================================================== deleting your account */

/*
    Delete my account: everything you posted is deleted right away (skapi.deleteRecords() with a table and no
    record ids deletes only your own records in it). Then the account is closed:
    - an account with an email: skapi.disableAccount(); Skapi deletes the rest of it after 90 days, and logging
      in before then recovers it (login.html offers that);
    - a guest account can't be disabled, but logging out deletes it at once.
    Your remix hubs are kept: deleting one would also delete the remixes other people made of your pixies.
*/
async function deleteMyAccount() {
    const guest = !!me.anonymous;
    const question = guest
        ? "Delete your guest account and everything you made? This can't be undone."
        : "Delete your account?\n\nYour pixies, comments, likes and avatar are deleted now, and your account is closed. " +
          "The rest of it (your name and email address) is deleted after 90 days; logging in before then brings it back.";
    if (!confirm(question)) return;
    const button = $("deleteAccountButton");
    button.disabled = true;
    $("deleteAccountHint").textContent = "Deleting…";
    leavingOnPurpose = true;
    try {
        for (const [name, access_group] of [
            [POSTS_TABLE, "authorized"], [POSTS_TABLE, "private"], [REMIX_TABLE, "authorized"], ["share_cards", "public"], ["comments", "authorized"], ["likes", "public"], ["avatars", "authorized"],
        ]) {
            await skapi.deleteRecords({ table: { name, access_group } }).catch((err) => {
                if (err?.code !== "NOT_EXISTS") throw err; // nothing of yours there
            });
        }
        // This device stops getting notifications for the account.
        const sub = await currentPushSubscription().catch(() => null);
        if (sub) {
            const json = sub.toJSON();
            await skapi.unsubscribeNotification(json.endpoint, json.keys).catch(() => { });
            await sub.unsubscribe().catch(() => { });
        }
        try {
            for (const key of Object.keys(localStorage)) if (key.startsWith("pixie:") && key.includes(me.user_id)) localStorage.removeItem(key);
        } catch (err) { /* storage blocked */ }
        navigator.clearAppBadge?.().catch(() => { });
        if (guest) await skapi.logout();
        else await skapi.disableAccount(); // also logs out
        alert("Your account has been deleted. Thanks for painting with pixie!");
        location.href = pageUrl("login.html");
    } catch (err) {
        leavingOnPurpose = false;
        button.disabled = false;
        $("deleteAccountHint").textContent = "Deletes your pixies, comments, likes and avatar, and closes your account.";
        alert("Your account could not be deleted: " + err.message);
    }
}

$("deleteAccountButton").onclick = deleteMyAccount;

/* ================================================================== the back button */

/*
    Back never closes the installed app. It closes what is open on top (a menu, a dialog, the compose sheet, the
    studio, a panel); else it brings a pixie, a person's page or another list back to Recent; on Recent it does
    nothing in the installed app, and in a browser tab it leaves pixie for the page before it.
    pixie keeps one history entry above the one it opened on. A back press lands on an older entry (popstate),
    pixie does one of the above, and puts an entry on top again, so there is always one to go back from.
    The hashchange of that landing finds the shown view already in the address and loads nothing.

    Every entry carries a number in its state ({ n }), counting up. A tab or a link (a new hash) fires popstate
    too, on a new entry with no state yet: it gets the next number. Landing on a lower number is a back press.
    Arriving at pixie starts at 0 (a reload keeps its number), so the page before pixie is n + 1 entries back.
*/
let historyIndex = history.state?.n ?? 0;
history.scrollRestoration = "manual"; // landing on an older entry must not scroll the list
history.replaceState({ n: historyIndex }, "");
history.pushState({ n: ++historyIndex }, "");
window.addEventListener("popstate", (e) => {
    const n = e.state?.n;
    if (n === undefined) return history.replaceState({ n: ++historyIndex }, "");
    if (n >= historyIndex) {
        historyIndex = n; // forward
        return;
    }
    const closed = closeTopLayer();
    const view = closed ? shownView ?? "" : "";
    if (!closed && !shownView && !isStandalone()) return history.go(-(n + 1));
    history.pushState({ n: ++historyIndex }, "", location.pathname + location.search + (view ? "#" + view : ""));
    if (view !== shownView) initialFetch();
});

/* ================================================================== wiring */

$("openStudioButton").onclick = () => openStudio();
$("closeStudioButton").onclick = requestCloseStudio;
$("keepDraftButton").onclick = () => {
    closePanels();
    closeStudio();
    toast("Draft kept on this device ✏️");
};
$("deleteDraftButton").onclick = () => {
    closePanels();
    clearDraft();
    closeStudio();
    toast("Draft deleted");
};
$("cancelCloseButton").onclick = () => closePanels();
$("nextButton").onclick = () => (studioMode === "avatar" ? saveAvatarFromStudio() : openCompose());
$("editAvatarButton").onclick = editMyAvatar;
$("drawAvatarButton").onclick = () => openAvatarStudio(encode(emptyPixels(savedSize())));
for (const b of $("sizePicker").querySelectorAll("button")) b.onclick = () => setCanvasSize(Number(b.dataset.size));
$("saveFramesButton").onclick = saveFrameOrder;
for (const b of document.querySelectorAll(".tool[data-tool]")) b.onclick = () => setTool(b.dataset.tool);
$("mirrorToggle").onclick = () => {
    editor.mirror = !editor.mirror;
    setPressed("mirrorToggle", editor.mirror);
    editor.render();
};
$("gridToggle").onclick = () => {
    editor.grid = !editor.grid;
    setPressed("gridToggle", editor.grid);
    editor.render();
};
$("undoButton").onclick = () => editor.undo();
$("redoButton").onclick = () => editor.redo();
$("flipButton").onclick = () => editor.flip();
for (const b of document.querySelectorAll("[data-shift]")) {
    b.onclick = () => {
        const [dx, dy] = b.dataset.shift.split(",").map(Number);
        editor.shift(dx, dy);
    };
}
$("importInput").onchange = (e) => {
    importPicture(e.target.files[0]);
    e.target.value = "";
};
$("clearButton").onclick = () => {
    if (!editor || editor.isEmpty()) return;
    editor.clear();
    remixOf = null;
    showRemixNote();
    studioChanged();
    toast("Cleared. Undo brings it back.");
};
$("composeBackButton").onclick = closeCompose;
$("postForm").onsubmit = postPixie;
$("activityButton").onclick = openActivity;
$("topActivityButton").onclick = openActivity;
$("meButton").onclick = openProfile;
$("topMeButton").onclick = openProfile;
$("pushButton").onclick = togglePush;
$("installButton").onclick = installApp;
$("logoutButton").onclick = async () => {
    leavingOnPurpose = true;
    try {
        // This device stops getting this account's notifications (the next login registers it again).
        const sub = await currentPushSubscription().catch(() => null);
        if (sub) {
            const json = sub.toJSON();
            await skapi.unsubscribeNotification(json.endpoint, json.keys).catch(() => { });
        }
        navigator.clearAppBadge?.().catch(() => { });
        await skapi.logout();
    } catch (err) {
        console.error(err);
    }
    location.href = pageUrl("login.html");
};
for (const p of document.querySelectorAll(".panel")) {
    p.addEventListener("click", (e) => {
        if (e.target === p || e.target.closest("[data-close-panel]")) closePanels();
    });
}

// Keyboard: Escape closes; in the studio, the usual pixel editor shortcuts.
document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
        closeTopLayer();
        return;
    }
    if ($("studioSheet").hidden || !$("composeSheet").hidden || !$("draftDialog").hidden || !editor) return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && key === "z") {
        e.preventDefault();
        if (e.shiftKey) editor.redo();
        else editor.undo();
        return;
    }
    if ((e.ctrlKey || e.metaKey) && key === "y") {
        e.preventDefault();
        editor.redo();
        return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tools = { b: "pen", p: "pen", e: "eraser", f: "fill", i: "picker" };
    if (tools[key]) setTool(tools[key]);
    else if (key === "m") $("mirrorToggle").click();
    else if (key === "g") $("gridToggle").click();
    else if (e.shiftKey && e.key.startsWith("Arrow")) {
        e.preventDefault();
        const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        editor.shift(...d);
    }
});
// A back press (see the back button above) lands on an older entry and puts the shown view back: nothing to load.
window.addEventListener("hashchange", () => {
    if (location.hash.slice(1) !== shownView) initialFetch();
});
// Back online: reload the feed if it could not load.
window.addEventListener("online", () => {
    if (!section_posts.querySelector("article")) initialFetch();
    if (!realtimeReady) connectRealtime();
});

/* ================================================================== start */

(async () => {
    me = await userReady;
    if (!me) return; // service.js sends the visitor to the login page.
    for (const img of document.querySelectorAll("img[data-me-avatar]")) img.dataset.avatarOf = me.user_id;
    refreshAvatars(me.user_id);
    getAvatar(me.user_id).then(() => refreshAvatars(me.user_id));
    initialFetch();
    // Your remixes their family's maker unlinked become regular pixies (in the background; never blocks the app).
    promoteUnlinkedRemixes();
    renderActivity();
    connectRealtime();
    updateGuestBanner();
    // Installable app: banners, notifications for this account on this device, updates.
    updatePwaBanner();
    syncPushSubscription();
    swReady.then(watchForUpdates);
})();
