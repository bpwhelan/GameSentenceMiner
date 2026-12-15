"""Compare matching runs of the native ocr_corpus example. See docs/benchmarks/screenai-2026-12-07.md."""

import argparse
import json
import math
import statistics
import unicodedata
from pathlib import Path


def normalize(text, ignore_punctuation):
    return "".join(
        c for c in unicodedata.normalize("NFKC", text)
        if not c.isspace() and not (ignore_punctuation and unicodedata.category(c).startswith("P"))
    )


def distance(a, b):
    """Levenshtein distance, with linear working memory."""
    if len(a) < len(b):
        a, b = b, a
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        previous, row = row, [i]
        for j, y in enumerate(b, 1):
            row.append(min(previous[j] + 1, row[-1] + 1, previous[j - 1] + (x != y)))
    return row[-1]


def load_run(path):
    rows = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        row = json.loads(line)
        key = (row["file"], row["repeat"])
        if key in rows:
            raise ValueError(f"Duplicate sample {key} in {path}")
        rows[key] = row
    if not rows or any((name, 0) not in rows for name, _ in rows):
        raise ValueError(f"Missing first reads in {path}")
    return rows


def report(rows, labels, fixtures):
    for repeated in (False, True):
        times = sorted(row["ms"] for (_, i), row in rows.items() if (i > 0) == repeated)
        if times:
            print(f"  {'repeat' if repeated else 'first'} n={len(times)} "
                  f"median={statistics.median(times):.1f} mean={statistics.mean(times):.1f} "
                  f"p95={times[math.ceil(.95 * len(times)) - 1]:.1f} ms")
    first = {Path(name).stem: row["result"]["lines"] for (name, i), row in rows.items() if i == 0}
    if not labels.keys() <= first.keys():
        raise ValueError(f"Missing labelled images {labels.keys() - first.keys()}")
    for strip in (False, True):
        if not labels:
            break
        edits = chars = exact = 0
        for stem, expected in labels.items():
            reference = normalize("".join(expected), strip)
            actual = normalize("".join(line["text"] for line in first[stem]), strip)
            edits += distance(reference, actual)
            chars += len(reference)
            exact += reference == actual
        print(f"  {'without' if strip else 'with'} punctuation  "
              f"exact={exact}/{len(labels)} edits={edits}/{chars}")
    if fixtures:
        hits = total = 0
        for stem, lines in fixtures.items():
            boxes = [(normalize(w["text"], False), w["bounds"]) for l in first[stem] for w in l["words"]]
            for line in lines:
                for glyph in line["glyphs"]:
                    char = normalize(glyph["c"], False)
                    if not char:
                        continue
                    x = glyph["x"] + glyph["w"] / 2
                    y = glyph["y"] + glyph["h"] / 2
                    total += 1
                    hits += any(c == char and left <= x < right and top <= y < bottom
                                for c, (left, top, right, bottom) in boxes)
        print(f"  fixture glyph centers in matching individual character boxes={hits}/{total}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", nargs="+", type=Path, help="UTF-8 JSONL output files")
    parser.add_argument("--labels", type=Path, help="JSON mapping image stem to text or ordered lines")
    parser.add_argument("--fixtures", type=Path, help="Kimochi overlay-alignment directory with PNG and truth files")
    args = parser.parse_args()
    labels = json.loads(args.labels.read_text(encoding="utf-8-sig")) if args.labels else {}
    fixtures = {}
    if args.fixtures:
        for path in sorted(args.fixtures.glob("*.png")):
            lines = json.loads(path.with_suffix(".truth.json").read_text(encoding="utf-8"))["lines"]
            fixtures[path.stem] = lines
            labels[path.stem] = [line["text"] for line in lines]
        if not fixtures:
            parser.error("No PNG fixtures found")
    keys = None
    for path in args.runs:
        rows = load_run(path)
        if keys is not None and keys != rows.keys():
            parser.error(f"Sample names or repeat counts differ in {path}")
        keys = rows.keys()
        print(path.name)
        report(rows, labels, fixtures)


if __name__ == "__main__":
    main()
