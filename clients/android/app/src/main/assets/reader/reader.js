import { createDictionaryPopup } from "./dictionary-popup/index.js";

const el = id => document.getElementById(id);
const scroller = el("scroll"), list = el("lines"), sheet = el("sheet");
let seq = 0, active = false, polling = false, timer, follow = true, revision = 0, selection;
const pending = new Map(), rows = new Map(), added = new Set(), mining = new Set();
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
function request(action, body = {}) {
    return new Promise((ok, fail) => {
        const id = ++seq;
        pending.set(id, { ok, fail });
        Gsm.request(id, action, JSON.stringify(body));
    });
}
window.readerReply = (id, data, error) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (error) job.fail(new Error(error)); else job.ok(data);
};
function message(text) {
    el("message").textContent = text;
    el("message").hidden = !text;
}
function wordKey(reader, term) { return JSON.stringify([reader, term.expression, term.reading]); }
async function lookup(text) {
    const fields = local ? { candidates: (await import("./offline.js")).candidates(text) } : { text };
    const { results, styles, reader } = await request("dictionary", fields);
    return { styles, results: results.map((r, index) => ({ ...r, query: text, reader, index })),
        states: results.map(r => local ? "unavailable" : added.has(wordKey(reader, r.term)) ? "in-anki" : "add") };
}
const popup = createDictionaryPopup(el("popup"), {
    theme: "default", opacity: 100, hasAudio: () => false,
    lookup: async text => {
        try {
            const found = await lookup(text);
            message(found.results.length ? "" : "No entry for this word.");
            return found;
        } catch (err) { message(err.message); return []; }
    },
    onExternalLink: () => {},
    onAddCard: async (result, index) => {
        if (!selection) return;
        const key = wordKey(result.reader, result.term), at = revision;
        if (mining.has(key) || added.has(key)) return;
        mining.add(key);
        popup.setCardState(index, "adding");
        message("Adding to Anki…");
        try {
            const reply = await request("mine", { lineId: selection.id, offset: selection.offset,
                text: result.query, reader: result.reader, index: result.index, term: result.term.expression, reading: result.term.reading });
            if (!["added", "updated", "existing"].includes(reply.state) || !Number.isSafeInteger(reply.noteId) || reply.noteId <= 0) {
                throw new Error("Anki did not confirm this note. Check Anki before trying again.");
            }
            added.add(key);
            if (at === revision) {
                popup.setCardState(index, "in-anki");
                message((reply.state === "existing" ? "Already in Anki" : "Saved to Anki") + " · " + result.term.expression + " · #" + reply.noteId +
                    (reply.warnings?.length ? " · " + reply.warnings.join(" ") : ""));
            }
        } catch (err) {
            if (at === revision) { popup.setCardState(index, "error"); message(err.message); }
        } finally {
            mining.delete(key);
        }
    }
});
function clearHighlight() {
    if (selection) {
        const row = rows.get(selection.id);
        if (row) row.lastElementChild.textContent = row.dataset.text;
    }
}
function closeDictionary() {
    revision++;
    const restoreFollow = selection?.follow;
    clearHighlight();
    selection = null;
    popup.clear();
    sheet.hidden = true;
    document.querySelector("main").classList.remove("reading-word");
    if (restoreFollow) { follow = true; scroller.scrollTop = scroller.scrollHeight; }
    message("");
}
window.readerBack = () => {
    if (sheet.hidden) Gsm.close();
    else if (!popup.back()) closeDictionary();
};
el("back").onclick = () => Gsm.close();
el("dismiss").onclick = closeDictionary;
async function select(row, offset) {
    const sentence = row.dataset.text;
    if (offset < 0 || offset >= sentence.length) return;
    if (offset && /[\uDC00-\uDFFF]/.test(sentence[offset])) offset--;
    const text = Array.from(sentence.slice(offset)).slice(0, 90).join("");
    if (!text.trim()) return;
    closeDictionary();
    const current = revision;
    selection = { id: row.dataset.id, offset, follow };
    document.querySelector("main").classList.add("reading-word");
    sheet.hidden = false;
    message("Looking up…");
    try {
        const found = await lookup(text);
        if (current !== revision) return;
        if (!found.results.length) { message("No dictionary entry for this word."); return; }
        const matched = found.results[0].matched;
        if (row.dataset.text === sentence && matched && text.startsWith(matched)) {
            const mark = document.createElement("mark");
            mark.textContent = matched;
            row.lastElementChild.replaceChildren(sentence.slice(0, offset), mark, sentence.slice(offset + matched.length));
        }
        message("");
        popup.render(found.results, found);
        keepWordVisible();
    } catch (err) { if (current === revision) message(err.message); }
}
// The popup can grow after its first render as it lays out more results. Keep
// the selected word above the sheet during that resize, including in landscape.
function keepWordVisible() {
    const row = selection && rows.get(selection.id);
    if (!row) return;
    const word = (row.querySelector("mark") || row.lastElementChild).getBoundingClientRect();
    const area = scroller.getBoundingClientRect();
    if (word.bottom > area.bottom) scroller.scrollTop += word.bottom - area.bottom + 4;
    else if (word.top < area.top) scroller.scrollTop += word.top - area.top - 4;
}
new ResizeObserver(() => {
    if (selection) keepWordVisible();
    else if (follow) scroller.scrollTop = scroller.scrollHeight;
}).observe(scroller);

// A caret is between glyphs. Check both neighbors so either half of a kanji selects it.
list.addEventListener("click", event => {
    const body = event.target.closest(".line");
    if (!body) return;
    const row = body.parentElement;
    const caret = document.caretRangeFromPoint(event.clientX, event.clientY);
    if (!caret || caret.startContainer.nodeType !== Node.TEXT_NODE || !body.contains(caret.startContainer)) return;
    const node = caret.startContainer, pos = caret.startOffset, range = document.createRange();
    for (const i of [pos, pos - 1]) {
        if (i < 0 || i >= node.length) continue;
        range.setStart(node, i); range.setEnd(node, i + 1);
        if (![...range.getClientRects()].some(r => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom)) continue;
        range.selectNodeContents(body); range.setEnd(node, i);
        select(row, range.toString().length);
        break;
    }
});
list.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches(".line")) { e.preventDefault(); select(e.target.parentElement, 0); }
});
function paint(lines) {
    const pinned = follow;
    const anchor = !pinned && [...list.children].find(row => row.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top);
    const before = anchor && anchor.getBoundingClientRect().top;
    const ids = new Set(lines.map(line => line.id));
    for (const [id, row] of rows) if (!ids.has(id)) { row.remove(); rows.delete(id); }
    for (const [i, line] of lines.entries()) {
        let row = rows.get(line.id);
        if (!row) {
            row = document.createElement("li"); row.dataset.id = line.id;
            const time = document.createElement("time"), body = document.createElement("div");
            body.tabIndex = 0; body.className = "line"; body.setAttribute("role", "button");
            row.append(time, body); rows.set(line.id, row);
        }
        if (row !== list.children[i]) list.insertBefore(row, list.children[i] || null);
        if (row.dataset.text !== line.text) { row.dataset.text = line.text; row.lastElementChild.textContent = line.text; }
        const date = Date.parse(line.capturedAt);
        const stamp = Number.isFinite(date) ? clock.format(date) : "";
        if (row.firstElementChild.textContent !== stamp) row.firstElementChild.textContent = stamp;
    }
    el("empty").hidden = lines.length > 0;
    if (pinned && !selection) scroller.scrollTop = scroller.scrollHeight;
    else if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - before;
}
scroller.addEventListener("scroll", () => {
    follow = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 28;
    el("latest").hidden = follow;
});
el("latest").onclick = () => { follow = true; scroller.scrollTop = scroller.scrollHeight; el("latest").hidden = true; };
async function refresh() {
    if (!active || polling) return;
    polling = true;
    try {
        const { lines } = await request("feed");
        if (active) { paint(lines); el("status").textContent = lines.length ? "Tap a word to look it up" : "Listening for game text"; }
    } catch (err) { if (active) el("status").textContent = err.message; }
    finally { polling = false; if (active) timer = setTimeout(refresh, 1200); }
}
let local = false;
window.readerStart = (game, floating, offline) => { local = offline; el("game").textContent = game; document.body.classList.toggle("floating", floating); };
window.readerVisible = visible => { active = visible; clearTimeout(timer); if (active) refresh(); };
