/** HTTP access to the local GSM stats server used by the desktop Stats tab. */
import type { SessionSample } from "./statsData";

export const DEFAULT_STATS_PORT = 7275;

export function resolveStatsPort(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : DEFAULT_STATS_PORT;
}

export function statsBaseUrl(port: number): string {
  return `http://localhost:${port}`;
}

export function normalizeStatsEndpoint(value: unknown): string {
  const endpoint = typeof value === "string" ? value.trim().replace(/^\/+/, "") : "";
  return endpoint || "overview";
}

export function webStatsUrl(port: number, endpoint: unknown): string {
  return `${statsBaseUrl(port)}/${normalizeStatsEndpoint(endpoint)}`;
}

export class StatsRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export async function fetchStatsJson<T>(
  base: string,
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    signal,
    headers: { "X-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone },
  });
  if (!response.ok) {
    throw new StatsRequestError(`Stats request failed (${response.status})`, response.status);
  }
  return (await response.json()) as T;
}

export interface GameLink {
  url?: string;
  linkType?: number;
  deckId?: number;
}

export interface GameMetadata {
  id?: string;
  game_id?: string;
  title_original?: string;
  title_romaji?: string;
  title_english?: string;
  type?: string;
  description?: string;
  image?: string;
  genres?: string[];
  tags?: string[];
  links?: Array<GameLink | string>;
  completed?: boolean;
  status?: string;
  character_count?: number;
  obs_scene_name?: string;
}

export interface GameStatsResponse {
  game?: GameMetadata;
  stats?: {
    total_characters?: number;
    total_time_hours?: number;
    total_cards_mined?: number;
    total_sentences?: number;
    reading_speed?: number;
    first_date?: string;
    last_date?: string;
  };
  dailySpeed?: {
    labels?: string[];
    charsData?: number[];
    timeData?: number[];
  };
}

export interface TodaySession {
  startTime?: number;
  endTime?: number;
  gameName?: string;
  gameId?: string | null;
  gameMetadata?: GameMetadata | null;
  totalChars?: number;
  totalSeconds?: number;
  charsPerHour?: number;
}

export interface TodayStatsResponse {
  todayTotalChars?: number;
  todayCharsPerHour?: number;
  todayTotalHours?: number;
  todaySessions?: number;
  sessions?: TodaySession[];
}

export interface LibraryGame {
  id?: string;
  title_original?: string;
  title_romaji?: string;
  title_english?: string;
  obs_scene_name?: string;
  game_names?: string[];
  last_played?: number | null;
}

export interface LibraryResponse {
  games?: LibraryGame[];
}

export function sessionGameId(session: TodaySession | undefined): string | null {
  const id = session?.gameMetadata?.game_id ?? session?.gameMetadata?.id ?? session?.gameId;
  return typeof id === "string" && id.trim() ? id : null;
}

export function gameCoverSrc(image: string | null | undefined): string | null {
  if (typeof image !== "string") return null;
  const trimmed = image.trim();
  if (!trimmed) return null;
  if (/^data:image\//i.test(trimmed) || /^https:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  const mime = trimmed.startsWith("/9j/")
    ? "image/jpeg"
    : trimmed.startsWith("UklGR")
      ? "image/webp"
      : trimmed.startsWith("R0lGOD")
        ? "image/gif"
        : "image/png";
  return `data:${mime};base64,${trimmed}`;
}

export function linkUrl(link: GameLink | string): string | null {
  const raw = (typeof link === "string" ? link : link?.url ?? "").trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
}

export function linkLabel(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (host.includes("vndb")) return "VNDB";
    if (host.includes("anilist")) return "AniList";
    if (host.includes("jiten")) return "Jiten";
    if (host.includes("igdb")) return "IGDB";
    if (host.includes("steampowered") || host.includes("steamcommunity")) return "Steam";
    return host;
  } catch {
    return url;
  }
}

/** Every name a library entry may be shown under, for joining by title. */
export function libraryTitles(game: LibraryGame): string[] {
  return [game.title_original, game.title_english, game.title_romaji, game.obs_scene_name, ...(game.game_names ?? [])]
    .filter((name): name is string => typeof name === "string" && name.trim() !== "");
}

/** Same precedence as the report server's per-game chart labels. */
export function displayTitle(meta: GameMetadata | null | undefined, fallback = ""): string {
  return [meta?.title_original, meta?.title_romaji, meta?.title_english, meta?.obs_scene_name, fallback]
    .find((name): name is string => typeof name === "string" && name.trim() !== "") ?? "";
}

export function sessionSample(session: TodaySession): SessionSample {
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    title: displayTitle(session.gameMetadata, session.gameName ?? "") || "?",
    startTime: num(session.startTime),
    endTime: num(session.endTime),
    characters: num(session.totalChars),
    seconds: num(session.totalSeconds),
  };
}
