import type { ObsScene } from "../types/models";

export type ReaderRequest =
  | { kind: "choose" | "add" | "capture" }
  | { kind: "game"; scene: ObsScene };

export function isHelperName(name: string): boolean {
  return /^gsm helper(?: - dont touch)?$/i.test(name.trim());
}

export function isSavedGame(scene: ObsScene | null | undefined): scene is ObsScene {
  return !!scene?.id && !!scene.name && !isHelperName(scene.name);
}
