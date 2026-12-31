import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { GameLaunchOptions } from "../../../../shared/game_launcher";
import type { WindowSceneSwitcherRule } from "../../../../shared/window_scene_switcher";
import { useTranslation } from "../../i18n";
import type { ObsScene, SceneLaunchProfile } from "../../types/models";
import { WorkspaceIcon } from "../Workspace";
import { menuTarget, useContextMenu } from "../ContextMenu";
import {
  findSceneLaunchProfile,
  hasConfiguredLaunch,
  hookEngineLabelKey,
  hookProfileHasTarget,
  resolveHookProfileForScene,
  type SavedHookProfileSummary,
} from "./automationHelpers";

export interface AutomationGameListProps {
  games: ObsScene[];
  activeSceneId: string | null;
  selectedSceneId: string | null;
  sceneProfiles: readonly SceneLaunchProfile[];
  hookProfiles: Record<string, SavedHookProfileSummary>;
  switcherRules: Record<string, WindowSceneSwitcherRule>;
  launchOptions: Record<string, GameLaunchOptions>;
  overlayManaged: boolean;
  isWindows: boolean;
  canTextHook: boolean;
  followingActive: boolean;
  onSelect: (scene: ObsScene) => void;
  onOpenGameInReader?: (scene: ObsScene) => void;
  onFollowActive?: () => void;
  onRefresh: () => void;
}

export function AutomationGameList({
  games,
  activeSceneId,
  selectedSceneId,
  sceneProfiles,
  hookProfiles,
  switcherRules,
  launchOptions,
  overlayManaged,
  isWindows,
  canTextHook,
  followingActive,
  onSelect,
  onOpenGameInReader,
  onFollowActive,
  onRefresh,
}: AutomationGameListProps) {
  const t = useTranslation();
  const { menu, showMenu } = useContextMenu();
  const [search, setSearch] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const showSearch = games.length > 3;
  const query = showSearch ? search.trim().toLocaleLowerCase() : "";
  const filtered = query
    ? games.filter((scene) => scene.name.toLocaleLowerCase().includes(query))
    : games;

  const activeGame = activeSceneId ? games.find((g) => g.id === activeSceneId) ?? null : null;

  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedSceneId]);

  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
    ) {
      return;
    }
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-automation-scene-id]"),
    );
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index === -1 || buttons.length === 0) return;
    event.preventDefault();
    let next = index;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else if (event.key === "ArrowUp") next = (index - 1 + buttons.length) % buttons.length;
    else if (event.key === "ArrowDown") next = (index + 1) % buttons.length;
    buttons[next].focus();
  };

  return (
    <aside className="automation-list-pane" aria-label={t("launcher.hub.gamesList")}>
      {menu}
      <div className="automation-list-header">
        <div className="automation-list-heading">
          <h2>{t("launcher.hub.gamesHeading")}</h2>
          <span className="automation-list-count">{games.length}</span>
        </div>
        <button
          type="button"
          className="automation-icon-btn"
          aria-label={t("launcher.scene.refresh")}
          onClick={onRefresh}
        >
          <WorkspaceIcon name="updates" />
        </button>
      </div>

      {showSearch && (
        <div className="automation-list-search">
          <WorkspaceIcon name="search" />
          <input
            type="search"
            value={search}
            placeholder={t("launcher.hub.searchGames")}
            aria-label={t("launcher.hub.searchGames")}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && filtered.length === 1) {
                event.preventDefault();
                onSelect(filtered[0]);
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                listRef.current?.querySelector<HTMLButtonElement>("[data-automation-scene-id]")?.focus();
              }
            }}
          />
        </div>
      )}

      {activeGame && !followingActive && selectedSceneId !== activeGame.id && onFollowActive && (
        <button
          type="button"
          className="automation-follow-active"
          onClick={onFollowActive}
        >
          <span className="automation-active-dot" aria-hidden="true" />
          <span>{t("launcher.hub.jumpToActive", { game: activeGame.name })}</span>
        </button>
      )}

      {filtered.length === 0 ? (
        <div className="automation-list-empty" role="status">
          <p>{t("launcher.hub.noMatchingGames")}</p>
          {query && (
            <button type="button" className="secondary" onClick={() => setSearch("")}>
              {t("reader.clearSearch")}
            </button>
          )}
        </div>
      ) : (
        <ul
          ref={listRef}
          className="automation-game-list"
          aria-label={t("launcher.hub.gamesList")}
          onKeyDown={handleKeyDown}
        >
          {filtered.map((scene) => {
            const profile = findSceneLaunchProfile(sceneProfiles, scene);
            const switcherRule = switcherRules[scene.id];
            const launch = launchOptions[scene.id];
            const hookMatch = canTextHook
              ? resolveHookProfileForScene(hookProfiles, scene, {
                  sceneProfile: profile,
                  launchOptions: launch,
                  switcherRule,
                })
              : null;

            const isActive = scene.id === activeSceneId;
            const isSelected = scene.id === selectedSceneId;
            const autoHookEnabled =
              Boolean(hookMatch?.profile.autoHook && hookProfileHasTarget(hookMatch.profile));
            const legacyHookFallback =
              canTextHook &&
              !autoHookEnabled &&
              Boolean(profile && profile.textHookMode !== "none");
            const ocrMode = profile?.ocrMode ?? "none";
            const hasDualCapture = (autoHookEnabled || legacyHookFallback) && ocrMode === "auto";
            const perGameOverlay = !overlayManaged && Boolean(profile?.launchOverlay);
            const autoSwitchEnabled = isWindows && Boolean(switcherRule?.enabled);
            const launchConfigured = isWindows && hasConfiguredLaunch(launch);

            const badges: Array<{ key: string; label: string; tone: "accent" | "success" | "warning" | "neutral" }> = [];
            if (autoHookEnabled && hookMatch) {
              badges.push({
                key: "hook",
                label: t(hookEngineLabelKey(hookMatch.profile.engine)),
                tone: "accent",
              });
            } else if (legacyHookFallback && profile) {
              badges.push({
                key: "legacy-hook",
                label: t("launcher.hub.badgeLegacyHook", {
                  engine: t(hookEngineLabelKey(profile.textHookMode)),
                }),
                tone: "neutral",
              });
            }
            if (ocrMode === "auto") {
              badges.push({
                key: "ocr",
                label: t("launcher.scene.ocrAuto"),
                tone: hasDualCapture ? "warning" : "accent",
              });
            } else if (ocrMode === "manual") {
              badges.push({
                key: "ocr",
                label: t("launcher.scene.ocrManual"),
                tone: "neutral",
              });
            }
            if (perGameOverlay) {
              badges.push({
                key: "overlay",
                label: t("launcher.hub.badgeOverlay"),
                tone: "neutral",
              });
            }
            if (autoSwitchEnabled) {
              badges.push({
                key: "switch",
                label: t("launcher.hub.badgeAutoSwitch"),
                tone: "success",
              });
            }
            if (launchConfigured) {
              badges.push({
                key: "launch",
                label: t("launcher.hub.badgeLaunch"),
                tone: "neutral",
              });
            }

            return (
              <li key={scene.id}>
                <button
                  ref={isSelected ? selectedRef : null}
                  type="button"
                  className={`automation-game-row${isSelected ? " is-selected" : ""}`}
                  data-automation-scene-id={scene.id}
                  data-tip={scene.name}
                  data-tip-if-truncated=".automation-game-row__name"
                  aria-current={isSelected ? "true" : undefined}
                  onContextMenu={event => showMenu({
                    target: menuTarget(event, event.currentTarget), heading: scene.name,
                    label: t("home.workspace.gameActions", { name: scene.name }),
                    groups: [[
                      !isSelected && { icon: "settings", label: t("launcher.hub.configureHook"), run: () => onSelect(scene) },
                      onOpenGameInReader && { icon: "reader", label: t("launcher.hub.openInReader"), run: () => onOpenGameInReader(scene) },
                      { icon: "copy", label: t("app.context.copyGame"), run: () => window.clipboard.writeText(scene.name) },
                    ]],
                  })}
                  onClick={() => onSelect(scene)}
                >
                  <div className="automation-game-row__top">
                    <span className="automation-game-row__name">{scene.name}</span>
                    {isActive && (
                      <span className="automation-live-pill">
                        <span className="automation-active-dot" aria-hidden="true" />
                        {t("launcher.hub.activeBadge")}
                      </span>
                    )}
                  </div>
                  <div className="automation-game-badges">
                    {badges.length > 0 ? (
                      badges.map((badge) => (
                        <span
                          key={badge.key}
                          className={`automation-badge automation-badge--${badge.tone}`}
                        >
                          {badge.label}
                        </span>
                      ))
                    ) : (
                      <span className="automation-badge automation-badge--muted">
                        {t("launcher.hub.badgeManualOnly")}
                      </span>
                    )}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
