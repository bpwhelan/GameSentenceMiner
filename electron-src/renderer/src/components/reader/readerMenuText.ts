/// <reference lib="es2022.intl" />
import type { MouseEvent } from "react";
import { menuSelection } from "../ContextMenu";

function plainText(fragment: DocumentFragment | Element) {
  fragment.querySelectorAll("rt, rp").forEach(node => node.remove());
  const lines = Array.from(fragment.querySelectorAll(".reading-text, .reading-translation"));
  return lines.length ? lines.map(line => line.textContent).join("\n") : fragment.textContent ?? "";
}

/** Prefer an explicit selection, then Jiten's token, then the word under the pointer. */
export function readerMenuText(event: MouseEvent, line: Element, locale: string) {
  const element = event.target as Element;
  if (menuSelection(line)) {
    const range = window.getSelection()!.getRangeAt(0);
    return { selection: plainText(range.cloneContents()), word: "" };
  }

  const token = element.closest(".jiten-word:not(.unparsed)");
  if (token) return { selection: "", word: plainText(token.cloneNode(true) as Element).trim() };
  const paragraph = element.closest(".reading-text, .reading-translation");
  const empty = { selection: "", word: "" };
  if (!paragraph || !Intl.Segmenter || (!event.clientX && !event.clientY)) return empty;
  const { clientX: x, clientY: y } = event;
  const caret = document.caretPositionFromPoint?.(x, y);
  const fallback = !caret && document.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? (fallback && fallback.startContainer);
  const offset = caret?.offset ?? (fallback && fallback.startOffset);
  if (!(node instanceof Text) || typeof offset !== "number" || !paragraph.contains(node)) return empty;

  // A caret can fall on either side of a glyph, or beyond the last glyph in a line.
  const range = document.createRange();
  for (const index of [offset, offset - 1]) {
    if (index < 0 || index >= node.length) continue;
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    const rect = range.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
    const segment = new Intl.Segmenter(locale, { granularity: "word" }).segment(node.data).containing(index);
    if (segment?.isWordLike) return { selection: "", word: segment.segment };
  }
  return empty;
}
