import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  filterAgentScriptCandidatesForQuery,
  normalizeAgentScriptPathForCompare,
  type AgentScriptEntry,
} from "../../../shared/agent_scripts";
import { intlLocale, useLocale, useTranslation } from "../i18n";
import { WorkspaceIcon } from "./Workspace";
import type { AgentScriptLibrary } from "./useAgentScriptSearch";
import { useModalDialog } from "./useModalDialog";
import "./AgentScriptSearchDialog.css";

interface AgentScriptSearchDialogProps {
  library: AgentScriptLibrary;
  selectedPath?: string;
  onClose: () => void;
  onSelect: (scriptPath: string) => void;
}

const matchLabels = {
  id: "captureWizard.agent.byId",
  scene: "captureWizard.agent.byGame",
  window: "captureWizard.agent.byWindow",
  process: "captureWizard.agent.byExecutable",
} as const;

export function AgentScriptMatchReason({ entry }: { entry: AgentScriptEntry }) {
  const t = useTranslation();
  return entry.matchedBy ? t(matchLabels[entry.matchedBy]) : null;
}

const ScriptOption = memo(function ScriptOption({
  entry, selected, recommended, showPaths, first, onSelect,
}: {
  entry: AgentScriptEntry;
  selected: boolean;
  recommended: boolean;
  showPaths: boolean;
  first: boolean;
  onSelect: AgentScriptSearchDialogProps["onSelect"];
}) {
  const t = useTranslation();
  const { display, alternateTitle } = entry;
  return (
    <button
      type="button"
      className="launcher-script-option agent-script-search-option"
      aria-pressed={selected}
      data-recommended={recommended || undefined}
      tabIndex={first ? 0 : -1}
      onClick={() => onSelect(entry.path)}
    >
      <span className="script-option-body">
        <span className="script-option-heading">
          <strong>{display.title}</strong>
          {display.platform && <span className="script-option-platform">{display.platform}</span>}
        </span>
        {alternateTitle && <span className="script-option-alias">{alternateTitle}</span>}
        {(display.details.length > 0 || recommended) && (
          <span className="script-option-details">
            {display.details.length > 0 && <span>{display.details.join(" · ")}</span>}
            {recommended && <span className="script-option-reason"><AgentScriptMatchReason entry={entry} /></span>}
          </span>
        )}
        {showPaths && <span className="script-option-path mono-text">{entry.path}</span>}
      </span>
      {selected && <span className="script-option-selected">
        <WorkspaceIcon name="check" />{t("captureWizard.agent.selected")}
      </span>}
    </button>
  );
});

export function AgentScriptSearchDialog({
  library, selectedPath = "", onClose, onSelect,
}: AgentScriptSearchDialogProps) {
  const t = useTranslation();
  const [locale] = useLocale();
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const dialog = useModalDialog(search);
  const titleId = useId();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [platform, setPlatform] = useState("");
  const [showPaths, setShowPaths] = useState(false);
  const { entries, recommendation, suggestions, sceneName } = library;
  const selectedKey = normalizeAgentScriptPathForCompare(selectedPath);
  const platforms = useMemo(() =>
    Array.from(new Set(entries.map(entry => entry.display.platform).filter(Boolean))).sort(),
  [entries]);
  const { featured, others } = useMemo(() => {
    const inScope = platform ? entries.filter(entry => entry.display.platform === platform) : entries;
    if (query.trim()) return { featured: [], others: filterAgentScriptCandidatesForQuery(inScope, query) };
    const featured = suggestions.filter(entry => inScope.includes(entry));
    const others = inScope.filter(entry => !featured.includes(entry));
    const selected = others.findIndex(entry => entry.key === selectedKey);
    if (selected > 0) others.unshift(...others.splice(selected, 1));
    return { featured, others };
  }, [entries, platform, query, selectedKey, suggestions]);
  const count = featured.length + others.length;
  const first = featured[0] ?? others[0];

  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [query, platform]);

  function navigate(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const inSearch = event.target === search.current;
    if (event.key === "Enter" && inSearch && first && (query.trim() || first === recommendation)) {
      event.preventDefault();
      onSelect(first.path);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (inSearch && (event.key === "Home" || event.key === "End")) return;
    const rows = results.current?.querySelectorAll<HTMLButtonElement>(".agent-script-search-option");
    if (!rows?.length) return;
    event.preventDefault();
    const index = Array.prototype.indexOf.call(rows, event.target);
    if (event.key === "ArrowUp" && index === 0) return search.current?.focus();
    const next = event.key === "Home" ? 0 : event.key === "End" || (inSearch && event.key === "ArrowUp")
      ? rows.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
    rows[next]?.focus();
  }

  function renderOption(entry: AgentScriptEntry) {
    return <ScriptOption key={entry.key} entry={entry} first={entry === first}
      selected={entry.key === selectedKey} recommended={entry === recommendation}
      showPaths={showPaths} onSelect={onSelect} />;
  }

  return (
    <dialog ref={dialog} className="agent-script-search-dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header className="script-search-header">
        <div>
          <h2 id={titleId}>{t("captureWizard.agent.pickerTitle")}</h2>
          {sceneName && <p>{sceneName}</p>}
        </div>
        <button type="button" className="script-search-close" aria-label={t("captureWizard.agent.pickerClose")} onClick={onClose}>
          <WorkspaceIcon name="close" />
        </button>
      </header>
      <div className="script-search-tools">
        <label className="script-search-field">
          <WorkspaceIcon name="search" />
          <input type="search" ref={search} value={query}
            aria-label={t("captureWizard.agent.searchPlaceholder")} aria-controls={listId}
            placeholder={t("captureWizard.agent.searchPlaceholder")}
            onKeyDown={navigate} onChange={event => setQuery(event.target.value)} />
        </label>
        {platforms.length > 0 && (
          <select aria-label={t("captureWizard.agent.platform")} value={platform}
            onChange={event => setPlatform(event.target.value)}>
            <option value="">{t("captureWizard.agent.allPlatforms")}</option>
            {platforms.map(value => <option key={value}>{value}</option>)}
          </select>
        )}
      </div>
      <div id={listId} ref={results} className="script-search-results" onKeyDown={navigate}>
        {featured.length > 0 && (
          <section className="script-search-featured">
            <h3>{t(recommendation ? "captureWizard.agent.recommended" : "captureWizard.agent.possibleMatches")}</h3>
            {featured.map(renderOption)}
          </section>
        )}
        {others.length > 0 && (
          <section>
            <h3>{t(query.trim() ? "captureWizard.agent.results" :
              featured.length ? "captureWizard.agent.otherScripts" : "captureWizard.agent.library")}</h3>
            {others.map(renderOption)}
          </section>
        )}
        {!count && <div className="script-search-empty">
          <p>{t("captureWizard.agent.pickerNoResults")}</p>
          <button type="button" onClick={() => { setQuery(""); setPlatform(""); search.current?.focus(); }}>
            {t("captureWizard.agent.resetFilters")}
          </button>
        </div>}
      </div>
      <footer className="script-search-footer">
        <span role="status">{t("captureWizard.agent.count", {
          count: count.toLocaleString(intlLocale(locale)),
          total: entries.length.toLocaleString(intlLocale(locale)),
        })}</span>
        <label>
          <input type="checkbox" checked={showPaths} onChange={event => setShowPaths(event.target.checked)} />
          {t("captureWizard.agent.showPaths")}
        </label>
      </footer>
    </dialog>
  );
}
