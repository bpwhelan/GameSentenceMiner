import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { isSavedGame } from "../../lib/readerLibrary";
import type { ObsScene } from "../../types/models";
import { excludedSentences, type SentenceExclusionsSnapshot } from "../../../../shared/sentence_exclusions";

export function SentenceExclusions({ active, onChooseGame }: { active: boolean; onChooseGame?: () => void }) {
  const t = useTranslation();
  const [games, setGames] = useState<Record<string, string[]>>({});
  const [sceneNames, setSceneNames] = useState<string[]>([]);
  const [game, setGame] = useState("");
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  const text = drafts.get(game) ?? "";
  const setText = (value: string) => setDrafts(previous => {
    const next = new Map(previous);
    if (value) next.set(game, value);
    else next.delete(game);
    return next;
  });
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let latest: Record<string, string[]> | undefined;
    setLoaded(false);
    setFailed(false);
    void Promise.all([
      invokeIpc<SentenceExclusionsSnapshot>("textprocess.exclusions.list"),
      invokeIpc<ObsScene[]>("obs.getScenes").catch(() => []),
      invokeIpc<ObsScene | null>("obs.getActiveScene").catch(() => null)
    ]).then(([snapshot, scenes, current]) => {
      if (cancelled) return;
      const saved = latest ?? (snapshot?.success ? snapshot.games : undefined);
      if (!saved) throw new Error("load failed");
      const names = Array.isArray(scenes) ? scenes.filter(isSavedGame).map(scene => scene.name) : [];
      const activeGame = isSavedGame(current) ? current.name : "";
      if (activeGame && !names.includes(activeGame)) names.push(activeGame);
      setSceneNames(names);
      setGames(saved);
      setGame(activeGame || names[0] || Object.keys(saved)[0] || "");
      setLoaded(true);
    }).catch(() => { if (!cancelled) setFailed(true); });
    const off = onIpc("textprocess-exclusions-changed", (_event, value) => {
      const snapshot = value as SentenceExclusionsSnapshot;
      if (snapshot?.success && snapshot.games) {
        latest = snapshot.games;
        setGames(latest);
      }
    });
    return () => { cancelled = true; off(); };
  }, [active, attempt]);

  const change = async (sentence: string, action: "add" | "remove") => {
    if (working.current || !game || !sentence.trim()) return;
    working.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const snapshot = await invokeIpc<SentenceExclusionsSnapshot>(`textprocess.exclusions.${action}`, { game, text: sentence });
      if (!snapshot.success || !snapshot.games) throw new Error("save failed");
      setGames(snapshot.games);
      if (action === "add") setText("");
    } catch { setFailed(true); }
    finally { working.current = false; setBusy(false); }
  };

  if (!active) return null;
  const names = [...new Set([...sceneNames, ...Object.keys(games)])];
  const sentences = excludedSentences(games, game);
  return (
    <section className="sentence-exclusions" aria-labelledby="sentence-exclusions-title">
      <div className="text-processing-section-heading">
        <h2 id="sentence-exclusions-title">{t("sentenceExclusions.title")}</h2>
        <span className="ws-state">{t("sentenceExclusions.perGame")}</span>
      </div>
      <p className="text-processing-hint">{t("sentenceExclusions.description")}</p>
      {failed && <p role="alert">{t("sentenceExclusions.failed")}</p>}
      {failed && !loaded && <button type="button" className="btn-secondary"
        onClick={() => setAttempt(value => value + 1)}>{t("textProcessing.retry")}</button>}
      {!loaded ? (!failed && <p>{t("textProcessing.loading")}</p>) : <>
        <label htmlFor="sentence-exclusions-game">{t("sentenceExclusions.game")}</label>
        <select id="sentence-exclusions-game" value={game} disabled={busy || !names.length}
          onChange={event => { setGame(event.target.value); setFailed(false); }}>
          {!names.length && <option value="">{t("sentenceExclusions.noGame")}</option>}
          {names.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        {!game && onChooseGame && <button type="button" className="btn-primary" onClick={onChooseGame}>
          {t("home.workspace.chooseGame")}
        </button>}
        {game && <>
          <form onSubmit={event => { event.preventDefault(); void change(text, "add"); }}>
            <label htmlFor="sentence-exclusions-text">{t("sentenceExclusions.sentence")}</label>
            <textarea id="sentence-exclusions-text" rows={2} value={text} disabled={busy}
              placeholder={t("sentenceExclusions.placeholder")} onChange={event => setText(event.target.value)} />
            <button type="submit" className="btn-secondary" disabled={busy || !text.trim()}>{t("sentenceExclusions.add")}</button>
          </form>
          {sentences.length ? <ul className="sentence-exclusions-list">
            {sentences.map(sentence => <li key={sentence}>
              <span dir="auto">{sentence}</span>
              <button type="button" className="btn-secondary" disabled={busy}
                aria-label={t("sentenceExclusions.removeSentence", { sentence })}
                onClick={() => void change(sentence, "remove")}>{t("sentenceExclusions.remove")}</button>
            </li>)}
          </ul> : <p className="text-processing-hint">{t("sentenceExclusions.empty")}</p>}
        </>}
      </>}
    </section>
  );
}
