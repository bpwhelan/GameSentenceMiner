import type { ObsScene } from "../types/models";

export type ReaderRequest =
  | { kind: "choose" | "add" | "capture" }
  | { kind: "game"; scene: ObsScene };

const helperNames = new Set([
  "GSM HELPER",
  "GSM HELPER - DONT TOUCH",
  "GSM Helper",
  "GSM Helper - DONT TOUCH",
]);

export function isSavedGame(scene: ObsScene | null | undefined): scene is ObsScene {
  return !!scene?.id && !!scene.name && !helperNames.has(scene.name);
}
