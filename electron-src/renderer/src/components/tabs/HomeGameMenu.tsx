import { useEffect, useState } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc } from "../../lib/ipc";
import type { ObsCaptureMode, ObsScene } from "../../types/models";
import { ContextMenu, type MenuTarget } from "../ContextMenu";

interface HomeGameMenuProps {
  scene: ObsScene;
  target: MenuTarget<HTMLButtonElement>;
  current: boolean;
  onClose: () => void;
  onOpen: (scene: ObsScene) => void;
  onRename: (scene: ObsScene) => void;
  onChangeWindow: (scene: ObsScene, anchor: HTMLButtonElement, kind: string) => void;
  onRemove: (scene: ObsScene) => Promise<void>;
  onSwitchCaptureMode?: (scene: ObsScene, mode: ObsCaptureMode) => Promise<void>;
  onCaptureWizard: () => void;
}

export function HomeGameMenu({
  scene, target, current, onClose, onOpen, onRename, onChangeWindow, onRemove, onSwitchCaptureMode, onCaptureWizard,
}: HomeGameMenuProps) {
  const t = useTranslation();
  const [windowKind, setWindowKind] = useState<string | null>(null);
  const mode = windowKind === "window_capture" || windowKind === "game_capture" ? windowKind : null;

  useEffect(() => {
    let cancelled = false;
    const channel = onSwitchCaptureMode && window.gsmEnv?.platform === "win32" ? "obs.getSceneCaptureMode" : "obs.getSceneWindowKind";
    void invokeIpc<string | null>(channel, scene.id)
      .then(value => { if (!cancelled) setWindowKind(value); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [scene.id, onSwitchCaptureMode]);

  return (
    <ContextMenu id="home-game-menu" target={target} placement="right" onClose={onClose}
      label={t("home.workspace.gameActions", { name: scene.name })} heading={scene.name}
      failureLabel={t("home.workspace.gameActionError")}
      groups={[
        [!current && { icon: "reader", label: t("launcher.hub.openInReader"), run: () => onOpen(scene) },
          { icon: "copy", label: t("app.context.copyGame"), run: () => window.clipboard.writeText(scene.name) },
          { icon: "edit", label: t("home.obs.rename"), opensDialog: true, run: () => onRename(scene) }],
        [!!windowKind && { icon: "general", label: t("home.workspace.changeWindow"), opensDialog: true,
          run: () => onChangeWindow(scene, target.anchor, windowKind) },
          current && { icon: "capture", label: t("home.obs.runCaptureWizard"), run: onCaptureWizard },
          onSwitchCaptureMode && mode && {
            icon: "updates", label: t(mode === "window_capture" ? "home.obs.switchToGameCapture" : "home.obs.switchToWindowCapture"),
            run: () => onSwitchCaptureMode(scene, mode),
          }],
        [{ icon: "remove", label: t("home.obs.remove"), danger: true, className: "home-game-menu__remove",
          run: () => onRemove(scene) }],
      ]} />
  );
}
