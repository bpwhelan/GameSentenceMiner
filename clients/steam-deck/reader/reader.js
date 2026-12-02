import { createDictionaryPopup } from "../../android/app/src/main/assets/reader/dictionary-popup/index.js";
import { adjacent, unitsFor } from "./navigation.js";

const el = (id) => document.getElementById(id);
const jobs = new Map(),
    saved = new Set(),
    writes = new Set();
let port,
    sequence = 0,
    screenRequest = 0,
    feedRequest = 0,
    lookupRequest = 0;
let view = "screen",
    mode = "token",
    frame,
    feed = [],
    units = [],
    buttons = [],
    active = -1;
let entries = [],
    entry = 0,
    chosen,
    feedTimer;
function send(action, args = {}) {
    return new Promise((resolve, reject) => {
        const id = ++sequence;
        jobs.set(id, { resolve, reject });
        port.postMessage({ action, args, id });
    });
}
function notice(text) {
    el("notice").textContent = text;
}
function fit() {
    if (!frame) return;
    const stage = el("screen").getBoundingClientRect();
    const scale = Math.min(stage.width / frame.width, stage.height / frame.height);
    Object.assign(el("picture").style, {
        width: frame.width * scale + "px",
        height: frame.height * scale + "px",
    });
}
new ResizeObserver(fit).observe(el("screen"));
const lines = () => (view === "screen" ? frame?.lines || [] : feed);
function select(index, scroll = false) {
    buttons[active]?.classList.remove("active");
    active = index;
    buttons[index]?.classList.add("active");
    el("selected").textContent = units[index]?.text || "";
    if (scroll && view === "feed") buttons[index]?.scrollIntoView({ block: "nearest" });
}
function paint(anchor = units[active]) {
    const container = el(view === "screen" ? "targets" : "history");
    const fragment = document.createDocumentFragment();
    const scroll = container.scrollTop;
    units = [];
    buttons = [];
    active = -1;
    for (const line of lines()) {
        const spans = unitsFor(line, frame?.language, mode);
        let row = fragment;
        if (view === "feed") {
            row = document.createElement("div");
            row.className = "line";
            const time = document.createElement("time");
            const date = new Date(line.capturedAt);
            time.textContent = Number.isFinite(+date)
                ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                : "";
            row.append(time);
            fragment.append(row);
        }
        for (const unit of spans) {
            const index = units.length;
            const b = document.createElement(view === "screen" ? "button" : "span");
            if (view === "screen") {
                if (!unit.bounds) continue;
                const [x, y, r, d] = unit.bounds;
                Object.assign(b.style, {
                    left: x * 100 + "%",
                    top: y * 100 + "%",
                    width: (r - x) * 100 + "%",
                    height: (d - y) * 100 + "%",
                });
                b.setAttribute("aria-label", unit.text);
            } else b.textContent = unit.text;
            b.tabIndex = -1;
            b.dataset.index = String(index);
            units.push(unit);
            buttons.push(b);
            row.append(b);
        }
    }
    container.replaceChildren(fragment);
    container.scrollTop = scroll;
    const restore = anchor
        ? units.findIndex(
              (u) =>
                  u.id === anchor.id && u.offset <= anchor.offset && u.offset + u.text.length > anchor.offset,
          )
        : -1;
    select(restore >= 0 ? restore : units.findIndex((u) => u.selectable));
}
for (const id of ["targets", "history"])
    el(id).addEventListener("click", (e) => {
        const target = e.target.closest("[data-index]");
        if (target && units[+target.dataset.index]?.selectable) {
            select(+target.dataset.index);
            void lookup();
        }
    });
function receiveFrame(result) {
    if (result.error) {
        if (view === "screen") notice(result.error);
        return;
    }
    frame = result.value;
    el("shot").src = frame.image;
    el("picture").hidden = false;
    fit();
    if (view === "screen") {
        paint();
        notice(
            frame.warning ||
                (units.length
                    ? ""
                    : "No text found on this screen. Try another frame or open the text feed."),
        );
    }
}
async function refreshFrame() {
    const version = ++screenRequest;
    notice("Reading game screen…");
    try {
        const value = await send("snapshot");
        if (version === screenRequest) receiveFrame({ value });
    } catch (e) {
        if (version === screenRequest && view === "screen") notice(e.message);
    }
}
async function refreshFeed() {
    clearTimeout(feedTimer);
    const version = ++feedRequest;
    try {
        const next = (await send("feed")).reverse();
        if (view !== "feed" || version !== feedRequest) return;
        if (JSON.stringify(next) !== JSON.stringify(feed)) {
            feed = next;
            paint();
        }
        notice(feed.length ? "" : "Waiting for game dialogue…");
    } catch (e) {
        if (view === "feed" && version === feedRequest) notice(e.message);
    } finally {
        if (view === "feed" && version === feedRequest) feedTimer = setTimeout(refreshFeed, 2500);
    }
}
function switchView() {
    closePopup();
    clearTimeout(feedTimer);
    ++feedRequest;
    view = view === "feed" ? "screen" : "feed";
    el("screen").hidden = view !== "screen";
    el("history").hidden = view !== "feed";
    el("view").textContent = view === "screen" ? "Game screen" : "Text feed";
    el("feed").lastChild.textContent = view === "screen" ? " Text feed" : " Game screen";
    paint(null);
    if (view === "feed") {
        notice(feed.length ? "" : "Loading text feed…");
        void refreshFeed();
    } else {
        fit();
        notice(
            frame ? frame.warning || (units.length ? "" : "No text in this frame.") : "Reading game screen…",
        );
        if (!frame) void refreshFrame();
    }
}
function move(direction) {
    if (view === "feed") {
        const rect = el("history").getBoundingClientRect();
        units.forEach((u, i) => {
            const r = buttons[i].getBoundingClientRect();
            u.bounds = [
                r.left / rect.width,
                r.top / rect.height,
                r.right / rect.width,
                r.bottom / rect.height,
            ];
        });
    }
    select(adjacent(units, active, direction), true);
}
function closePopup() {
    ++lookupRequest;
    chosen = null;
    entries = [];
    entry = 0;
    popup.clear();
    el("sheet").hidden = true;
    el("feedback").textContent = "";
}
const keyOf = (r) => JSON.stringify([r.reader, r.term.expression, r.term.reading]);
const popup = createDictionaryPopup(el("popup"), {
    theme: "default",
    opacity: 100,
    hasAudio: () => false,
    onExternalLink: () => {},
    onAddCard: (result, index) => void mine(result, index),
});
async function lookup() {
    const unit = units[active],
        line = lines().find((l) => l.id === unit?.id);
    if (!line) return;
    closePopup();
    chosen = { id: line.id, offset: unit.offset };
    const version = lookupRequest;
    const query = Array.from(line.text.slice(unit.offset)).slice(0, 90).join("");
    el("sheet").hidden = false;
    el("feedback").textContent = "Looking up…";
    try {
        const found = await send("dictionary", { text: query });
        if (version !== lookupRequest) return;
        entries = found.results.map((r, index) => ({ ...r, index, reader: found.reader, query }));
        el("feedback").textContent = entries.length ? "" : "No dictionary entry for this word.";
        if (entries.length)
            popup.render(entries, {
                styles: found.styles,
                states: entries.map((r) => (saved.has(keyOf(r)) ? "in-anki" : "add")),
            });
        markEntry(0);
    } catch (e) {
        if (version === lookupRequest) el("feedback").textContent = e.message;
    }
}
function markEntry(index) {
    entry = Math.max(0, Math.min(entries.length - 1, index));
    if (entries.length) popup.setCurrent(entry);
    el("prev").disabled = entry === 0;
    el("next").disabled = entry + 1 >= entries.length;
    el("add").disabled =
        !entries[entry] || saved.has(keyOf(entries[entry])) || writes.has(keyOf(entries[entry]));
}
async function mine(r, index) {
    if (!chosen || !r) return;
    const key = keyOf(r),
        version = lookupRequest;
    if (saved.has(key) || writes.has(key)) return;
    writes.add(key);
    popup.setCardState(index, "adding");
    el("feedback").textContent = "Adding to Anki…";
    el("add").disabled = true;
    try {
        const reply = await send("mine", {
            lineId: chosen.id,
            offset: chosen.offset,
            text: r.query,
            reader: r.reader,
            index: r.index,
            term: r.term.expression,
            reading: r.term.reading,
        });
        if (
            !["added", "updated", "existing"].includes(reply.state) ||
            !Number.isSafeInteger(reply.noteId) ||
            reply.noteId <= 0
        )
            throw Error("Anki did not confirm this note. Check Anki before trying again.");
        saved.add(key);
        if (version === lookupRequest) {
            popup.setCardState(index, "in-anki");
            el("feedback").textContent =
                (reply.state === "existing" ? "Already in Anki" : "Saved to Anki") +
                " · " +
                r.term.expression +
                (reply.noteId ? " · #" + reply.noteId : "") +
                (reply.warnings?.length ? " · " + reply.warnings.join(" ") : "");
        }
    } catch (e) {
        if (version === lookupRequest) {
            popup.setCardState(index, "error");
            el("feedback").textContent = e.message;
        }
    } finally {
        writes.delete(key);
        if (version === lookupRequest) markEntry(entry);
    }
}
function input(key) {
    if (key === "back") {
        if (!el("sheet").hidden) closePopup();
        else if (view === "feed") switchView();
        else port.postMessage({ action: "close" });
        return;
    }
    if (key === "feed") {
        switchView();
        return;
    }
    if (!el("sheet").hidden) {
        if (key === "mode") void mine(entries[entry], entry);
        else if (["previous", "left", "next", "right"].includes(key))
            markEntry(entry + (/previous|left/.test(key) ? -1 : 1));
        else if (key === "up" || key === "down") {
            const inner = popup.element.shadowRoot?.querySelector(".gsm-hoshidicts-content-scroll");
            const scroller = inner && inner.scrollHeight > inner.clientHeight ? inner : el("popup");
            scroller.scrollBy({ top: (key === "up" ? -1 : 1) * 100 });
        }
        return;
    }
    if (key === "lookup") void lookup();
    else if (key === "mode") {
        mode = mode === "token" ? "character" : "token";
        el("unit").lastChild.textContent = mode === "token" ? " Tokens" : " Characters";
        paint();
    } else if (["up", "down", "left", "right"].includes(key)) move(key);
}
for (const [id, key] of Object.entries({
    back: "back",
    feed: "feed",
    unit: "mode",
    dismiss: "back",
    prev: "previous",
    next: "next",
    add: "mode",
}))
    el(id).onclick = () => input(key);
el("refresh").onclick = () => {
    closePopup();
    if (view === "screen") void refreshFrame();
    else void refreshFeed();
};
const channel = new MessageChannel();
port = channel.port1;
port.onmessage = ({ data }) => {
    if (data.game) {
        el("game").textContent = data.game;
        notice("Reading game screen…");
        return;
    }
    if (data.initial) {
        if (!screenRequest) receiveFrame(data.initial);
        return;
    }
    if (data.key) {
        input(data.key);
        return;
    }
    const j = jobs.get(data.id);
    if (!j) return;
    jobs.delete(data.id);
    if (data.error) j.reject(Error(data.error));
    else j.resolve(data.value);
};
parent.postMessage("gsm-reader-ready", "*", [channel.port2]);
document.addEventListener("pointerup", () => port?.postMessage({ action: "focus" }));
document.addEventListener("keydown", (e) => {
    const key = {
        ArrowUp: "up",
        ArrowDown: "down",
        ArrowLeft: "left",
        ArrowRight: "right",
        Enter: "lookup",
        Escape: "back",
        x: "feed",
        y: "mode",
    }[e.key];
    if (key) {
        e.preventDefault();
        input(key);
    }
});
