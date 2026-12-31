import { useEffect, useRef, useState } from "react";
import { excludedSentences, type SentenceExclusionsSnapshot } from "../../../shared/sentence_exclusions";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import { ContextMenu, type MenuGroup, type MenuTarget } from "./ContextMenu";

/** Look up exclusions only while a sentence menu is open, for the game that produced the line. */
export function SentenceMenu({ id, target, text, game, groups, heading, onClose, onSaved }: {
  id: string;
  target: MenuTarget;
  text: string;
  game: string;
  groups: MenuGroup[];
  heading?: string;
  onClose: () => void;
  onSaved: (removed: boolean) => void;
}) {
  const t = useTranslation();
  const [excluded, setExcluded] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    setExcluded(null);
    setFailed(false);
    if (game) void invokeIpc<SentenceExclusionsSnapshot>("textprocess.exclusions.list").then(snapshot => {
      if (cancelled) return;
      if (!snapshot.success || !snapshot.games) throw new Error();
      setExcluded(excludedSentences(snapshot.games, game).includes(text.replace(/\r\n?/g, "\n").trim()));
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; mounted.current = false; };
  }, [game, text]);

  async function toggle() {
    if (!game || excluded === null) return;
    const result = await invokeIpc<SentenceExclusionsSnapshot>(
      `textprocess.exclusions.${excluded ? "remove" : "add"}`, { game, text },
    );
    if (!result.success) throw new Error();
    if (mounted.current) onSaved(excluded);
  }

  return (
    <ContextMenu id={id} target={target} onClose={onClose} heading={heading}
      label={t("sentenceExclusions.lineActions")} error={failed ? t("sentenceExclusions.failed") : undefined}
      groups={[...groups, [{
        icon: excluded ? "check" : "exclude", disabled: excluded === null,
        label: t(excluded ? "sentenceExclusions.unexclude" : "sentenceExclusions.exclude"),
        failureLabel: t("sentenceExclusions.failed"), run: toggle,
      }]]} />
  );
}
