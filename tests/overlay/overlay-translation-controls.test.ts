import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { expect, it } from "vitest";

function between(source: string, start: string, end: string) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw new Error(`Missing overlay code: ${start}`);
  return source.slice(first, last);
}

it("applies a translation binding edit to the running gamepad configuration", () => {
  const source = fs.readFileSync(path.resolve("GSM_Overlay/index.html"), "utf8");
  const context = vm.createContext({ window: {} });
  vm.runInContext([
    between(source, "  const GAMEPAD_NAVIGATION_OPTIONS = [", "  // Keyboard setting keys"),
    "const KEYBOARD_SETTING_KEYS = []; const showFurigana = false;",
    "const dictionaryReader = 'yomitan'; const gamepadInputSuppressed = false; const overlayCaptureAvailable = true;",
    between(source, "  function shouldUseGamepadHandler()", "  async function ensureGamepadModuleLoaded()"),
    "let currentConfig; function syncGamepadHandlerLifecycle() { currentConfig = getGamepadHandlerConfig(); }",
    "let update; const ipcRenderer = { on: (_channel, handler) => { update = handler; } };",
    between(source, "  // Re-initialize when settings change", "  // Expose for debugging"),
  ].join("\n"), context);
  expect(vm.runInContext("getGamepadHandlerConfig().translateButton", context)).toBe(-1);
  for (const binding of ["RB + X", "Disabled", 0]) {
    context.nextBinding = binding;
    expect(vm.runInContext("update(null, { gamepadTranslateButton: nextBinding }); currentConfig.translateButton", context)).toBe(binding);
  }
});
