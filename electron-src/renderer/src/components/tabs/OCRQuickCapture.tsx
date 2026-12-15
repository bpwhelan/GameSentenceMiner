import { useEffect, useState } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc, onIpc, sendIpc } from "../../lib/ipc";
import "./OCRTab.css";

type HotkeyConfigKey =
  | "manualOcrHotkey"
  | "menuOcrHotkey"
  | "areaSelectOcrHotkey"
  | "addAreaOcrHotkey"
  | "wholeWindowOcrHotkey"
  | "globalPauseHotkey";

type GamepadConfigKey =
  | "manualOcrGamepad"
  | "menuOcrGamepad"
  | "areaSelectOcrGamepad"
  | "addAreaOcrGamepad"
  | "wholeWindowOcrGamepad"
  | "globalPauseGamepad";

interface HotkeyActionDefinition {
  id: string;
  labelKey: string;
  compactLabelKey?: string;
  tooltipKey: string;
  hotkeyKey: HotkeyConfigKey;
  gamepadKey: GamepadConfigKey;
  command?: string;
  icon?: string;
}

export const OCR_HOTKEY_ACTIONS: readonly HotkeyActionDefinition[] = [
  {
    id: "manual",
    icon: "M4 6h16v12H4zM8 10h8m-8 4h5",
    labelKey: "ocr.hotkeys.manual",
    compactLabelKey: "ocr.workspace.quickActions.manual",
    tooltipKey: "ocr.tooltips.manualHotkey",
    hotkeyKey: "manualOcrHotkey",
    gamepadKey: "manualOcrGamepad",
    command: "ocr.manual-ocr"
  },
  {
    id: "menu",
    icon: "M4 5h16v14H4zM8 9h8m-8 3h8m-8 3h5",
    labelKey: "ocr.hotkeys.menu",
    compactLabelKey: "ocr.settings.menu",
    tooltipKey: "ocr.tooltips.menuHotkey",
    hotkeyKey: "menuOcrHotkey",
    gamepadKey: "menuOcrGamepad",
    command: "ocr.menu-ocr"
  },
  {
    id: "area",
    icon: "M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8h8v8H8z",
    labelKey: "ocr.hotkeys.areaSelect",
    compactLabelKey: "ocr.workspace.quickActions.area",
    tooltipKey: "ocr.tooltips.areaSelectHotkey",
    hotkeyKey: "areaSelectOcrHotkey",
    gamepadKey: "areaSelectOcrGamepad",
    command: "ocr.area-select-ocr"
  },
  {
    id: "add-area",
    labelKey: "ocr.hotkeys.addArea",
    tooltipKey: "ocr.tooltips.addAreaHotkey",
    hotkeyKey: "addAreaOcrHotkey",
    gamepadKey: "addAreaOcrGamepad",
    command: "ocr.add-area"
  },
  {
    id: "whole-window",
    icon: "M3 4h18v16H3zM3 8h18",
    labelKey: "ocr.hotkeys.wholeWindow",
    compactLabelKey: "ocr.workspace.quickActions.window",
    tooltipKey: "ocr.tooltips.wholeWindowHotkey",
    hotkeyKey: "wholeWindowOcrHotkey",
    gamepadKey: "wholeWindowOcrGamepad",
    command: "ocr.whole-window-ocr"
  },
  {
    id: "pause",
    labelKey: "ocr.hotkeys.pause",
    tooltipKey: "ocr.tooltips.pauseHotkey",
    hotkeyKey: "globalPauseHotkey",
    gamepadKey: "globalPauseGamepad"
  }
];

type Bindings = Partial<Record<HotkeyConfigKey, string>>;

export function quickCaptureBindings(config?: Bindings | null) {
  const manual = config?.manualOcrHotkey;
  const menu = config?.menuOcrHotkey;
  // Older profiles used the manual binding for menu scans.
  return {
    manualOcrHotkey: typeof menu === "string" && typeof manual === "string" ? manual : "Ctrl+Shift+M",
    menuOcrHotkey: typeof menu === "string" ? menu : typeof manual === "string" ? manual : "Ctrl+Shift+G",
    areaSelectOcrHotkey: typeof config?.areaSelectOcrHotkey === "string" ? config.areaSelectOcrHotkey : "Ctrl+Shift+O",
    wholeWindowOcrHotkey: typeof config?.wholeWindowOcrHotkey === "string" ? config.wholeWindowOcrHotkey : "Ctrl+Shift+W"
  };
}

export function QuickCaptureButtons({ running, bindings, compact = false }: { running: boolean; bindings: Bindings; compact?: boolean }) {
  const t = useTranslation();
  return (
    <div className="desk-quick-actions">
      {OCR_HOTKEY_ACTIONS.map(({ id, labelKey, compactLabelKey, hotkeyKey, icon, command }) => icon && command && (
        <button
          key={id}
          type="button"
          disabled={!running}
          aria-label={t(labelKey)}
          title={compact ? t(labelKey) : undefined}
          onClick={() => sendIpc(command)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d={icon} /></svg>
          <span>{t(compact && compactLabelKey ? compactLabelKey : labelKey)}</span>
          <kbd>{bindings[hotkeyKey] || t("ocr.desk.unbound")}</kbd>
        </button>
      ))}
    </div>
  );
}

export function OCRQuickCaptureWindow() {
  const t = useTranslation();
  const [running, setRunning] = useState(false);
  const [bindings, setBindings] = useState(() => quickCaptureBindings());
  useEffect(() => {
    document.title = t("ocr.workspace.quickCapture");
  }, [t]);
  useEffect(() => {
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const [state, config] = await Promise.all([
          invokeIpc<{ isRunning: boolean }>("ocr.get-running-state"),
          invokeIpc<Bindings>("ocr.get-ocr-config")
        ]);
        if (request === revision) {
          setRunning(Boolean(state?.isRunning));
          setBindings(quickCaptureBindings(config));
        }
      } catch (error) {
        if (request === revision) setRunning(false);
        console.error("Failed to load quick capture:", error);
      }
    };
    const unsubscribe = onIpc("ocr.quick-capture-changed", refresh);
    window.addEventListener("focus", refresh);
    void refresh();
    const dispose = () => {
      ++revision;
      unsubscribe();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pagehide", dispose);
    };
    window.addEventListener("pagehide", dispose);
    return dispose;
  }, []);
  return (
    <main className="ocr-desk desk-quick-window" aria-label={t("ocr.workspace.quickCapture")}>
      <QuickCaptureButtons running={running} bindings={bindings} />
      {!running && <p role="status">{t("ocr.workspace.startToCapture")}</p>}
    </main>
  );
}
