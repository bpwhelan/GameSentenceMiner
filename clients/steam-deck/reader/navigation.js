// OCR boxes are normalized to the exact screenshot. Offsets sent to the
// dictionary are UTF-16, including for supplementary kanji and grapheme clusters.
function segments(text, language, granularity) {
    return [...new Intl.Segmenter(language || "ja", { granularity }).segment(text)];
}
function rect(box) {
    return [box.x1, box.y1, box.x3, box.y3].map((v) => Math.max(0, Math.min(1, v)));
}
function splitBox(items, box, vertical, positions) {
    const [x, y, right, bottom] = rect(box);
    for (const [i, item] of items.entries()) {
        const a = i / items.length,
            b = (i + 1) / items.length;
        positions.set(
            item.index,
            vertical
                ? [x, y + (bottom - y) * a, right, y + (bottom - y) * b]
                : [x + (right - x) * a, y, x + (right - x) * b, bottom],
        );
    }
}
export function unitsFor(line, language, mode) {
    const glyphs = segments(line.text, language, "grapheme");
    const positions = new Map();
    if (line.bounding_rect) {
        splitBox(glyphs, line.bounding_rect, line.is_vertical, positions);
        let cursor = 0;
        for (const word of line.words || []) {
            const text = word.text.trim(),
                start = line.text.indexOf(text, cursor);
            if (!text || start < 0 || !word.bounding_rect) continue;
            cursor = start + text.length;
            splitBox(
                glyphs.filter((g) => g.index >= start && g.index < cursor),
                word.bounding_rect,
                line.is_vertical,
                positions,
            );
        }
    }
    const units = mode === "token" ? segments(line.text, language, "word") : glyphs;
    return units.map(({ index, segment }) => {
        const boxes = glyphs
            .filter((g) => index <= g.index && g.index < index + segment.length)
            .map((g) => positions.get(g.index))
            .filter(Boolean);
        const bounds = boxes.length
            ? [
                  Math.min(...boxes.map((b) => b[0])),
                  Math.min(...boxes.map((b) => b[1])),
                  Math.max(...boxes.map((b) => b[2])),
                  Math.max(...boxes.map((b) => b[3])),
              ]
            : null;
        return {
            id: line.id,
            text: segment,
            offset: index,
            bounds,
            vertical: !!line.is_vertical,
            selectable: /[^\s\p{P}\p{S}]/u.test(segment),
        };
    });
}

// Within a written line follow reading order. Between rows/columns retain the
// nearest perpendicular position, as in the desktop overlay.
export function adjacent(units, from, direction) {
    const current = units[from];
    if (!current) return units.findIndex((u) => u.selectable);
    const xAxis = direction === "left" || direction === "right";
    const sign = direction === "up" || direction === "left" ? -1 : 1;
    if (xAxis !== current.vertical) {
        for (let i = from + sign; i >= 0 && i < units.length && units[i].id === current.id; i += sign)
            if (units[i].selectable) return i;
    }
    const axis = xAxis ? 0 : 1,
        cross = 1 - axis;
    const center = (u, a) => (u.bounds[a] + u.bounds[a + 2]) / 2;
    if (!current.bounds) return from;
    const candidates = [];
    units.forEach((u, i) => {
        if (!u.selectable || !u.bounds || i === from) return;
        const forward = sign * (center(u, axis) - center(current, axis));
        if (forward <= 0.001) return;
        if (u.id === current.id && xAxis === current.vertical) {
            // A wrapped feed line can still have a different visual row.
            const size = current.bounds[axis + 2] - current.bounds[axis];
            if (forward < size * 0.6) return;
        }
        candidates.push({ i, forward, across: Math.abs(center(u, cross) - center(current, cross)) });
    });
    if (!candidates.length) return from;
    const nearest = Math.min(...candidates.map((c) => c.forward));
    const band = (current.bounds[axis + 2] - current.bounds[axis]) * 0.55;
    const row = candidates.filter((c) => c.forward <= nearest + band);
    row.sort((a, b) => a.across - b.across || a.forward - b.forward);
    return row[0].i;
}
