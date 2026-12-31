import { useEffect } from "react";
import { useTranslation, type TranslateFn } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import {
  handlesOwnMenu, menuSelection, menuTarget, useContextMenu, type MenuAction, type MenuGroup,
} from "./ContextMenu";

export function dictionaryAction(t: TranslateFn, text: string, sentence: string): MenuAction | null {
  const query = text.trim();
  // Match the native reader's UTF-16 limits. Never send a partial word or an unrelated sentence.
  if (!query || query.length > 200) return null;
  const context = sentence.length <= 100_000 && sentence.includes(query) ? sentence : query;
  return {
    icon: "dictionary", label: t("reader.openDictionary"),
    run: () => invokeIpc("reader.openDictionary", { text: query, context }),
  };
}

export function selectionActions(t: TranslateFn, text: string, sentence = text, allowLookup = true): MenuGroup {
  if (!text) return [];
  return [
    { icon: "copy", label: t("app.context.copySelection"), run: () => window.clipboard.writeText(text) },
    allowLookup && dictionaryAction(t, text, sentence),
  ];
}

export function captureActions(t: TranslateFn, {
  text, original = text, selection, copyLabel, preview,
}: {
  text: string;
  original?: string;
  selection: string;
  copyLabel: string;
  preview?: (text: string) => void;
}): MenuGroup[] {
  const source = original || text;
  return [
    selectionActions(t, selection, text),
    [!!text && { icon: "copy", label: copyLabel, run: () => window.clipboard.writeText(text) },
      !!original && original !== text && { icon: "copy", label: t("app.context.copyOriginal"),
        run: () => window.clipboard.writeText(original) }],
    [!selection && dictionaryAction(t, text || original, source),
      preview && !!source && { icon: "advanced", label: t("app.context.previewFilters"), run: () => preview(source) }],
  ];
}

export function linkActions(t: TranslateFn, url: string, allowOpen = true): MenuGroup {
  return [
    { icon: "link", label: t("app.context.copyLink"), run: () => window.clipboard.writeText(url) },
    allowOpen && { icon: "external", label: t("stats.toolbar.openBrowser"), run: () => invokeIpc("open-external", url) },
  ];
}

interface DesktopActions {
  find: (query?: string) => void;
  chooseGame: () => void;
  addGame: () => void;
  settings: () => void;
  logs: () => void;
}

/** Run last so specialized surfaces, including the terminals, get first refusal. */
export function DesktopContextMenu({ actions }: { actions?: DesktopActions }) {
  const t = useTranslation();
  const { menu, showMenu } = useContextMenu();
  useEffect(() => {
    const open = (event: MouseEvent) => {
      const element = event.target;
      if (element instanceof Element && element.closest('[role="menu"]')) {
        event.preventDefault();
        return;
      }
      if (!(element instanceof Element) || handlesOwnMenu(event)) return;
      const anchor = element.closest<HTMLElement>('button, a[href], [tabindex], dialog, [role="dialog"]')
        ?? (element instanceof HTMLElement ? element : document.body);
      const target = menuTarget(event, anchor);
      // Keep commands inside the current dialog. Navigation behind a modal can discard work.
      const modal = element.closest('dialog, [role="dialog"]') ?? document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])');
      const selected = menuSelection(element);
      // Auxiliary windows (including the card editor) have clipboard access only.
      const link = element.closest<HTMLAnchorElement>("a[href]");
      const url = link && ["https:", "http:"].includes(link.protocol) ? link.href : "";
      if (selected || url) {
        showMenu({ target, groups: [
          selectionActions(t, selected, selected, !!actions),
          [actions && !modal && !!selected.trim() && {
            icon: "search", label: t("app.context.findSelection"), run: () => actions.find(selected.trim()),
          }],
          url ? linkActions(t, url, !!actions) : [],
        ] });
        return;
      }
      if (!actions || modal) return;
      showMenu({ target, groups: [
        [{ icon: "search", label: t("app.tools.find"), run: () => actions.find(),
          shortcut: t(window.gsmEnv?.platform === "darwin" ? "app.tools.findShortcutMac" : "app.tools.findShortcut") }],
        [{ icon: "reader", label: t("home.workspace.chooseGame"), run: actions.chooseGame },
          { icon: "add", label: t("home.workspace.addGame"), run: actions.addGame }],
        [{ icon: "activity", label: t("stats.logs"), run: actions.logs },
          { icon: "settings", label: t("app.tabs.settings"), run: actions.settings }],
      ] });
    };
    document.addEventListener("contextmenu", open);
    return () => document.removeEventListener("contextmenu", open);
  }, [actions, showMenu, t]);
  return menu;
}
