export const AGENT_SCRIPT_EXTENSIONS = [".js", ".mjs", ".cjs"] as const;

const AGENT_SCRIPT_EXTENSION_SET = new Set<string>(AGENT_SCRIPT_EXTENSIONS);
const TITLE_ID_PATTERN = /^[0-9a-f]{16}$/i;
const PRODUCT_CODE_PATTERN = /^(?:v\d+|[a-z]{3,4}-?\d{4,6})$/i;

const PLATFORM_LABELS = new Map<string, string>([
  ["ns", "Switch"],
  ["3ds", "3DS"],
  ["nds", "NDS"],
  ["pc98", "PC-98"],
  ["psp", "PSP"],
  ["ps2", "PS2"],
  ["ps3", "PS3"],
  ["ps4", "PS4"],
  ["psvita", "Vita"],
  ["vita", "Vita"],
  ["pc", "PC"],
  ["android", "Android"],
  ["hcode", "H-Code"],
  ["ios", "iOS"],
]);

const PREFIX_METADATA_LABELS = new Map<string, string>([
  ["japan", "Japan"],
  ["jp", "Japan"],
  ["usa", "USA"],
  ["us", "USA"],
  ["europe", "Europe"],
  ["eu", "Europe"],
  ["en", "English"],
  ["cn", "Chinese"],
  ["tw", "Taiwan"],
  ["kr", "Korea"],
  ["dmm", "DMM"],
  ["steam", "Steam"],
  ["gog", "GOG"],
  ["dlsite", "DLsite"],
  ["unity", "Unity"],
  ["unreal", "Unreal"],
  ["mages", "MAGES"],
  ["kirikiriz", "KiriKiriZ"],
  ["kirikiri", "KiriKiri"],
  ["innocentgrey", "InnocentGrey"],
  ["leaf", "Leaf"],
  ["malie", "Malie"],
  ["flash", "Flash"],
  ["javascript", "JavaScript"],
]);

const SUFFIX_METADATA_LABELS = new Map<string, string>([
  ["jp", "Japan"],
  ["japan", "Japan"],
  ["usa", "USA"],
  ["us", "USA"],
  ["en", "English"],
  ["cn", "Chinese"],
  ["tw", "Taiwan"],
  ["kr", "Korea"],
]);

export interface AgentScriptCandidate {
  path: string;
  reason?: string;
  score?: number;
}

export interface AgentScriptDisplayParts {
  title: string;
  metadata: string;
  platform: string;
  details: string[];
  fileName: string;
  stem: string;
}

export interface AgentScriptSearchContext {
  sceneName?: string | null;
  windowTitle?: string | null;
  processName?: string | null;
  isSwitchTarget?: boolean;
  titleId?: string | null;
}

export interface BuildAgentScriptCandidateListOptions {
  query?: string | null;
  searchContext?: AgentScriptSearchContext;
  scripts?: string[];
  names?: Record<string, string>;
  resolvedCandidates?: AgentScriptCandidate[];
  resolvedPath?: string | null;
  resolvedReason?: string;
  resolvedScore?: number;
  limit?: number;
}

function normalizeString(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function getAgentScriptFileName(filePath: string): string {
  const normalized = normalizeString(filePath).replace(/\\/g, "/");
  const segments = normalized.split("/");
  return segments[segments.length - 1] || normalized;
}

function getAgentScriptPathParts(filePath: string): string[] {
  return normalizeString(filePath)
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

export function getAgentScriptStem(filePath: string): string {
  const fileName = getAgentScriptFileName(filePath);
  const dotIndex = fileName.lastIndexOf(".");
  return dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
}

export function normalizeAgentScriptPathForCompare(filePath: string): string {
  return normalizeString(filePath).replace(/\\/g, "/").toLowerCase();
}

function getAgentScriptExtension(filePath: string): string {
  const fileName = getAgentScriptFileName(filePath);
  const dotIndex = fileName.lastIndexOf(".");
  return dotIndex >= 0 ? fileName.slice(dotIndex).toLowerCase() : "";
}

export function isListableAgentScriptPath(filePath: string): boolean {
  const fileName = getAgentScriptFileName(filePath);
  const lowerFileName = fileName.toLowerCase();
  return (
    AGENT_SCRIPT_EXTENSION_SET.has(getAgentScriptExtension(fileName)) &&
    !lowerFileName.startsWith("_") &&
    !lowerFileName.startsWith("lib")
  );
}

export function isNintendoSwitchAgentScriptPath(filePath: string): boolean {
  return /^NS_/i.test(getAgentScriptFileName(filePath));
}

function prettifyScriptText(value: string): string {
  return value
    .replace(/_|(?<!\d)\.|\.(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pushUniqueMetadata(metadata: string[], label: string) {
  if (!metadata.includes(label)) {
    metadata.push(label);
  }
}

function formatProductCodeMetadata(value: string): string {
  return /^v\d+$/i.test(value) ? value : value.toUpperCase();
}

export function formatAgentScriptDisplay(filePath: string): AgentScriptDisplayParts {
  const fileName = getAgentScriptFileName(filePath);
  const stem = getAgentScriptStem(filePath);
  const segments = stem.split("_").filter((segment) => segment.trim().length > 0);
  const metadata: string[] = [];
  let titleSegments = segments;

  const pathParts = getAgentScriptPathParts(filePath);
  const parentDirectory = pathParts.length >= 2 ? pathParts[pathParts.length - 2] : "";
  const parentPlatformLabel = PLATFORM_LABELS.get(parentDirectory.toLowerCase());
  if (parentPlatformLabel) {
    pushUniqueMetadata(metadata, parentPlatformLabel);
  }

  const platformLabel = PLATFORM_LABELS.get((titleSegments[0] ?? "").toLowerCase());
  if (platformLabel) {
    pushUniqueMetadata(metadata, platformLabel);
    titleSegments = titleSegments.slice(1);
  }

  if (titleSegments[0] && TITLE_ID_PATTERN.test(titleSegments[0])) {
    pushUniqueMetadata(metadata, titleSegments[0].toUpperCase());
    titleSegments = titleSegments.slice(1);
  } else if (titleSegments[0] && PRODUCT_CODE_PATTERN.test(titleSegments[0])) {
    pushUniqueMetadata(metadata, formatProductCodeMetadata(titleSegments[0]));
    titleSegments = titleSegments.slice(1);
  }

  while (titleSegments.length > 1) {
    const prefixLabel = PREFIX_METADATA_LABELS.get(titleSegments[0].toLowerCase());
    if (!prefixLabel) {
      break;
    }
    pushUniqueMetadata(metadata, prefixLabel);
    titleSegments = titleSegments.slice(1);
  }

  while (titleSegments.length > 1) {
    const suffixLabel = SUFFIX_METADATA_LABELS.get(
      titleSegments[titleSegments.length - 1].toLowerCase()
    );
    if (!suffixLabel) {
      break;
    }
    pushUniqueMetadata(metadata, suffixLabel);
    titleSegments = titleSegments.slice(0, -1);
  }

  const platform = platformLabel ?? parentPlatformLabel ?? "";
  const title = prettifyScriptText(
    titleSegments.length > 0 ? titleSegments.join("_") : stem
  );

  return {
    title: title || fileName || filePath,
    metadata: metadata.join(" | "),
    platform,
    details: metadata.filter((part) => part !== platform),
    fileName,
    stem,
  };
}

export function normalizeAgentScriptCandidateScore(score: unknown): number | null {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return null;
  }
  return Math.max(0, Math.min(1, score));
}

const CONTEXT_STOP_WORDS = new Set([
  "game", "title", "scene", "capture", "window", "main", "start", "launcher",
  "loading", "release", "debug", "build", "shipping", "client", "app", "bootstrap",
  "win32", "win64", "x32", "x64", "x86", "windows", "bit", "fps", "version",
  "vulkan", "opengl", "directx", "dx11", "dx12", "msvc", "nintendo", "switch",
  "retroarch", "unity", "unityplayer", "unreal", "ue4game", "ue5game", "nw",
  "node", "electron", "java", "python", "pythonw", "krkr", "krkrz", "kirikiri", "tvp",
]);

const EMULATORS = new Map<string, string>([
  ["yuzu", "Switch"], ["suyu", "Switch"], ["ryujinx", "Switch"], ["eden", "Switch"],
  ["lichii", "Switch"], ["citron", "Switch"], ["sudachi", "Switch"], ["torzu", "Switch"],
  ["citra", "3DS"], ["azahar", "3DS"], ["ppsspp", "PSP"], ["ppssppwindows64", "PSP"],
  ["rpcs3", "PS3"], ["pcsx2", "PS2"], ["desmume", "NDS"], ["melonds", "NDS"], ["vita3k", "Vita"],
]);
const ROMAN_NUMBERS = [
  "", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x",
  "xi", "xii", "xiii", "xiv", "xv", "xvi", "xvii", "xviii", "xix", "xx",
];
const TITLE_ID = /(?<![a-z0-9])([a-f0-9]{16})(?![a-z0-9])/i;
const RECOMMENDATION_THRESHOLD = 0.15;

function normalizeSearchText(value: string): string {
  // Fold accents in Latin titles without dropping Japanese voicing marks.
  return value.replace(/[™®©]/g, " ").normalize("NFKD").toLowerCase()
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function numberToken(token: string): string {
  const number = ROMAN_NUMBERS.indexOf(token);
  return number > 0 ? String(number) : token;
}

function contextText(value: string): string {
  const cleaned = value.replace(/(?<![a-z0-9])[0-9a-f]{16}(?![a-z0-9])/gi, " ")
    .replace(/\bdefinitive edition\b/gi, " ")
    .replace(/\b(?:v(?:er\.?)?\s*\d+(?:\.\d+)+|\d+\s*[- ]?(?:fps|bit)|directx\s*\d+)\b/gi, " ");
  return normalizeSearchText(cleaned).split(" ")
    .filter(token => token && !CONTEXT_STOP_WORDS.has(token) && !EMULATORS.has(token))
    .join(" ");
}

function executableName(value: string | null | undefined): string {
  return getAgentScriptFileName(normalizeString(value).replace(/^"|"$/g, ""))
    .replace(/\.(?:exe|bin|app|nsp|xci|3ds|cia|nds)$/i, "");
}

type MatchSource = "scene" | "window" | "process" | "id";
interface SearchName {
  text: string;
  compact: string;
  tokens: string[];
  numbers: string[];
  shortcuts: Set<string>;
}

function searchName(text: string): SearchName {
  const words = text.split(" ").filter(Boolean);
  const tokens = words.map(numberToken);
  // Only accept initials at word boundaries. DQ11 and DQXI can both mean
  // Dragon Quest XI, but DQ1 must not match the first digit of 11.
  const shortcuts = new Set<string>();
  let initials = "";
  let roman = "";
  tokens.forEach((token, i) => {
    const numeric = /^\d+$/.test(token);
    initials += numeric ? token : token[0];
    roman += numeric ? words[i] : token[0];
    if (i > 0) {
      shortcuts.add(initials);
      shortcuts.add(roman);
    }
  });
  const compact = tokens.join("");
  return {
    text, tokens, compact,
    numbers: compact.match(/\d+/g) ?? [], shortcuts,
  };
}

function contextHints(context: AgentScriptSearchContext) {
  const windowTitle = normalizeString(context.windowTitle);
  const sources: [MatchSource, string[]][] = [
    ["scene", [normalizeString(context.sceneName)]],
    ["window", [windowTitle, ...windowTitle.split("|")]],
    ["process", [executableName(context.processName)]],
  ];
  const seen = new Set<string>();
  return sources.flatMap(([source, values]) => values.flatMap(value => {
    const hint = searchName(contextText(value));
    if (seen.has(hint.compact) || !/\p{L}/u.test(hint.text) ||
        (hint.compact.length < 3 && !/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]{2}/u.test(hint.compact))) {
      return [];
    }
    seen.add(hint.compact);
    return [{ source, hint }];
  }));
}

export function getAgentScriptSearchQueries(context: AgentScriptSearchContext): string[] {
  return contextHints(context).map(({ hint }) => hint.text);
}

function captureTarget(context: AgentScriptSearchContext) {
  const id = [context.titleId, context.windowTitle, context.processName, context.sceneName]
    .map(value => value?.match(TITLE_ID)?.[1]?.toUpperCase()).find(Boolean);
  const exe = executableName(context.processName);
  const emulator = [exe, normalizeString(context.windowTitle)]
    .map(value => EMULATORS.get(normalizeSearchText(value).split(" ")[0])).find(Boolean);
  const rom = normalizeString(context.processName).replace(/"$/, "");
  const platform = context.isSwitchTarget || id?.startsWith("01") || /\.(nsp|xci)$/i.test(rom) ? "Switch"
    : id?.startsWith("0004") || /\.(3ds|cia)$/i.test(rom) ? "3DS"
    : /\.nds$/i.test(rom) ? "NDS" : emulator ?? (exe || context.isSwitchTarget === false ? "PC" : "");
  return { id, platform };
}

export interface AgentScriptEntry extends AgentScriptCandidate, ReturnType<typeof indexScript> {
  matchedBy?: MatchSource;
  compatible: boolean;
  score: number;
}

function indexScript(path: string, header = "") {
  const display = formatAgentScriptDisplay(path);
  // A copied header can contain another game's ID. Use the same authoritative
  // ID for recommendation, display and search, including partial ID queries.
  const titleId = (display.stem.match(TITLE_ID) ?? header.match(TITLE_ID))?.[1]?.toUpperCase();
  if (titleId && !display.details.includes(titleId)) {
    display.details.push(titleId);
    display.metadata = [display.platform, ...display.details].filter(Boolean).join(" | ");
  }
  const headerTitle = header.replace(/^\s*\[[^\]]+\]\s*/, "").replace(TITLE_ID, "").trim();
  const primary = searchName(normalizeSearchText(display.title));
  const headerName = searchName(normalizeSearchText(headerTitle));
  const names = [primary];
  const aliases: string[] = [];
  // Preserve an official title's spelling. Many headers repeat the filename
  // followed by a localized title in parentheses or after a slash.
  const parts = headerName.compact === primary.compact
    ? [headerTitle] : headerTitle.split(/\s+\/\s+|[()（）|]/);
  for (const part of parts.map(s => s.trim()).filter(Boolean)) {
    const alias = searchName(normalizeSearchText(part));
    if (alias.compact === primary.compact && names[0] === primary) {
      display.title = part;
      names[0] = alias;
    } else if (alias.compact && !names.some(name => name.compact === alias.compact) &&
        !display.details.includes(part) && !primary.text.startsWith(alias.text + " ") &&
        !SUFFIX_METADATA_LABELS.has(alias.text) && !/^v\d+(?:\.\d+)*$/i.test(part)) {
      aliases.push(part);
      names.push(alias);
    }
  }
  const alternateTitle = aliases.join(" / ");
  const terms = normalizeSearchText([display.stem, display.metadata, headerTitle].join(" ")).split(" ");
  // Unrelated English-only headers can still be searched, but need confirmation.
  const relatedHeader = headerName.compact.includes(primary.compact) ||
    /[^\p{Script=Latin}\p{N} ]/u.test(headerName.text + primary.text);
  return { path, key: normalizeAgentScriptPathForCompare(path), display, titleId, alternateTitle, names, terms, relatedHeader };
}

function titlePrefix(shorter: SearchName, longer: SearchName): boolean {
  return shorter.compact.length >= 4 && longer.compact.startsWith(shorter.compact) &&
    longer.tokens.some((_, i) => longer.tokens.slice(0, i + 1).join("") === shorter.compact);
}

function scoreContextHint(query: SearchName, title: SearchName): number {
  if (!title.compact) return 1;
  if (query.compact === title.compact) return 0.04;
  if (query.numbers.some((number, i) => number !== title.numbers[i])) return 1;
  const numeral = title.tokens.findIndex(token => /^\d+$/.test(token));
  if (numeral >= 0 && query.compact.length >= 3 && query.compact.length > numeral &&
      title.shortcuts.has(query.compact)) return 0.1;

  // A complete numbered title may omit the subtitle. A series name alone
  // (or a script missing the requested edition) is only a browsing hint.
  if (titlePrefix(query, title)) return query.numbers.length && query.tokens.length >= 3 ? 0.09 : 0.30;
  if (titlePrefix(title, query)) return 0.26;
  const matched = title.tokens.filter(word =>
    word.length > 1 && !["the", "of", "and", "to"].includes(word) && query.tokens.includes(word)
  ).length;
  if (matched < 2) return 1;
  return Math.max(0.22, 1 - 0.8 * matched / Math.max(title.tokens.length, query.tokens.length));
}

function matchContext(hints: ReturnType<typeof contextHints>, entry: ReturnType<typeof indexScript>) {
  let score = 1;
  let matchedBy: MatchSource | undefined;
  const sources = new Set<MatchSource>();
  const titles = entry.names.map(name => searchName(contextText(name.text)));
  const aliasPenalty = entry.relatedHeader ? 0.07 : 0.2;
  for (const { hint, source } of hints) {
    // Headers may be shared by a base game and a patch or copied between
    // scripts. Prefer a direct filename match when multiple titles agree.
    const distance = Math.min(1, ...titles.map((title, index) =>
      scoreContextHint(hint, title) + (index ? aliasPenalty : 0)
    ));
    if (distance < 0.5) sources.add(source);
    if (distance < score) {
      score = distance;
      matchedBy = source;
    }
  }
  // Corroboration breaks ties without promoting a collection of partial matches.
  if (sources.size > 1) {
    score = Math.max(score <= RECOMMENDATION_THRESHOLD ? 0.01 : 0.2, score - (sources.size - 1) * 0.015);
  }
  return { score, matchedBy };
}

export function scoreAgentScriptForContext(context: AgentScriptSearchContext, scriptPath: string): number {
  return matchContext(contextHints(context), indexScript(scriptPath)).score;
}

// A single missing, swapped or mistyped letter is useful for manual search.
// Never use spelling guesses or directory names as recommendation evidence.
function nearWord(query: string, word: string): boolean {
  if (query.length < 5 || Math.abs(query.length - word.length) > 1 || /\d/.test(query + word)) return false;
  let i = 0;
  while (i < query.length && query[i] === word[i]) ++i;
  if (query.length !== word.length) {
    return query.slice(i + Number(query.length > word.length)) === word.slice(i + Number(word.length > query.length));
  }
  return query.slice(i + 1) === word.slice(i + 1) ||
    (query[i] === word[i + 1] && query[i + 1] === word[i] && query.slice(i + 2) === word.slice(i + 2));
}

function prepareQuery(query: string) {
  const raw = normalizeAgentScriptPathForCompare(query);
  const normalized = normalizeSearchText(query);
  const name = searchName(normalized);
  const segments = query.includes("|") ? query.split("|").map(normalizeSearchText) : [];
  return { raw, name, segments };
}

function queryDistance(
  { raw, name, segments }: ReturnType<typeof prepareQuery>,
  entry: ReturnType<typeof indexScript>,
): number {
  if (!raw) return 0;
  if (entry.key === raw || entry.display.fileName.toLowerCase() === raw) return 0;
  if (TITLE_ID_PATTERN.test(raw)) return entry.titleId === raw.toUpperCase() ? 0 : 1;
  if (raw.includes("/") && entry.key.includes(raw)) return 0.1;
  if (!name.text || /\.(?:js|mjs|cjs)$/.test(raw)) {
    return entry.display.fileName.toLowerCase().includes(raw) ? 0.2 : 1;
  }

  let score = 1;
  for (const [index, title] of entry.names.entries()) {
    if (title.text === name.text || title.compact === name.compact) return index ? 0.02 : 0;
    if (segments.includes(title.text)) return 0.04;
    if (name.numbers.some(number => !title.numbers.includes(number))) continue;
    if (title.text.startsWith(name.text)) score = Math.min(score, 0.03);
    else if (title.shortcuts.has(name.compact)) score = Math.min(score, 0.045);
    else if (name.text.length > 1 && title.text.includes(name.text)) score = Math.min(score, 0.05);
    else if (name.compact.length >= 3 && title.compact.includes(name.compact)) score = Math.min(score, 0.06);
  }
  if (score < 1) return score;

  const { terms } = entry;
  if (terms.includes(name.text)) return 0.15;
  // Require every word, including single-character sequel and edition tokens.
  // Searching "quest xi" must not return every other game with "quest" in it.
  let penalty = 0.2;
  for (const word of name.tokens) {
    if (terms.includes(word) || entry.names.some(title => title.tokens.includes(word) || title.shortcuts.has(word))) continue;
    if (word.length >= 2 && (!/^\d+$/.test(word) || word.length >= 4) && terms.some(term => term.includes(word))) {
      penalty = Math.max(penalty, 0.28);
    } else if (entry.names.some(title => title.tokens.some(token => nearWord(word, token)))) {
      penalty = 0.45;
    } else return 1;
  }
  return penalty;
}

export function scoreAgentScriptForQuery(query: string, scriptPath: string): number {
  return queryDistance(prepareQuery(query), indexScript(scriptPath));
}

function priority({ reason }: AgentScriptCandidate) {
  if (reason === "matched_explicit_path") return 0;
  if (reason === "matched_explicit_id") return 1;
  if (reason === "matched_title_id") return 2;
  return 3;
}

function compareCandidates(left: AgentScriptCandidate, right: AgentScriptCandidate): number {
  return priority(left) - priority(right) ||
    (normalizeAgentScriptCandidateScore(left.score) ?? 1) - (normalizeAgentScriptCandidateScore(right.score) ?? 1);
}

export function getHighConfidenceAgentScriptCandidate<T extends AgentScriptCandidate>(
  candidates: T[],
  { isSwitchTarget }: { isSwitchTarget?: boolean } = {}
): T | null {
  const sorted = candidates.filter(candidate =>
    isListableAgentScriptPath(candidate.path) &&
    (!("compatible" in candidate) || candidate.compatible) &&
    (isSwitchTarget === undefined || isNintendoSwitchAgentScriptPath(candidate.path) === isSwitchTarget)
  ).sort(compareCandidates);
  const top = sorted[0];
  if (!top || typeof top.score !== "number" || !Number.isFinite(top.score) ||
      top.score < 0 || top.score > RECOMMENDATION_THRESHOLD) {
    return null;
  }
  const runnerUp = sorted.find(candidate =>
    normalizeAgentScriptPathForCompare(candidate.path) !== normalizeAgentScriptPathForCompare(top.path)
  );
  // Two region or language variants can have exactly the same title ID.
  if (runnerUp && priority(top) === priority(runnerUp) &&
      (normalizeAgentScriptCandidateScore(runnerUp.score) ?? 1) - top.score < 0.05) return null;
  return top;
}

export function buildAgentScriptCandidateList({
  query = "",
  searchContext,
  scripts = [],
  names = {},
  resolvedCandidates = [],
  resolvedPath = null,
  resolvedReason,
  resolvedScore,
  limit,
}: BuildAgentScriptCandidateListOptions): AgentScriptEntry[] {
  const listed = new Map<string, AgentScriptCandidate>();
  function add(candidate: AgentScriptCandidate) {
    const path = normalizeString(candidate?.path);
    if (!path || !isListableAgentScriptPath(path)) return;
    const key = normalizeAgentScriptPathForCompare(path);
    const existing = listed.get(key);
    if (!existing || compareCandidates(candidate, existing) < 0) listed.set(key, { ...candidate, path });
  }
  resolvedCandidates.forEach(add);
  if (resolvedPath) add({ path: resolvedPath, reason: resolvedReason, score: resolvedScore });
  scripts.forEach(path => add({ path }));

  const target = captureTarget(searchContext ?? {});
  const hints = contextHints(searchContext ?? {});
  const prepared = query?.trim() ? prepareQuery(query) : null;
  const entries: AgentScriptEntry[] = [];
  for (const candidate of listed.values()) {
    const header = normalizeString(names[candidate.path]);
    const entry = indexScript(candidate.path, header);
    const platform = entry.display.platform;
    const idMatch = target.id && target.id === entry.titleId;
    const compatible = (!target.platform || !platform || platform === target.platform ||
      (target.platform === "PC" && platform === "H-Code")) && (!target.id || !!idMatch);
    const match = matchContext(hints, entry);
    const score = normalizeAgentScriptCandidateScore(candidate.score) ??
      (prepared ? queryDistance(prepared, entry) : match.score);
    const matchedBy = idMatch || priority(candidate) === 1 || priority(candidate) === 2 ? "id" : match.matchedBy;
    entries.push({
      ...entry, compatible, matchedBy,
      reason: idMatch && priority(candidate) > 2 ? "matched_title_id" : candidate.reason,
      score: idMatch && priority(candidate) > 2 ? 0.01 : score,
    });
  }
  entries.sort((a, b) => priority(a) - priority(b) || Number(b.compatible) - Number(a.compatible) ||
    a.score - b.score || a.display.title.localeCompare(b.display.title) || a.path.localeCompare(b.path));
  return typeof limit === "number" && limit >= 0 ? entries.slice(0, limit) : entries;
}

export function filterAgentScriptCandidatesForQuery<T extends AgentScriptCandidate>(
  candidates: T[],
  query: string,
  limit = -1
): T[] {
  const prepared = prepareQuery(query);
  const ranked = candidates
    .filter(candidate => "display" in candidate || isListableAgentScriptPath(candidate.path))
    .map(candidate => ({
      candidate,
      score: queryDistance(prepared, "display" in candidate ? candidate as T & AgentScriptEntry : indexScript(candidate.path)),
    }))
    .filter(({ score }) => score < 1)
    .sort((a, b) => a.score - b.score)
    .map(({ candidate }) => candidate);
  return limit >= 0 ? ranked.slice(0, limit) : ranked;
}
