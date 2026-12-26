import { useEffect, useState } from "react";
import { useLocale } from "../../i18n";
import { normalizeSettingsCatalogQuery } from "./settingsCatalog";

// These are the page IDs used by GSM_Overlay/settings/navigation.js. The first
// page in a group is the landing page for a general search or a quick link.
const groups: Record<string, Record<string, string[]>> = {
  "overlay-reading-stats": {
    "tools-stats": ["stats", "goals", "reading time"],
    "tools-pomodoro": ["pomodoro", "timer", "break reminder"],
    "reading-indicators": ["indicators", "connection indicator"],
  },
  "overlay-furigana-tokenization": {
    "reading-readings": ["furigana", "pinyin", "ruby", "readings"],
    "system-tokenizer": ["tokenizer", "tokenization", "sudachi", "mecab", "jpdb"],
  },
  "overlay-display-hotkeys": {
    "interaction-hotkeys": ["hotkey", "hotkeys", "shortcut", "shortcuts"],
    "interaction-reveal": ["push to show", "reveal", "visibility"],
    "interaction-mouse": ["click through", "mouse", "text offset"],
    "interaction-behavior": ["startup", "focus", "behavior"],
  },
  "overlay-translation-reader": {
    "tools-translation": ["translation", "translate"],
    "reading-jiten": ["jiten", "vocabulary highlighting"],
    "tools-textfeed": ["text feed", "textfeed", "texthooker"],
    "tools-guide": ["vn guide", "walkthrough"],
    "tools-custom": ["custom page"],
  },
  "overlay-ocr": {
    "capture-source": ["ocr", "engine", "monitor", "capture source"],
    "capture-scanning": ["scanning", "scan schedule", "scan rate"],
    "capture-results": ["results", "disappearing text", "moving text"],
    "capture-advanced": ["advanced capture", "retries"],
    "capture-alignment": ["alignment", "calibration", "calibrate"],
  },
  "overlay-gamepad": {
    "gamepad-setup": ["gamepad", "controller"],
    "gamepad-bindings": ["bindings", "button mapping"],
    "gamepad-navigation": ["navigation", "repeat speed"],
    "gamepad-devices": ["device", "devices", "testing"],
    "gamepad-advanced": ["advanced controller", "block movement"],
    "gamepad-quick-actions": ["quick actions", "controller menu"],
  },
  "overlay-profiles-system": {
    "system-profiles": ["profiles", "profile"],
    "system-developer": ["developer", "platform override"],
  },
};

type PageNames = Record<string, { label: string }>;
const navigation = import.meta.glob<{ pages: PageNames }>("../../../../../GSM_Overlay/locales/*.json", { import: "nav" });

export function useOverlayPageNames(active: boolean) {
  const [locale] = useLocale();
  const [names, setNames] = useState<PageNames>({});
  useEffect(() => {
    if (!active) return;
    let live = true;
    const load = navigation[`../../../../../GSM_Overlay/locales/${locale}.json`];
    void load?.().then(nav => {
      if (live) setNames(nav.pages);
    }).catch(() => { /* The category and English search terms still work. */ });
    return () => { live = false; };
  }, [active, locale]);
  return names;
}

export function overlayPages(id: string, names: PageNames, platform: string) {
  return Object.entries(groups[id] ?? {})
    .filter(([page]) => page !== "capture-alignment" || platform !== "win32")
    .map(([page, words]) => {
      const name = names[page]?.label;
      return { page, name, keywords: name ? [...words, name] : words };
    });
}

export function overlayDestination(pages: ReturnType<typeof overlayPages>, query: string) {
  const normalized = normalizeSettingsCatalogQuery(query);
  let best = pages[0];
  let score = 0;
  for (const candidate of pages) {
    for (const word of candidate.keywords) {
      const term = normalizeSettingsCatalogQuery(word);
      if (!term || !normalized.includes(term)) continue;
      // A specific page like "controller menu" wins over its broad parent.
      const weight = term === normalized ? 1000 : term.length;
      if (weight > score) {
        best = candidate;
        score = weight;
      }
    }
  }
  return best;
}
