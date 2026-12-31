import type { MouseEvent } from "react";
import type { Terminal } from "@xterm/xterm";
import { useTranslation } from "../i18n";
import { menuTarget, useContextMenu, type MenuGroup } from "./ContextMenu";

export function useTerminalMenu(active: boolean) {
  const t = useTranslation();
  const { menu, showMenu } = useContextMenu(active);

  function openTerminalMenu(event: MouseEvent<HTMLElement>, terminal: Terminal | null, groups: MenuGroup[], hasOutput = true) {
    const target = menuTarget(event, terminal?.textarea ?? event.currentTarget);
    // Keep the terminals' one-click copy gesture when text is already selected.
    if (terminal?.hasSelection()) {
      window.clipboard.writeText(terminal.getSelection());
      terminal.clearSelection();
      return;
    }
    showMenu({ target, label: t("app.tabs.logs"), groups: [
      [terminal && hasOutput && { icon: "copy", label: t("app.context.copyLogs"), run: () => {
        terminal.selectAll();
        const text = terminal.getSelection().replace(/[\r\n]+$/, "");
        terminal.clearSelection();
        if (text) return window.clipboard.writeText(text);
      } }],
      ...groups,
    ] });
  }

  return { menu, openTerminalMenu };
}
