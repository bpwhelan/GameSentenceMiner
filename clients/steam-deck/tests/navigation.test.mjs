import assert from "node:assert/strict";
import test from "node:test";
import { adjacent, unitsFor } from "../reader/navigation.js";

function box(x1, y1, x3, y3) {
    return { x1, y1, x3, y3 };
}

test("word highlights use the OCR word boxes and character offsets use UTF-16", () => {
    const line = {
        id: "sample",
        text: "𠮷野 家",
        bounding_rect: box(0, 0, 1, 0.2),
        words: [
            { text: "𠮷野", bounding_rect: box(0.1, 0, 0.3, 0.2) },
            { text: "家", bounding_rect: box(0.7, 0, 0.8, 0.2) },
        ],
    };
    const chars = unitsFor(line, "ja", "character");
    assert.deepEqual(
        chars.map((c) => c.offset),
        [0, 2, 3, 4],
    );
    assert.deepEqual(chars[3].bounds, [0.7, 0, 0.8, 0.2]);
    assert.equal(adjacent(chars, 1, "right"), 3);
    const word = unitsFor(line, "ja", "token").find((w) => w.offset === 4);
    assert.deepEqual(word.bounds, chars[3].bounds);
});

test("up and down preserve the column across horizontal OCR rows", () => {
    const units = [0, 0.4].flatMap((y, i) =>
        unitsFor(
            { id: String(i), text: "日本", bounding_rect: box(0.1, y, 0.5, y + 0.1) },
            "ja",
            "character",
        ),
    );
    assert.equal(adjacent(units, 1, "down"), 3);
    assert.equal(adjacent(units, 3, "up"), 1);
});

test("vertical text moves down a column and left to the neighbouring column", () => {
    const units = [0.7, 0.4].flatMap((x, i) =>
        unitsFor(
            { id: String(i), text: "日本", is_vertical: true, bounding_rect: box(x, 0.1, x + 0.1, 0.5) },
            "ja",
            "character",
        ),
    );
    assert.equal(adjacent(units, 0, "down"), 1);
    assert.equal(adjacent(units, 1, "left"), 3);
    assert.equal(adjacent(units, 3, "right"), 1);
});
