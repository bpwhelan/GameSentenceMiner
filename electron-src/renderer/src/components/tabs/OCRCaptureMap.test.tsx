// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildCaptureMap } from "./OCRCaptureMap";

describe("buildCaptureMap", () => {
  it("preserves saved percentage positions and classifies special areas before ordinary capture areas", () => {
    const result = buildCaptureMap({
      coordinate_system: "percentage",
      priority_enabled: true,
      rectangles: [
        { coordinates: [0.1, 0.7, 0.8, 0.2] },
        { coordinates: [0.05, 0.1, 0.3, 0.4], is_secondary: true },
        { coordinates: [0.1, 0.1, 0.1, 0.1], is_excluded: true, is_secondary: true },
        { coordinates: [0, 0, 0.1, 0.1], is_black_hole: true },
        { coordinates: [0.4, 0.1, 0.1, 0.1], is_exclusive: true },
        { coordinates: [0.6, 0.1, 0.1, 0.1], priority: 3 }
      ]
    });
    expect(result.available).toBe(true);
    expect(result.areas.map((area) => area.kind)).toEqual([
      "normal",
      "secondary",
      "excluded",
      "black-hole",
      "normal",
      "normal"
    ]);
    expect(result.areas.map((area) => area.priority)).toEqual([0, 0, 0, 0, 1, 3]);
    expect(result.areas[0]).toMatchObject({ x: 10, y: 70, width: 80 });
    expect(result.areas[0].height).toBeCloseTo(20);
  });

  it("hides stored levels and legacy flags until priorities are explicitly enabled", () => {
    const config = { coordinate_system: "percentage", rectangles: [
      { coordinates: [0, 0, 0.5, 1], is_exclusive: true },
      { coordinates: [0.5, 0, 0.5, 1], priority: 2 }
    ] };
    for (const layout of [config, { ...config, priority_enabled: false }]) {
      expect(buildCaptureMap(layout).areas.map(area => area.priority)).toEqual([0, 0]);
    }
  });

  it("ignores unusable priorities and honors explicit zero over the legacy flag", () => {
    const priorities = [
      { is_exclusive: true, priority: 0 }, { is_secondary: true, priority: 5 },
      { is_excluded: true, is_exclusive: true }, { is_black_hole: true, priority: 2 },
      { priority: -1 }, { priority: 256 }, { priority: 0.1 }, { priority: "2" }
    ];
    const result = buildCaptureMap({
      coordinate_system: "percentage",
      priority_enabled: true,
      rectangles: priorities.map(flags => ({ coordinates: [0, 0, 1, 1], ...flags }))
    });
    expect(result.available).toBe(true);
    expect(result.areas.every(area => area.priority === 0)).toBe(true);
  });

  it("clips areas to the source and rejects malformed or unknown coordinate systems", () => {
    const clipped = buildCaptureMap({
      coordinate_system: "percentage",
      rectangles: [{ coordinates: [-0.1, 0.9, 0.3, 0.3] }]
    });
    expect(clipped.available).toBe(true);
    expect(clipped.areas[0].x).toBe(0);
    expect(clipped.areas[0].width).toBeCloseTo(20);
    expect(clipped.areas[0].height).toBeCloseTo(10);
    for (const rectangles of [
      [{}],
      [null],
      [{ coordinates: [0, 0, NaN, 1] }],
      [{ coordinates: [0, 0, -1, 1] }]
    ]) {
      expect(buildCaptureMap({ coordinate_system: "percentage", rectangles }).available).toBe(
        false
      );
    }
    expect(
      buildCaptureMap({
        coordinate_system: "screen",
        rectangles: [{ coordinates: [100, 100, 400, 200] }]
      }).available
    ).toBe(false);
    expect(buildCaptureMap(null).available).toBe(false);
  });
});
