import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

describe("overlay manual mode card warnings", () => {
  it("warns against holding Mouse4 or Mouse5 for Push to Show", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "GSM_Overlay/components/manual-mode-card.js"),
      "utf8"
    );
    const context = vm.createContext({});
    vm.runInContext(source, context);
    const card = context.GSMManualModeCard as {
      getMouseHotkeyHoldWarning: (hotkey: string, manualModeType: string) => string;
    };

    expect(card.getMouseHotkeyHoldWarning("Mouse4", "hold")).toContain("Yomitan");
    expect(card.getMouseHotkeyHoldWarning("Ctrl+Mouse5", "hold")).toContain("Toggle");
    expect(card.getMouseHotkeyHoldWarning("Mouse4", "toggle")).toBe("");
  });
});
