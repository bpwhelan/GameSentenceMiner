export enum Theme {
	LIGHT = 'light',
	DARK = 'dark',
	CUPCAKE = 'cupcake',
	BUMBLEBEE = 'bumblebee',
	EMERALD = 'emerald',
	CORPORATE = 'corporate',
	SYNTHWAVE = 'synthwave',
	RETRO = 'retro',
	CYBERPUNK = 'cyberpunk',
	VALENTINE = 'valentine',
	HALLOWEEN = 'halloween',
	GARDEN = 'garden',
	FOREST = 'forest',
	AQUA = 'aqua',
	LOFI = 'lofi',
	PASTEL = 'pastel',
	FANTASY = 'fantasy',
	WIREFRAME = 'wireframe',
	BLACK = 'black',
	LUXURY = 'luxury',
	DRACULA = 'dracula',
	CMYK = 'cmyk',
	AUTUMN = 'autumn',
	BUSINESS = 'business',
	ACID = 'acid',
	LEMONADE = 'lemonade',
	NIGHT = 'night',
	COFFEE = 'coffee',
	WINTER = 'winter',
}

export enum OnlineFont {
	OFF = 'Off',
	NOTO = 'Noto Serif JP',
	KLEE = 'Klee One',
	SHIPPORI = 'Shippori Mincho',
	ACKAISYO = 'Ackaisyo',
	CINECAPTION226 = 'CineCaption226',
}

export interface Settings {
	theme$: string;
	replacements$: ReplacementItem[];
	windowTitle$: string;
	websocketUrl$: string;
	secondaryWebsocketUrl$: string;
	fontSize$: number;
	characterMilestone$: number;
	onlineFont$: string;
	preventLastDuplicate$: number;
	maxLines$: number;
	maxPipLines$: number;
	afkTimer$: number;
	adjustTimerOnAfk$: boolean;
	enableExternalClipboardMonitor$: boolean;
	showPresetQuickSwitch$: boolean;
	skipResetConfirmations$: boolean;
	persistStats$: boolean;
	persistNotes$: boolean;
	persistLines$: boolean;
	persistActionHistory$: boolean;
	enablePaste$: boolean;
	blockCopyOnPage$: boolean;
	allowPasteDuringPause$: boolean;
	allowNewLineDuringPause$: boolean;
	autoStartTimerDuringPausePaste$: boolean;
	autoStartTimerDuringPause$: boolean;
	preventGlobalDuplicate$: boolean;
	mergeEqualLineStarts$: boolean;
	filterNonCJKLines: boolean;
	flashOnMissedLine$: boolean;
	displayVertical$: boolean;
	reverseLineOrder$: boolean;
	alwaysScrollToNewest$: boolean;
	preserveWhitespace$: boolean;
	removeAllWhitespace$: boolean;
	showTimer$: boolean;
	showSpeed$: boolean;
	showCharacterCount$: boolean;
	showLineCount$: boolean;
	blurStats$: boolean;
	enableLineAnimation$: boolean;
	enableAfkBlur$: boolean;
	enableAfkBlurRestart$: boolean;
	continuousReconnect$: boolean;
	showConnectionErrors$: boolean;
	customCSS$: string;
	customCSSUrl$: string;
	autoTranslateLines$: boolean;
	blurAutoTranslatedLines$: boolean;
	unblurTLTimer$: number;
	showScreenshotButton$: boolean;
	showTranslateButton$: boolean;
	showAudioButton$: boolean;
	trimAudioWithVAD$: boolean;
	showTrimVideoButton$: boolean;
	showSaveClipButton$: boolean;
	trimVideoWithVAD$: boolean;
	showTrimmedVideoInExplorer$: boolean;
	showMenuButton$: boolean;
	showExpiredIcon$: boolean;
	migakuIntegration$: boolean;
}

export interface ExportedData {
	'bannou-texthooker-timeValue': number;
	'bannou-texthooker-userNotes': string;
	'bannou-texthooker-lineData': LineItem[];
	'bannou-texthooker-actionHistory': LineItem[][];
}

export interface ExportedSettings {
	currentSettings: Settings;
	settingPresets: SettingPreset[];
	lastSettingsPreset: string;
}

export interface ReplacementItem {
	pattern: string;
	replaces: string;
	flags: string[];
	enabled: boolean;
}

export interface SettingPreset {
	name: string;
	settings: Settings;
}

export interface DialogResult<T = undefined> {
	canceled: boolean;
	data: T;
}

export enum LineType {
	SOCKET = 'socket',
	PASTE = 'paste',
	EXTERNAL = 'external',
	EDIT = 'edit',
	UNDO = 'undo',
	RESETCHECKBOXES = 'reset_checkboxes',
	TL = 'tl',
}

export type GSMLineStatus = 'active' | 'timed_out' | 'previous_session' | 'external';

export interface LineItem {
	id: string;
	text: string;
	index?: number;
	translation?: string;
	blurTranslation?: boolean;
	excludedFromStats?: boolean;
	gsmSessionId?: string;
	gsmStatus?: GSMLineStatus;
	sessionBackfill?: boolean;
	streamSequence?: number;
	revision?: number;
	recordState?: 'provisional' | 'frozen' | 'expired';
	scene?: string;
	capturedAt?: string;
	reading?: string;
}

export interface TextFeedSessionLine {
	id: string;
	text: string;
	excludedFromStats: boolean;
	streamSequence?: number;
	revision?: number;
	recordState?: 'provisional' | 'frozen' | 'expired';
	scene?: string;
	capturedAt?: string;
	reading?: string;
}

export interface TextFeedSessionSync {
	sessionId: string;
	scene?: string;
	orderedIds: string[];
	activeIds: string[];
	timedOutIds: string[];
	missingLines: TextFeedSessionLine[];
	requestedIds: string[];
}

export interface TextFeedHistoryCursor {
	beforeTimestamp: number;
	beforeRowid: number;
}

export interface TextFeedHistoryPage {
	scene: string;
	lines: { id: string; text: string; translation?: string; reading?: string }[];
	hasMore: boolean;
	nextCursor: TextFeedHistoryCursor | null;
}

/** A clip saved for later, as listed by GSM's /api/clips. */
export interface SavedClip {
	id: string;
	size_bytes: number;
	lines: { id: string; text: string }[];
}

export interface LineItemEditEvent {
	inEdit: boolean;
	data?: LineItemEditData;
}

export interface LineItemEditData {
	originalText: string;
	newText: string;
	lineIndex: number;
	line: LineItem;
}
