import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import type { ObsScene } from "../../types/models";
import { WorkspaceIcon } from "../Workspace";
import { menuTarget, type MenuTarget } from "../ContextMenu";

interface SavedGameListProps {
  active: boolean;
  games: ObsScene[];
  selectedSceneId: string;
  menuGameId?: string;
  libraryError: boolean;
  switchError: string | null;
  captureSettingsLink: ReactNode;
  onRefresh: () => void;
  onSelect: (game: ObsScene) => void;
  onMenu: (game: ObsScene, target: MenuTarget<HTMLButtonElement>) => void;
}

// Follow the actual grid after a resize. The switcher's single column uses the same keys.
function navigateGames(event: KeyboardEvent<HTMLUListElement>) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
      !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-scene-id]"));
  const index = items.indexOf(event.target as HTMLButtonElement);
  if (index === -1) return;
  const secondRow = items.findIndex(item => item.offsetTop !== items[0].offsetTop);
  const columns = secondRow > 0 ? secondRow : 1;
  let next: number;
  switch (event.key) {
    case "Home": next = 0; break;
    case "End": next = items.length - 1; break;
    case "ArrowLeft": next = index - 1; break;
    case "ArrowRight": next = index + 1; break;
    case "ArrowUp": next = index - columns; break;
    default: next = index + columns;
  }
  event.preventDefault();
  items[(next + items.length) % items.length].focus();
}

export function SavedGameList({
  active, games, selectedSceneId, menuGameId, libraryError, switchError,
  captureSettingsLink, onRefresh, onSelect, onMenu,
}: SavedGameListProps) {
  const t = useTranslation();
  const [gameSearch, setGameSearch] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const selectedGameRef = useRef<HTMLButtonElement>(null);
  const showGameSearch = games.length > 5;
  const query = showGameSearch ? gameSearch.trim().toLocaleLowerCase() : "";
  const filteredScenes = query ? games.filter(scene => scene.name.toLocaleLowerCase().includes(query)) : games;

  useEffect(() => {
    if (active) selectedGameRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, selectedSceneId, query]);
  useEffect(() => {
    if (!active || !showGameSearch) return;
    const findGame = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" ||
          document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return;
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    document.addEventListener("keydown", findGame);
    return () => document.removeEventListener("keydown", findGame);
  }, [active, showGameSearch]);

  return (
    <div className="saved-game-list" ref={list}>
      <div className="home-library-heading">
        <strong>{t("home.workspace.library")}</strong>
        <span className="home-library-count">{games.length}</span>
        <button type="button" className="home-icon-btn" onClick={onRefresh}
          aria-label={t("home.obs.refreshScenes")}><WorkspaceIcon name="updates" /></button>
      </div>
      {showGameSearch && (
        <div className="home-library-search">
          <WorkspaceIcon name="search" />
          <input
            ref={search} type="search"
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && filteredScenes.length === 1) {
                event.preventDefault();
                onSelect(filteredScenes[0]);
              } else if (event.key === "ArrowDown" || event.key === "Enter") {
                event.preventDefault();
                list.current?.querySelector<HTMLButtonElement>("[data-scene-id]")?.focus();
              }
            }}
            value={gameSearch}
            placeholder={t("home.workspace.searchGames")}
            aria-label={t("home.workspace.searchGames")}
            onChange={(event) => setGameSearch(event.target.value)}
          />
        </div>
      )}
      {switchError && <p role="alert">{t("home.workspace.switchError", { name: switchError })}</p>}
      {libraryError && !switchError && <p role="alert">{t("home.workspace.libraryError")}</p>}
      {(libraryError || switchError) && captureSettingsLink}
      <ul className="home-game-list" aria-label={t("home.workspace.library")} onKeyDown={navigateGames}>
        {filteredScenes.map((scene) => (
          <li key={scene.id} className="home-game-entry" onContextMenu={event => {
            const anchor = (event.target as Element).closest("button") ?? event.currentTarget.querySelector("button")!;
            onMenu(scene, menuTarget(event, anchor));
          }}>
            <button
              type="button"
              className="home-game-button"
              data-tip={scene.name}
              data-tip-if-truncated="span"
              ref={selectedSceneId === scene.id ? selectedGameRef : null}
              data-scene-id={scene.id}
              aria-current={selectedSceneId === scene.id ? "true" : undefined}
              onClick={() => onSelect(scene)}
            >
              <WorkspaceIcon name="general" />
              <span>{scene.name}</span>
            </button>
            <button type="button" className="home-game-menu-trigger" data-game-menu-id={scene.id}
              aria-label={t("home.workspace.gameActions", { name: scene.name })}
              aria-haspopup="menu" aria-expanded={menuGameId === scene.id}
              aria-controls={menuGameId === scene.id ? "home-game-menu" : undefined}
              onClick={(event) => onMenu(scene, { anchor: event.currentTarget })}>
              <span aria-hidden="true">⋯</span>
            </button>
          </li>
        ))}
      </ul>
      {filteredScenes.length === 0 && (
        <div className="home-library-no-results">
          <p className="home-library-empty" role="status">{t("home.workspace.noMatchingGames")}</p>
          <button type="button" onClick={() => { setGameSearch(""); search.current?.focus(); }}>
            {t("reader.clearSearch")}
          </button>
        </div>
      )}
    </div>
  );
}
