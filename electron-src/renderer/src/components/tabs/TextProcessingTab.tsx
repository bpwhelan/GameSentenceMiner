import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { PROCESSOR_META } from "../../lib/textProcessorMetadata";
import { useTranslation } from "../../i18n";
import { WorkspaceIcon, WorkspaceNavigation } from "../Workspace";
import { SentenceExclusions } from "./SentenceExclusions";
import "./TextProcessingTab.css";

export interface TextReplacementRule {
  enabled: boolean;
  mode: string;
  find: string;
  replace: string;
  case_sensitive: boolean;
  whole_word: boolean;
}

interface TextProcessingConfig {
  string_replacement: {
    enabled: boolean;
    rules: TextReplacementRule[];
  };
  processor_order: string[];
  remove_repeated_chars: boolean;
  remove_repeated_chars_config: { repeat_count: number; keep_non_repeated: boolean };
  remove_repeated_lines_v2: boolean;
  remove_repeated_lines_config: { repeat_count: number };
  remove_control_chars: boolean;
  language_filter: boolean;
  language_filter_config: { mode: string };
  remove_non_japanese: boolean;
  remove_newlines: boolean;
  remove_numbers: boolean;
  remove_english: boolean;
  remove_curly_braces: boolean;
  remove_angle_brackets: boolean;
  extract_bracketed_text: boolean;
  extract_lines: boolean;
  extract_lines_config: { max_lines: number; from_end: boolean };
  unicode_normalize: boolean;
  unicode_normalize_config: { form: string };
}

interface LatestTextProcessingInput {
  text: string;
  processed_text?: string;
  source?: string;
  source_display_name?: string;
  time?: string;
}

interface TextProcessingPreviewResult {
  success: boolean;
  result?: string;
  error?: string;
}

const LANGUAGE_FILTER_MODES = ["blocks", "trim", "strict"] as const;

function getDefaultConfig(): TextProcessingConfig {
  return {
    string_replacement: { enabled: false, rules: [] },
    processor_order: PROCESSOR_META.map((p) => p.id),
    remove_repeated_chars: false,
    remove_repeated_chars_config: { repeat_count: 1, keep_non_repeated: true },
    remove_repeated_lines_v2: true,
    remove_repeated_lines_config: { repeat_count: 1 },
    remove_control_chars: true,
    language_filter: false,
    language_filter_config: { mode: "blocks" },
    remove_non_japanese: false,
    remove_newlines: false,
    remove_numbers: false,
    remove_english: false,
    remove_curly_braces: false,
    remove_angle_brackets: false,
    extract_bracketed_text: false,
    extract_lines: false,
    extract_lines_config: { max_lines: 3, from_end: true },
    unicode_normalize: false,
    unicode_normalize_config: { form: "NFKC" },
  };
}

function normalizeConfig(rawConfig: Partial<TextProcessingConfig> | null | undefined): TextProcessingConfig {
  const defaults = getDefaultConfig();
  const raw = rawConfig ?? {};
  const allIds = PROCESSOR_META.map((p) => p.id);
  const rawOrder = Array.isArray(raw.processor_order) ? [...raw.processor_order] : [...defaults.processor_order];
  if (!rawOrder.includes("language_filter")) {
    const position = rawOrder.findIndex((id) => id === "remove_non_japanese" || id === "remove_newlines");
    rawOrder.splice(position < 0 ? rawOrder.length : position, 0, "language_filter");
  }
  const missing = allIds.filter((id) => !rawOrder.includes(id));

  return {
    ...defaults,
    ...raw,
    string_replacement: {
      ...defaults.string_replacement,
      ...raw.string_replacement,
      rules: Array.isArray(raw.string_replacement?.rules) ? raw.string_replacement.rules : [],
    },
    processor_order: [...rawOrder.filter((id) => allIds.includes(id)), ...missing],
    remove_repeated_chars_config: {
      ...defaults.remove_repeated_chars_config,
      ...raw.remove_repeated_chars_config,
    },
    remove_repeated_lines_config: {
      ...defaults.remove_repeated_lines_config,
      ...raw.remove_repeated_lines_config,
    },
    language_filter_config: {
      mode: LANGUAGE_FILTER_MODES.some((mode) => mode === raw.language_filter_config?.mode)
        ? raw.language_filter_config!.mode : defaults.language_filter_config.mode,
    },
    extract_lines_config: {
      ...defaults.extract_lines_config,
      ...raw.extract_lines_config,
    },
    unicode_normalize_config: {
      ...defaults.unicode_normalize_config,
      ...raw.unicode_normalize_config,
    },
  };
}

function isProcessorEnabled(config: TextProcessingConfig, id: string): boolean {
  if (id === "string_replacement") return config.string_replacement.enabled;
  if (id === "remove_repeated_lines") return config.remove_repeated_lines_v2;
  return (config as any)[id] ?? false;
}

function setProcessorEnabled(config: TextProcessingConfig, id: string, enabled: boolean): TextProcessingConfig {
  const next = { ...config };
  if (id === "string_replacement") {
    next.string_replacement = { ...next.string_replacement, enabled };
  } else if (id === "remove_repeated_lines") {
    next.remove_repeated_lines_v2 = enabled;
  } else {
    (next as any)[id] = enabled;
  }
  return next;
}

type Page = "rules" | "excluded";

interface TextProcessingTabProps {
  active: boolean;
  requestedPage?: { page: Page; sample?: string };
  onChooseGame?: () => void;
}

type EditHistory = { undo: TextProcessingConfig[]; redo: TextProcessingConfig[] };
const HISTORY_LIMIT = 30;

// The native serializer can reorder object keys when it echoes a saved profile.
function savedRules(config: TextProcessingConfig) {
  return JSON.stringify(config, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

export function TextProcessingTab({ active, requestedPage, onChooseGame }: TextProcessingTabProps) {
  const t = useTranslation();
  const [config, setConfig] = useState<TextProcessingConfig>(getDefaultConfig());
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [profileName, setProfileName] = useState("");
  const [previewState, setPreviewState] = useState<"normal" | "busy" | "failed" | "filtered">("normal");
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [page, setPage] = useState<Page>(requestedPage?.page ?? "rules");
  const [reordering, setReordering] = useState(false);
  const [expandedProcessor, setExpandedProcessor] = useState<string | null>(null);
  const [history, setHistory] = useState<EditHistory>({ undo: [], redo: [] });
  const [ruleRevision, setRuleRevision] = useState(0);
  const typing = useRef<HTMLInputElement | null>(null);
  const viewingRules = active && page === "rules";
  const [previewInput, setPreviewInput] = useState(requestedPage?.sample ?? "");
  const [previewOutput, setPreviewOutput] = useState("");
  const [followingLatestText, setFollowingLatestText] = useState(!requestedPage?.sample);
  const [previewCollapsed, setPreviewCollapsed] = useState(false);

  useLayoutEffect(() => {
    if (requestedPage) {
      setPage(requestedPage.page);
      setReordering(false);
      if (requestedPage.sample) {
        setFollowingLatestText(false);
        setPreviewCollapsed(false);
        setPreviewInput(requestedPage.sample);
      }
    }
  }, [requestedPage]);

  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const configRef = useRef(config);
  const editing = useRef<{name:string; before:TextProcessingConfig} | null>(null);
  const writes = useRef(Promise.resolve());
  const reloadAfterSave = useRef(false);
  const pendingSave = useRef<TextProcessingConfig | null>(null);
  const inFlight = useRef<TextProcessingConfig | null>(null);
  const previewRequest = useRef(0);
  const dragItem = useRef<number | null>(null);
  const needsRefresh = useRef(true);

  useEffect(() => {
    if (!viewingRules) {
      needsRefresh.current = true;
      return;
    }
    if (pendingSave.current) {
      // A different game may have become active while this tab was hidden.
      if (editing.current) reloadAfterSave.current = true;
      return;
    }
    setLoadFailed(false);
    let cancelled = false;
    const initialConfig = configRef.current;
    const scoped = window.gsmEnv?.shell === "tauri";
    if (scoped && needsRefresh.current) setLoaded(false);
    needsRefresh.current = false;
    const read = scoped ? invokeIpc<{name:string;config:Partial<TextProcessingConfig>}>("textprocess.loadProfile")
      : invokeIpc<Partial<TextProcessingConfig> | null>("textprocess.load").then(cfg=>({name:"",config:cfg}));
    read.then(({name,config:cfg}) => {
      if (cancelled || pendingSave.current || configRef.current !== initialConfig) return;
      const next = normalizeConfig(cfg);
      // A save can trigger a refresh. Only reset history on an actual profile or configuration change.
      if (!loaded || (editing.current?.name ?? "") !== name || savedRules(configRef.current) !== savedRules(next)) {
        setHistory({ undo: [], redo: [] });
        setRuleRevision(version => version + 1);
        setExpandedProcessor(next.string_replacement.enabled && next.string_replacement.rules.length ? "string_replacement" : null);
        setReordering(false);
        typing.current = null;
      }
      editing.current = scoped ? { name, before: next } : null;
      setProfileName(name);
      configRef.current = next;
      setConfig(next);
      setLoaded(true);
    }).catch(() => {
      if (!cancelled && !pendingSave.current && configRef.current === initialConfig) {
        setLoaded(false);
        setLoadFailed(true);
      }
    });
    return () => { cancelled = true; };
  }, [viewingRules, loadAttempt]);

  useEffect(() => {
    if (!viewingRules || window.gsmEnv?.shell !== "tauri") return;
    return onIpc("settings.mining.changed", () => {
      if (pendingSave.current) reloadAfterSave.current=true;
      else setLoadAttempt(n=>n+1);
    });
  }, [viewingRules]);

  useEffect(() => {
    if (!viewingRules || !followingLatestText) return;
    // Ignore the initial read if a newer line arrived, or the user started a sample.
    let awaitingLatest = true;
    const update = (latest: LatestTextProcessingInput | null | undefined) => {
      if (typeof latest?.text === "string" && latest.text) setPreviewInput(latest.text);
    };
    const unsubscribe = onIpc("textprocess-latest-text", (_event, payload) => {
      awaitingLatest = false;
      update(payload as LatestTextProcessingInput);
    });
    invokeIpc<LatestTextProcessingInput | null>("textprocess.latestText")
      .then(latest => { if (awaitingLatest) update(latest); })
      .catch(() => {});
    return () => { awaitingLatest = false; unsubscribe(); };
  }, [viewingRules, followingLatestText]);

  const applyConfig = useCallback((next: TextProcessingConfig) => {
    configRef.current = next;
    pendingSave.current = next;
    setSaving(true);
    setConfig(next);
  }, []);

  const updateConfig = useCallback((updater: (prev: TextProcessingConfig) => TextProcessingConfig) => {
    const before = configRef.current;
    const next = updater(before);
    if (before === next) return;
    const focused = document.activeElement;
    const field = focused instanceof HTMLInputElement && ["text", "number"].includes(focused.type) ? focused : null;
    const continuedTyping = field !== null && typing.current === field;
    typing.current = field;
    if (!continuedTyping) {
      setHistory(current => ({ undo: [...current.undo, before].slice(-HISTORY_LIMIT), redo: [] }));
    }
    applyConfig(next);
  }, [applyConfig]);

  const restore = (direction: "undo" | "redo") => {
    const steps = history[direction];
    if (!steps.length) return;
    const opposite = direction === "undo" ? "redo" : "undo";
    setHistory({ ...history, [direction]: steps.slice(0, -1), [opposite]: [...history[opposite], configRef.current] });
    typing.current = null;
    setRuleRevision(version => version + 1);
    // A new identity prevents an older in-flight save from acknowledging this edit.
    applyConfig({ ...steps[steps.length - 1] });
  };

  const commit = useCallback((next:TextProcessingConfig) => {
    const scope=editing.current;
    type Result={success:boolean; error?:string};
    if (!scope) return invokeIpc<Result>("textprocess.save",next);
    const write = writes.current.then(async ()=>{
      const result=await invokeIpc<Result>("textprocess.saveProfile",{name:scope.name,before:scope.before,after:next});
      if(result.success) scope.before=next;
      return result;
    });
    writes.current=write.then(()=>{},()=>{});
    return write;
  },[]);
  const saveConfig = useCallback(async (next: TextProcessingConfig) => {
    if (pendingSave.current !== next || inFlight.current === next) return;
    inFlight.current = next;
    try {
      const result = await commit(next);
      if (pendingSave.current !== next) return;
      if (result.success) {
        pendingSave.current = null;
        setSaving(false);
        setSaveError("");
        if (reloadAfterSave.current) {
          reloadAfterSave.current = false;
          setLoadAttempt(n => n + 1);
        }
      } else {
        setSaveError(result.error || t("textProcessing.saveFailed"));
      }
    } catch {
      if (pendingSave.current === next) {
        setSaveError(t("textProcessing.saveFailed"));
      }
    } finally {
      if (inFlight.current === next) inFlight.current = null;
    }
  }, [commit, t]);

  useEffect(() => {
    const next = pendingSave.current;
    if (!next) return;
    if (!active) {
      void saveConfig(next);
      return;
    }
    const timer = setTimeout(() => { void saveConfig(next); }, 250);
    return () => clearTimeout(timer);
  }, [active, config, saveConfig]);

  useEffect(() => {
    const flushPendingSave = () => {
      if (pendingSave.current && pendingSave.current !== inFlight.current) {
        // Dispatch the last edit before the renderer leaves; there is no UI for an error here.
        void commit(pendingSave.current).catch(() => {});
      }
    };
    window.addEventListener("beforeunload", flushPendingSave);
    return () => {
      window.removeEventListener("beforeunload", flushPendingSave);
      flushPendingSave();
      pendingSave.current = null;
    };
  }, [commit]);

  const moveProcessor = useCallback((fromIndex: number, toIndex: number) => {
    updateConfig((prev) => {
      const order = [...prev.processor_order];
      const [moved] = order.splice(fromIndex, 1);
      order.splice(toIndex, 0, moved);
      return { ...prev, processor_order: order };
    });
  }, [updateConfig]);

  const dropProcessor = (index: number) => {
    const from = dragItem.current;
    dragItem.current = null;
    setDragOverIndex(null);
    if (from !== null && from !== index) moveProcessor(from, index);
  };

  useEffect(() => {
    if (!viewingRules || !loaded) return;

    const requestId = previewRequest.current + 1;
    previewRequest.current = requestId;

    setPreviewState(previewInput ? "busy" : "normal");
    setPreviewOutput("");
    if (!previewInput) {
      return;
    }

    const timer = setTimeout(() => {
      invokeIpc<TextProcessingPreviewResult>("textprocess.preview", { text: previewInput, config })
        .then((result) => {
          if (previewRequest.current !== requestId) return;
          if (result.success) {
            setPreviewOutput(result.result ?? "");
            setPreviewState(result.result ? "normal" : "filtered");
          } else {
            setPreviewOutput("");
            setPreviewState("failed");
          }
        })
        .catch(() => {
          if (previewRequest.current !== requestId) return;
          setPreviewOutput("");
          setPreviewState("failed");
        });
    }, 250);

    return () => {
      clearTimeout(timer);
      ++previewRequest.current;
    };
  }, [viewingRules, loaded, previewInput, config, previewAttempt]);

  const orderedProcessors = useMemo(() => {
    return config.processor_order.map((id) => PROCESSOR_META.find((p) => p.id === id)!).filter(Boolean);
  }, [config.processor_order]);

  if (!active) return null;

  const enabledCount = orderedProcessors.filter(proc => isProcessorEnabled(config, proc.id)).length;
  const activeReplacementCount = config.string_replacement.rules.filter(rule => rule.enabled).length;
  const totalReplacementCount = config.string_replacement.rules.length;
  const hasEdits = history.undo.length > 0 || history.redo.length > 0;
  return (
    <div className="tab-panel active text-processing-panel">
      <div className="gsm-workspace text-processing-desk" onBlur={() => { typing.current = null; }}>
        <header className="ws-page-header text-processing-header">
          <div className="text-processing-title">
            <h1>{t("app.tabs.textProcessing")}</h1>
            {viewingRules && profileName && (
              <span className="text-processing-profile-pill">{t("textProcessing.editingProfile", { name: profileName })}</span>
            )}
          </div>
          {viewingRules && loaded && !saveError && (
            <div className="text-processing-actions">
              <span className="text-processing-hint">
                {t(saving ? "textProcessing.saving" : hasEdits ? "textProcessing.workspace.saved" : "textProcessing.autoSave")}
              </span>
              {hasEdits && <>
                <button type="button" className="filter-undo" disabled={!history.undo.length} onClick={() => restore("undo")}>
                  {t("textProcessing.undo")}
                </button>
                <button type="button" className="filter-redo" disabled={!history.redo.length} onClick={() => restore("redo")}>
                  {t("textProcessing.redo")}
                </button>
              </>}
            </div>
          )}
          {saveError && (
            <div className="text-processing-actions">
              <span role="status" className="notice-badge error">{saveError}</span>
              <button type="button" className="btn-secondary" onClick={() => {
                if (pendingSave.current) void saveConfig(pendingSave.current);
              }}>{t("textProcessing.retry")}</button>
            </div>
          )}
        </header>

        <div className="ws-section-bar">
          <WorkspaceNavigation<Page> prefix="filters" value={page}
            items={[{ id: "rules", label: t("textProcessing.processorListTitle") },
              { id: "excluded", label: t("sentenceExclusions.title") }]}
            label={t("app.tabs.textProcessing")}
            onChange={value => { setPage(value); setReordering(false); setDragOverIndex(null); }} />
          {viewingRules && loaded && <div className="ws-header-actions">
            <span className="ws-state">{t("textProcessing.workspace.enabledCount", { count: enabledCount, total: orderedProcessors.length })}</span>
            <button type="button" className="filter-reorder" aria-pressed={reordering}
              onClick={() => { setReordering(value => !value); setDragOverIndex(null); }}>
              {t(reordering ? "textProcessing.done" : "textProcessing.reorder")}
            </button>
          </div>}
        </div>

        <section id="filters-view-excluded" role="tabpanel" aria-labelledby="filters-nav-excluded"
          className="text-processing-excluded" hidden={page !== "excluded"}>
          <SentenceExclusions active={page === "excluded"} onChooseGame={onChooseGame} />
        </section>
        <section id="filters-view-rules" role="tabpanel" aria-labelledby="filters-nav-rules"
          className="text-processing-body" hidden={!viewingRules}>
          {!loaded ? (
            <div className="text-processing-loading">
              {loadFailed ? <>
                <p role="alert">{t("textProcessing.loadFailed")}</p>
                <button className="btn-secondary" onClick={() => setLoadAttempt(value => value + 1)}>{t("textProcessing.retry")}</button>
              </> : t("textProcessing.loading")}
            </div>
          ) : <>
            <div className="text-processing-processors" data-reordering={reordering}>
              <div className="text-processing-processors-inner">
                {reordering && <p className="text-processing-reorder-banner">{t("textProcessing.dragToReorder")}</p>}
                <div className="processor-list" role="list" aria-labelledby="filters-nav-rules">
                  {orderedProcessors.map((proc, index) => {
                    const enabled = isProcessorEnabled(config, proc.id);
                    const isExpanded = !reordering && expandedProcessor === proc.id && proc.hasConfig;
                    const badge = proc.id === "string_replacement" && totalReplacementCount > 0
                      ? t("textProcessing.rules.activeSummary", { active: activeReplacementCount, total: totalReplacementCount })
                      : proc.id === "unicode_normalize" && enabled
                        ? config.unicode_normalize_config.form
                        : null;
                    return (
                    <div
                      key={proc.id}
                      role="listitem"
                      className={`processor-item ${enabled ? "enabled" : "disabled"}${isExpanded ? " is-expanded" : ""}${dragOverIndex === index ? " is-drag-over" : ""}`}
                      onDragOver={reordering ? event => {
                        if (dragItem.current !== null) {
                          event.preventDefault();
                          if (dragOverIndex !== index) setDragOverIndex(index);
                        }
                      } : undefined}
                      onDragLeave={reordering ? () => {
                        if (dragOverIndex === index) setDragOverIndex(null);
                      } : undefined}
                      onDrop={reordering ? event => { event.preventDefault(); dropProcessor(index); } : undefined}
                    >
                      <div className="processor-item-main">
                        {reordering && <>
                          <span
                            className="processor-drag-handle" aria-hidden="true"
                            draggable
                            onDragStart={() => { dragItem.current = index; }}
                            onDragEnd={() => { dragItem.current = null; setDragOverIndex(null); }}
                          >⠿</span>
                          <span className="processor-position" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                        </>}
                        <label className="processor-toggle">
                          <input
                            type="checkbox"
                            aria-describedby={`processor-desc-${proc.id}`}
                            checked={enabled}
                            onChange={(e) => {
                              updateConfig((c) => setProcessorEnabled(c, proc.id, e.target.checked));
                              if (e.target.checked && (proc.id === "language_filter" || proc.id === "string_replacement")) {
                                setExpandedProcessor(proc.id);
                              }
                            }}
                          />
                          <span className="processor-name" id={`processor-name-${proc.id}`}>{t(proc.labelKey)}</span>
                        </label>
                        <span className="processor-desc" id={`processor-desc-${proc.id}`}>
                          {proc.id === "language_filter"
                            ? t(`textProcessing.languageFilter.${config.language_filter_config.mode}`)
                            : t(proc.descKey)}
                        </span>
                        <div className="processor-item-actions">
                          {!reordering && badge && <span className="processor-badge">{badge}</span>}
                          {reordering && <>
                            <button
                              type="button"
                              className="btn-icon"
                              onClick={() => moveProcessor(index, Math.max(0, index - 1))}
                              disabled={index === 0}
                              aria-describedby={`processor-name-${proc.id}`}
                              aria-label={t("textProcessing.moveUp")}
                            >▲</button>
                            <button
                              type="button"
                              className="btn-icon"
                              onClick={() => moveProcessor(index, Math.min(orderedProcessors.length - 1, index + 1))}
                              disabled={index === orderedProcessors.length - 1}
                              aria-describedby={`processor-name-${proc.id}`}
                              aria-label={t("textProcessing.moveDown")}
                            >▼</button>
                          </>}
                          {proc.hasConfig && !reordering && (
                            <button
                              type="button"
                              className="btn-icon btn-config"
                              onClick={() => setExpandedProcessor(expandedProcessor === proc.id ? null : proc.id)}
                              aria-describedby={`processor-name-${proc.id}`}
                              aria-label={t("textProcessing.configure")}
                              aria-expanded={isExpanded}
                              aria-controls={`processor-config-${proc.id}`}
                            ><WorkspaceIcon name="chevron" /></button>
                          )}
                        </div>
                      </div>

                      {/* Expanded config panels */}
                      {isExpanded && (
                        <div className="processor-config-panel" id={`processor-config-${proc.id}`}>
                          {!enabled && (
                            <div className="processor-off">
                              <span>{t("textProcessing.processorOff", { name: t(proc.labelKey) })}</span>
                              <button type="button" className="btn-secondary"
                                onClick={() => updateConfig(c => setProcessorEnabled(c, proc.id, true))}>
                                {t("textProcessing.enable")}
                              </button>
                            </div>
                          )}
                          {proc.id === "language_filter" && (
                            <div className="language-filter-config">
                              <label htmlFor="language-filter-mode">{t("textProcessing.languageFilter.mode")}</label>
                              <select
                                id="language-filter-mode"
                                aria-describedby="language-filter-description language-filter-target"
                                value={config.language_filter_config.mode}
                                onChange={(e) => updateConfig((c) => ({
                                  ...c, language_filter_config: { mode: e.target.value },
                                }))}
                              >
                                {LANGUAGE_FILTER_MODES.map((mode) => (
                                  <option key={mode} value={mode}>{t(`textProcessing.languageFilter.${mode}`)}</option>
                                ))}
                              </select>
                              <p id="language-filter-description" className="language-filter-desc">
                                {t(`textProcessing.languageFilter.${config.language_filter_config.mode}Description`)}
                              </p>
                              <p id="language-filter-target">{t("textProcessing.languageFilter.targetHint", {
                                mining: t("app.sidebar.mining"), basics: t("mining.sections.key_settings"),
                              })}</p>
                            </div>
                          )}
                          {proc.id === "string_replacement" && (
                            <StringReplacementConfig
                              key={ruleRevision}
                              rules={config.string_replacement.rules}
                              onChange={(rules) => updateConfig((c) => ({
                                ...c, string_replacement: { ...c.string_replacement, rules }
                              }))}
                            />
                          )}
                          {proc.id === "remove_repeated_chars" && (
                            <div className="config-row">
                              <label>
                                {t("textProcessing.config.repeatCount")}
                                <input
                                  type="number" min={1} max={100}
                                  value={config.remove_repeated_chars_config.repeat_count}
                                  onChange={(e) => updateConfig((c) => ({
                                    ...c, remove_repeated_chars_config: { ...c.remove_repeated_chars_config, repeat_count: Number.parseInt(e.target.value) || 1 }
                                  }))}
                                />
                                <span className="config-hint">{t("textProcessing.config.repeatCountHint")}</span>
                              </label>
                              <label className="config-checkbox">
                                <input
                                  type="checkbox"
                                  checked={config.remove_repeated_chars_config.keep_non_repeated}
                                  onChange={(e) => updateConfig((c) => ({
                                    ...c, remove_repeated_chars_config: { ...c.remove_repeated_chars_config, keep_non_repeated: e.target.checked }
                                  }))}
                                />
                                {t("textProcessing.config.keepNonRepeated")}
                              </label>
                            </div>
                          )}
                          {proc.id === "remove_repeated_lines" && (
                            <div className="config-row">
                              <label>
                                {t("textProcessing.config.repeatCount")}
                                <input
                                  type="number" min={1} max={100}
                                  value={config.remove_repeated_lines_config.repeat_count}
                                  onChange={(e) => updateConfig((c) => ({
                                    ...c, remove_repeated_lines_config: { ...c.remove_repeated_lines_config, repeat_count: Number.parseInt(e.target.value) || 1 }
                                  }))}
                                />
                                <span className="config-hint">{t("textProcessing.config.repeatCountHint")}</span>
                              </label>
                            </div>
                          )}
                          {proc.id === "extract_lines" && (
                            <div className="config-row">
                              <label>
                                {t("textProcessing.config.maxLines")}
                                <input
                                  type="number" min={1} max={1000}
                                  value={config.extract_lines_config.max_lines}
                                  onChange={(e) => updateConfig((c) => ({
                                    ...c, extract_lines_config: { ...c.extract_lines_config, max_lines: Number.parseInt(e.target.value) || 3 }
                                  }))}
                                />
                              </label>
                              <label className="config-checkbox">
                                <input
                                  type="checkbox"
                                  checked={config.extract_lines_config.from_end}
                                  onChange={(e) => updateConfig((c) => ({
                                    ...c, extract_lines_config: { ...c.extract_lines_config, from_end: e.target.checked }
                                  }))}
                                />
                                {t("textProcessing.config.fromEnd")}
                              </label>
                            </div>
                          )}
                          {proc.id === "unicode_normalize" && (
                            <div className="config-row">
                              <label>
                                {t("textProcessing.config.normalizeForm")}
                                <select
                                  value={config.unicode_normalize_config.form}
                                  onChange={(e) => updateConfig((c) => ({
                                    ...c, unicode_normalize_config: { ...c.unicode_normalize_config, form: e.target.value }
                                  }))}
                                >
                                  <option value="NFKC">NFKC</option>
                                  <option value="NFC">NFC</option>
                                  <option value="NFD">NFD</option>
                                  <option value="NFKD">NFKD</option>
                                </select>
                              </label>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );})}
                </div>
              </div>
            </div>

            {/* Live Preview Dock */}
            <section
              className={`text-processing-preview ${previewCollapsed ? "is-collapsed" : ""}`}
              aria-labelledby="text-preview-heading"
            >
              <div className="text-processing-preview-inner">
                <div className="text-processing-section-heading">
                  <div className="text-preview-title-group">
                    <h2 id="text-preview-heading">{t("textProcessing.preview")}</h2>
                    <span className={"ws-state text-preview-pill " + (followingLatestText ? "is-running" : "")}>
                      <i aria-hidden="true" />
                      {t(followingLatestText ? "textProcessing.workspace.live" : "textProcessing.workspace.sample")}
                    </span>
                    {previewCollapsed ? (
                      (previewOutput || previewState === "filtered" || previewState === "failed") && (
                        <span className={`text-preview-collapsed-snippet${previewState === "failed" ? " is-error" : ""}`}>
                          {previewState === "failed"
                            ? t("textProcessing.previewFailed")
                            : previewState === "filtered"
                              ? t("textProcessing.filtered")
                              : previewOutput}
                        </span>
                      )
                    ) : (
                      <p className="text-processing-hint">{t("textProcessing.workspace.previewHint")}</p>
                    )}
                  </div>
                  <div className="text-preview-controls">
                    {!previewInput && <button type="button" className="text-preview-example" onClick={() => {
                      setFollowingLatestText(false);
                      setPreviewCollapsed(false);
                      setPreviewInput(t("textProcessing.exampleLine").repeat(3));
                    }}>{t("textProcessing.tryExample")}</button>}
                    <button
                      type="button"
                      hidden={!previewInput && followingLatestText}
                      className="text-preview-follow"
                      aria-pressed={followingLatestText}
                      onClick={() => setFollowingLatestText((current) => !current)}
                    >
                      <WorkspaceIcon name="capture" />
                      {t(followingLatestText ? "textProcessing.pausePreview" : "textProcessing.workspace.followLatest")}
                    </button>
                    <button
                      type="button"
                      className="btn-icon text-preview-collapse"
                      aria-expanded={!previewCollapsed}
                      aria-controls="text-preview-content"
                      aria-label={t(previewCollapsed ? "textProcessing.showPreview" : "textProcessing.hidePreview")}
                      onClick={() => setPreviewCollapsed((current) => !current)}
                    >
                      <WorkspaceIcon name="chevron" />
                    </button>
                  </div>
                </div>
                <div id="text-preview-content" className="preview-grid" hidden={previewCollapsed}>
                  <div className="preview-col">
                    <label htmlFor="text-preview-input">{t("textProcessing.previewInput")}</label>
                    <textarea
                      id="text-preview-input"
                      value={previewInput}
                      onChange={(e) => {
                        setFollowingLatestText(false);
                        setPreviewInput(e.target.value);
                      }}
                      placeholder={t("textProcessing.previewPlaceholder")}
                      rows={2}
                    />
                  </div>
                  <div className="preview-col">
                    <label htmlFor="text-preview-output">{t("textProcessing.previewOutput")}</label>
                    <textarea id="text-preview-output" aria-busy={previewState === "busy"} value={previewOutput} readOnly rows={2} />
                    {previewState === "filtered" && (
                      <p className="text-processing-hint text-preview-status" role="status">{t("textProcessing.filtered")}</p>
                    )}
                    {previewState === "failed" && (
                      <div className="text-preview-error">
                        <span role="alert">{t("textProcessing.previewFailed")}</span>
                        <button type="button" className="btn-secondary" onClick={() => setPreviewAttempt(n => n + 1)}>
                          {t("textProcessing.retry")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </section>
          </>}
        </section>
      </div>
    </div>
  );
}

// --- String Replacement Sub-Component ---

function WholeWordIcon() {
  return (
    <svg className="rule-whole-word-icon" viewBox="0 0 18 18" aria-hidden="true">
      <text x="9" y="10.25" textAnchor="middle" fill="currentColor" stroke="none" fontSize="9.5" fontWeight="600">ab</text>
      <path d="M2.5 11.5v2.5h13v-2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

interface StringReplacementConfigProps {
  rules: TextReplacementRule[];
  onChange: (rules: TextReplacementRule[]) => void;
}

export function StringReplacementConfig({ rules, onChange }: StringReplacementConfigProps) {
  const t = useTranslation();

  const list = useRef<HTMLDivElement>(null);
  const focusRule = useRef<number | null>(null);
  const undoButton = useRef<HTMLButtonElement>(null);
  const [removed, setRemoved] = useState<{ rule: TextReplacementRule; index: number } | null>(null);

  useLayoutEffect(() => {
    if (focusRule.current === null) return;
    if (focusRule.current === -1) undoButton.current?.focus();
    else list.current?.querySelectorAll<HTMLInputElement>(".rule-find-input")[focusRule.current]?.focus();
    focusRule.current = null;
  }, [rules]);

  const addRule = () => {
    focusRule.current = rules.length;
    onChange([...rules, { enabled: true, mode: "plain", find: "", replace: "", case_sensitive: false, whole_word: false }]);
  };

  const removeRule = (index: number) => {
    setRemoved({ rule: rules[index], index });
    focusRule.current = -1;
    onChange(rules.filter((_, i) => i !== index));
  };

  const undoRemoval = () => {
    if (!removed) return;
    const next = [...rules];
    const index = Math.min(removed.index, next.length);
    next.splice(index, 0, removed.rule);
    focusRule.current = index;
    setRemoved(null);
    onChange(next);
  };

  const moveRule = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || toIndex < 0 || toIndex >= rules.length) return;
    const nextRules = [...rules];
    const [movedRule] = nextRules.splice(fromIndex, 1);
    nextRules.splice(toIndex, 0, movedRule);
    onChange(nextRules);
  };

  const updateRule = (index: number, updates: Partial<TextReplacementRule>) => {
    onChange(rules.map((r, i) => i === index ? { ...r, ...updates } : r));
  };

  return (
    <div className="string-replacement-config" data-has-reorder={rules.length > 1 ? "true" : "false"}>
      {rules.length === 0 ? (
        <p className="replacement-rules-empty">{t("textProcessing.rules.empty")}</p>
      ) : (
        <>
          <div className="replacement-rules-header" aria-hidden="true">
            <span />
            <span>{t("textProcessing.rules.mode")}</span>
            <span>{t("textProcessing.rules.findLabel")}</span>
            <span />
            <span>{t("textProcessing.rules.replaceLabel")}</span>
            <span>{t("textProcessing.rules.options")}</span>
          </div>
          <div className="replacement-rules-list" ref={list}>
            {rules.map((rule, index) => (
              <div
                key={index}
                role="group"
                aria-label={t("textProcessing.rules.number", { number: index + 1 })}
                data-mode={rule.mode === "regex" ? "regex" : "plain"}
                className={`replacement-rule ${rule.enabled ? "" : "disabled"}`}
              >
                <input
                  type="checkbox"
                  className="rule-enabled-checkbox"
                  checked={rule.enabled}
                  onChange={(e) => updateRule(index, { enabled: e.target.checked })}
                  aria-label={t("textProcessing.rules.toggleEnabled")}
                />
                <select
                  aria-label={t("textProcessing.rules.mode")}
                  value={rule.mode}
                  onChange={(e) => updateRule(index, { mode: e.target.value })}
                  className="rule-mode-select"
                >
                  <option value="plain">{t("textProcessing.rules.plain")}</option>
                  <option value="regex">{t("textProcessing.rules.regex")}</option>
                </select>
                <input
                  type="text"
                  value={rule.find}
                  onChange={(e) => updateRule(index, { find: e.target.value })}
                  placeholder={t("textProcessing.rules.findPlaceholder")}
                  aria-label={t("textProcessing.rules.findPlaceholder")}
                  className="rule-find-input"
                />
                <span className="rule-arrow" aria-hidden="true">→</span>
                <input
                  type="text"
                  value={rule.replace}
                  onChange={(e) => updateRule(index, { replace: e.target.value })}
                  placeholder={t("textProcessing.rules.replacePlaceholder")}
                  aria-label={t("textProcessing.rules.replacePlaceholder")}
                  className="rule-replace-input"
                />
                <div className="rule-options">
                  <div className="rule-flags">
                    <label
                      className={`rule-option rule-flag tooltip-trigger--center ${rule.case_sensitive ? "is-active" : ""}`}
                      data-tip={t("textProcessing.rules.caseSensitive")}
                    >
                      <input
                        type="checkbox"
                        checked={rule.case_sensitive}
                        aria-label={t("textProcessing.rules.caseSensitive")}
                        onChange={(e) => updateRule(index, { case_sensitive: e.target.checked })}
                      />
                      <span className="rule-flag-glyph" aria-hidden="true">Aa</span>
                    </label>
                    <label
                      className={`rule-option rule-flag tooltip-trigger--center ${rule.whole_word ? "is-active" : ""}`}
                      data-tip={t("textProcessing.rules.wholeWord")}
                    >
                      <input
                        type="checkbox"
                        checked={rule.whole_word}
                        aria-label={t("textProcessing.rules.wholeWord")}
                        onChange={(e) => updateRule(index, { whole_word: e.target.checked })}
                      />
                      <WholeWordIcon />
                    </label>
                  </div>
                  {rules.length > 1 && <div className="rule-actions">
                    <button
                      type="button"
                      className="btn-icon"
                      onClick={() => moveRule(index, index - 1)}
                      disabled={index === 0}
                      aria-label={t("textProcessing.moveUp")}
                    >▲</button>
                    <button
                      type="button"
                      className="btn-icon"
                      onClick={() => moveRule(index, index + 1)}
                      disabled={index === rules.length - 1}
                      aria-label={t("textProcessing.moveDown")}
                    >▼</button>
                  </div>}
                  <button
                    type="button"
                    className="btn-icon btn-danger"
                    onClick={() => removeRule(index)}
                    aria-label={t("textProcessing.rules.remove")}
                  >✕</button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      {removed && (
        <div className="rule-undo">
          <span role="status">{t("textProcessing.rules.removed", { number: removed.index + 1 })}</span>
          <button type="button" ref={undoButton} className="btn-secondary" onClick={undoRemoval}>
            {t("textProcessing.rules.undo")}
          </button>
        </div>
      )}
      <button type="button" className="btn-secondary rule-add-btn" onClick={addRule}>{t("textProcessing.rules.addRule")}</button>
    </div>
  );
}
