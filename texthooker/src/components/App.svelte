<script lang="ts">
	import {
		mdiArrowULeftTop,
		mdiCancel,
		mdiChartBar,
		mdiChevronDown,
		mdiChevronLeft,
		mdiChevronRight,
		mdiChevronUp,
		mdiCog,
		mdiContentSaveAll,
		mdiDelete,
		mdiDeleteForever,
		mdiDatabase,
		mdiDatabaseOff,
		mdiFolderMultipleImage,
		mdiInformationOutline,
		mdiMagnify,
		mdiNoteEdit,
		mdiPause,
		mdiPlay,
		mdiVolumeHigh,
		mdiWindowMaximize,
		mdiWindowRestore,
	} from '@mdi/js';
	import {
		concatMap, debounceTime, filter, from, fromEvent, ignoreElements, map, merge, NEVER, of,
		switchMap, tap, type Subscription,
	} from 'rxjs';
	import { onMount, tick } from 'svelte';
	import { quintInOut } from 'svelte/easing';
	import { fade, fly } from 'svelte/transition';
	import { matchesJapaneseSearch, parseJapaneseQuery } from '../japanese-search';
	import {
		autoTranslateLines$,
		actionHistory$,
		alwaysScrollToNewest$,
		allowNewLineDuringPause$,
		allowPasteDuringPause$,
		autoStartTimerDuringPause$,
		autoStartTimerDuringPausePaste$,
		blockCopyOnPage$,
		customCSS$,
		remoteCSS$,
		dialogOpen$,
		displayVertical$,
		enabledReplacements$,
		enablePaste$,
		filterNonCJKLines$,
		flashOnMissedLine$,
		flashOnPauseTimeout$,
		fontSize$,
		isPaused$,
		lastPipHeight$,
		lastPipWidth$,
		lineData$,
		lineIDs$,
		timedOutIDs$,
		maxLines$,
		maxPipLines$,
		mergeEqualLineStarts$,
		newLine$,
		notesOpen$,
		onlineFont$,
		openDialog$,
		preventGlobalDuplicate$,
		preventLastDuplicate$,
		removeAllWhitespace$,
		replacements$,
		reverseLineOrder$,
		secondaryWebsocketUrl$,
		settingsOpen$,
		showSpinner$,
		syncTextFeedPauseWithGSMStats$,
		textfeedSessionSync$,
		theme$,
		websocketUrl$,
		trimAudioWithVAD$,
		trimVideoWithVAD$,
		texthookerAudioEvents$,
		migakuIntegration$,
		migakuPromptDismissed$,
	} from '../stores/stores';
	import {
		type LineItem,
		type LineItemEditEvent,
		LineType,
		OnlineFont,
		type SavedClip,
		type TextFeedHistoryCursor,
		type TextFeedHistoryPage,
		type TextFeedSessionSync,
		Theme,
	} from '../types';
	import {
		buildTextFeedSessionSyncPlan,
		deduplicateLineData,
		DEFAULT_TEXTFEED_SESSION_SYNC_LINE_LIMIT,
		reconcileTextFeedSessionSyncBatch,
		TEXTFEED_SESSION_SYNC_BATCH_SIZE,
	} from '../session-sync';
	import {
		applyAfkBlur,
		applyCustomCSS,
		applyReplacements,
		cancelFeedScroll,
		feedScrollDistances,
		FOLLOW_NEWEST_THRESHOLD,
		generateRandomUUID,
		getErrorMessage,
		handleFeedResize,
		isScrolledToEnd,
		newLineCharacter,
		nextFollowDeadline,
		reduceToEmptyString,
		shouldAutoScroll,
		updateScroll,
		userScrollDistances,
	} from '../util';
	import DialogManager from './DialogManager.svelte';
	import Icon from './Icon.svelte';
	import Line from './Line.svelte';
	import Notes from './Notes.svelte';
	import Presets from './Presets.svelte';
	import Settings from './Settings.svelte';
	import SocketConnector from './SocketConnector.svelte';
	import Spinner from './Spinner.svelte';
	import Stats from './Stats.svelte';
	import {
		cancelMigakuMediaJob,
		describeSavedClips,
		fetchMigakuMediaJob,
		fetchSavedClips,
		fetchTextFeedHistory,
		getGSMEndpoint,
		openMigakuMediaFolder,
		startMigakuMediaJob,
		trashSavedClips,
	} from '../gsm';
	import {
		selectMiningRange, miningSelectionChanges, type MiningUpdate, type MiningStartDetail, type MiningClickDetail,
	} from '../mining-selection';
	import {
		findMigakuTargetLineIds,
		isMigakuJobActive,
		isMigakuSendClick,
		observeMigakuExtension,
		type MigakuJobStatus,
	} from '../migaku';

	let miningSelectedIds = new Set<string>();
	let miningAnchor = '';
	let miningSaving = false;
	let miningError = '';
	let miningVersion = 0;
	let miningResetVersion = 0;
	let inFlightMiningUpdates: MiningUpdate[] = [];
	let miningClickSuppression: { view: Window; until: number } | undefined;
	const pendingMiningUpdates = new Map<string, boolean>();
	let miningDrag: {
		anchor: string; previousAnchor: string; end: string; initial: Set<string>; checked: boolean;
		view: Window; document: Document; pointerId: number; x: number; y: number; frame: number;
	} | undefined;

	function miningOrder() {
		const lines: LineItem[] = clipsViewOpen ? clipLines : feedLines;
		return lines
			.filter((line) => line.gsmStatus === 'active' || (!line.gsmStatus && $lineIDs$.includes(line.id)))
			.map((line) => line.id);
	}

	function receiveMiningSelection(ids: string[]) {
		if (!miningDrag && !miningSaving && !pendingMiningUpdates.size) miningSelectedIds = new Set(ids);
	}

	function beginMiningSelection({ detail }: CustomEvent<MiningStartDetail>) {
		const { id, checked, event } = detail;
		const order = miningOrder();
		if (!order.includes(id)) return;
		if (miningDrag) finishMiningSelection(false);
		const view = (event.currentTarget as HTMLElement)?.ownerDocument.defaultView || window;
		const anchor = event.shiftKey && order.includes(miningAnchor) ? miningAnchor : id;
		miningDrag = {
			anchor,
			previousAnchor: miningAnchor,
			end: id,
			initial: new Set(miningSelectedIds),
			checked,
			view,
			document: view.document,
			pointerId: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			frame: 0,
		};
		view.getSelection()?.removeAllRanges();
		if (!event.shiftKey) miningAnchor = id;
		miningVersion += 1;
		miningSelectedIds = selectMiningRange(miningDrag.initial, order, anchor, id, checked);
		view.addEventListener('pointermove', moveMiningSelection);
		view.addEventListener('pointerup', endMiningSelection);
		view.addEventListener('pointercancel', cancelMiningSelection);
		view.addEventListener('blur', cancelMiningSelection);
	}

	function miningTargetId() {
		if (!miningDrag) return undefined;
		const hit = miningDrag.document.elementFromPoint?.(miningDrag.x, miningDrag.y)?.closest<HTMLElement>('[data-mining-id]');
		return hit?.dataset.miningId;
	}

	function updateMiningTarget() {
		if (!miningDrag) return;
		const id = miningTargetId();
		if (id && id !== miningDrag.end && miningOrder().includes(id)) {
			miningDrag.end = id;
			miningSelectedIds = selectMiningRange(miningDrag.initial, miningOrder(), miningDrag.anchor, id, miningDrag.checked);
		}
	}

	function scrollMiningSelection() {
		const drag = miningDrag;
		if (!drag) return;
		drag.frame = 0;
		const vertical = $displayVertical$ && drag.view === window;
		const position = vertical ? drag.x : drag.y;
		const extent = vertical ? drag.view.innerWidth : drag.view.innerHeight;
		const start = vertical ? 48 : 90;
		const speed = position < start ? -Math.min(18, (start - position) / 3)
			: position > extent - 48 ? Math.min(18, (position - extent + 48) / 3) : 0;
		if (speed) {
			const x = vertical ? speed : 0;
			const y = vertical ? 0 : speed;
			const scrollsInContainer = vertical
				? lineContainer.scrollWidth > lineContainer.clientWidth
				: lineContainer.clientHeight > 0 && lineContainer.scrollHeight > lineContainer.clientHeight;
			if (drag.view === window && scrollsInContainer) lineContainer.scrollBy(x, y);
			else drag.view.scrollBy(x, y);
			updateMiningTarget();
			drag.frame = drag.view.requestAnimationFrame(scrollMiningSelection);
		}
	}

	function moveMiningSelection(event: PointerEvent) {
		const drag = miningDrag;
		if (!drag || event.pointerId !== drag.pointerId) return;
		drag.x = event.clientX;
		drag.y = event.clientY;
		event.preventDefault();
		drag.view.getSelection()?.removeAllRanges();
		updateMiningTarget();
		if (!drag.frame) drag.frame = drag.view.requestAnimationFrame(scrollMiningSelection);
	}

	function finishMiningSelection(commit = true) {
		const drag = miningDrag;
		if (!drag) return;
		drag.view.removeEventListener('pointermove', moveMiningSelection);
		drag.view.removeEventListener('pointerup', endMiningSelection);
		drag.view.removeEventListener('pointercancel', cancelMiningSelection);
		drag.view.removeEventListener('blur', cancelMiningSelection);
		drag.view.cancelAnimationFrame(drag.frame);
		miningDrag = undefined;
		if (commit) {
			queueMiningSelection(miningSelectionChanges(drag.initial, miningSelectedIds));
		} else {
			miningSelectedIds = drag.initial;
			miningAnchor = drag.previousAnchor;
		}
	}
	function endMiningSelection(event: PointerEvent) {
		if (event.pointerId !== miningDrag?.pointerId) return;
		miningClickSuppression = { view: miningDrag.view, until: event.timeStamp + 100 };
		finishMiningSelection();
	}
	function cancelMiningSelection() { finishMiningSelection(false); }

	function clickMiningRow({ detail }: CustomEvent<MiningClickDetail>) {
		const { id, event } = detail;
		const view = (event.currentTarget as HTMLElement)?.ownerDocument.defaultView || window;
		if (miningClickSuppression?.view === view && event.timeStamp <= miningClickSuppression.until) {
			miningClickSuppression = undefined;
			return;
		}
		miningClickSuppression = undefined;
		toggleMiningSelection(new CustomEvent('miningToggle', {
			detail: { id, checked: !miningSelectedIds.has(id), shiftKey: event.shiftKey },
		}));
	}

	function toggleMiningSelection({ detail }: CustomEvent<{ id: string; checked: boolean; shiftKey: boolean }>) {
		const before = miningSelectedIds;
		const anchor = detail.shiftKey && miningOrder().includes(miningAnchor) ? miningAnchor : detail.id;
		if (!detail.shiftKey) miningAnchor = detail.id;
		miningSelectedIds = selectMiningRange(before, miningOrder(), anchor, detail.id, detail.checked);
		miningVersion += 1;
		queueMiningSelection(miningSelectionChanges(before, miningSelectedIds));
	}

	function queueMiningSelection(updates: MiningUpdate[]) {
		for (const update of updates) pendingMiningUpdates.set(update.id, update.checked);
		if (updates.length) void saveMiningSelection();
	}

	async function saveMiningSelection() {
		if (miningSaving || !pendingMiningUpdates.size) return;
		// A failed request can outlive a cancelled drag. Retry the current committed
		// state, never the temporary range that was visible when the failure arrived.
		const committed = miningDrag?.initial ?? miningSelectedIds;
		const updates = [...pendingMiningUpdates.keys()].map((id) => ({ id, checked: committed.has(id) }));
		inFlightMiningUpdates = updates;
		pendingMiningUpdates.clear();
		const version = miningVersion;
		const resetVersion = miningResetVersion;
		miningSaving = true;
		miningError = '';
		try {
			const response = await fetch(getGSMEndpoint('/update_checkboxes'), {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ updates }),
			});
			if (!response.ok) throw new Error('Selection request failed');
			const data = await response.json();
			if (version === miningVersion && !miningDrag && !pendingMiningUpdates.size && Array.isArray(data.selected_ids)) miningSelectedIds = new Set(data.selected_ids);
		} catch (error) {
			const fallback = miningDrag?.initial ?? miningSelectedIds;
			for (const update of updates) {
				if (!pendingMiningUpdates.has(update.id)) pendingMiningUpdates.set(update.id, fallback.has(update.id));
			}
			if (resetVersion === miningResetVersion) miningError = 'Could not save mining selection.';
		} finally {
			inFlightMiningUpdates = [];
			miningSaving = false;
			if (!miningError && pendingMiningUpdates.size) void saveMiningSelection();
		}
	}

	function clearMiningSelection() {
		if (miningDrag) finishMiningSelection(false);
		const before = miningSelectedIds;
		miningSelectedIds = new Set();
		miningAnchor = '';
		miningVersion += 1;
		queueMiningSelection(miningSelectionChanges(before, miningSelectedIds));
	}

	let isSmFactor = false;
	let settingsComponent: Settings;
	let selectedLineIds: string[] = [];
	let settingsContainer: HTMLElement;
	let settingsElement: HTMLElement | SVGElement;
	let lineContainer: HTMLElement;
	let lineElements: Line[] = [];
	const feedPageSize = 40;
	const loadOlderThreshold = 120;
	let resumeAt: number | undefined;
	let pipResumeAt: number | undefined;
	let historyAnchor = '';
	let loadingHistory = false;
	let historyScene = '';
	let historyCursor: TextFeedHistoryCursor | null | undefined;
	let savedHistory: LineItem[] = [];
	let expandedSavedCount = 0;
	let savedHistoryRequest: AbortController | undefined;
	let searchOpen = false;
	let searchInput: HTMLInputElement;
	let searchText = '';
	let searchHistory: LineItem[] = [];
	let searchPending = false;
	let searchFailed = false;
	let searchRequest: AbortController | undefined;
	let searchTimer: number | undefined;
	let nativeFeedVisible = true;
	let feedScroll = { x: 0, y: 0, newest: true };
	let lineInEdit = false;
	let blockNextExternalLine = false;
	let pipContainer: HTMLElement;
	let pipWindow: Window | undefined;
	let pipObserver: ResizeObserver | undefined;
	let pipResizeTimeout: number;
	let hasPipFocus = false;
	let audioEventsSub: Subscription | undefined;
	let savingClipIds: string[] = [];
	let savedClips: SavedClip[] = [];
	let clipsViewOpen = false;
	let audioElement: HTMLAudioElement | undefined;
	let audioWidgetVisible = false;
	let audioWidgetText = '';
	let activeAudioLineId = '';
	let textFeedSessionSyncVersion = 0;
	let pendingAudioLineId = '';
	let browserAudioPlaying = false;
	let currentGSMSessionId = '';
	let gsmTextIntakePaused: boolean | undefined;
	let gsmTextIntakeStateRequestPending = false;
	let timerPauseClarificationShown = false;
	const REMOVED_GSM_LINES_STORAGE_KEY = 'bannou-texthooker-removedGSMLineIds';
	const storedRemovedGSMLines = loadRemovedGSMLines();
	let removedGSMSessionId = storedRemovedGSMLines.sessionId;
	let removedGSMLineIds = new Set(storedRemovedGSMLines.ids);
	let audioCurrentTime = 0;
	let audioDuration = 0;
	let lastBrowserAudioStartAt = 0;
	const AUDIO_PLAY_START_GUARD_MS = 350;
	const TIMER_PAUSE_CLARIFICATION_KEY = 'gsm-texthooker-timer-pause-clarification-shown';

	let migakuStatus:
		| {
				message: string;
				tone: 'info' | 'success' | 'error';
				jobId?: string;
				active: boolean;
				folderReady: boolean;
		  }
		| undefined;
	let migakuRunToken = 0;
	let migakuDismissTimer: number | undefined;
	let migakuListenerAttachedWindow = false;
	let migakuListenerPipWindow: Window | undefined;
	let migakuExtensionDetected = false;
	let migakuPromptDeferred = false;
	let stopMigakuObserver: (() => void) | undefined;

	function syncMigakuDetectionObserver(enabled: boolean, dismissed: boolean, deferred: boolean, detected: boolean) {
		if (enabled || dismissed || deferred || detected) {
			stopMigakuObserver?.();
			stopMigakuObserver = undefined;
			return;
		}
		if (!stopMigakuObserver && typeof document !== 'undefined') {
			stopMigakuObserver = observeMigakuExtension(document, () => {
				migakuExtensionDetected = true;
				stopMigakuObserver = undefined;
			});
		}
	}

	function enableMigakuFromPrompt() {
		$migakuIntegration$ = true;
		setMigakuNotice(
			'Migaku Card Creator integration enabled. Click Migaku’s Send button to attach game media.',
			'success',
			{ dismissMs: 5000 },
		);
	}

	function deferMigakuPrompt() {
		migakuPromptDeferred = true;
	}

	function neverAskMigakuPrompt() {
		$migakuPromptDismissed$ = true;
	}

	function clearMigakuDismissTimer() {
		if (migakuDismissTimer !== undefined) {
			window.clearTimeout(migakuDismissTimer);
			migakuDismissTimer = undefined;
		}
	}

	function dismissMigakuStatus() {
		clearMigakuDismissTimer();
		migakuStatus = undefined;
	}

	function setMigakuNotice(
		message: string,
		tone: 'info' | 'success' | 'error',
		options?: { jobId?: string; active?: boolean; folderReady?: boolean; dismissMs?: number },
	) {
		clearMigakuDismissTimer();
		migakuStatus = {
			message,
			tone,
			jobId: options?.jobId,
			active: options?.active ?? false,
			folderReady: options?.folderReady ?? false,
		};
		if (options?.dismissMs && options.dismissMs > 0) {
			migakuDismissTimer = window.setTimeout(() => {
				migakuStatus = undefined;
				migakuDismissTimer = undefined;
			}, options.dismissMs);
		}
	}

	function isMigakuCapturable(id: string) {
		if (clipByLine.has(id)) return true;
		const line = $lineData$.find((entry) => entry.id === id);
		if (!line) return false;
		return line.gsmStatus === 'active' || (!line.gsmStatus && $lineIDs$.includes(id));
	}

	function syncMigakuListeners(enabled: boolean, activePip: Window | undefined) {
		if (enabled && !migakuListenerAttachedWindow) {
			window.addEventListener('click', handleMigakuWindowClick, true);
			migakuListenerAttachedWindow = true;
		} else if (!enabled && migakuListenerAttachedWindow) {
			window.removeEventListener('click', handleMigakuWindowClick, true);
			migakuListenerAttachedWindow = false;
		}

		if (migakuListenerPipWindow && (!enabled || migakuListenerPipWindow !== activePip)) {
			migakuListenerPipWindow.removeEventListener('click', handleMigakuWindowClick, true);
			migakuListenerPipWindow = undefined;
		}
		if (enabled && activePip && migakuListenerPipWindow !== activePip) {
			activePip.addEventListener('click', handleMigakuWindowClick, true);
			migakuListenerPipWindow = activePip;
		}

		if (!enabled && migakuStatus) {
			if (migakuStatus.active && migakuStatus.jobId) {
				void cancelMigakuMediaJob(migakuStatus.jobId).catch(() => {});
			}
			migakuRunToken += 1;
			dismissMigakuStatus();
		}
	}

	function handleMigakuWindowClick(event: MouseEvent) {
		if (!$migakuIntegration$ || !isMigakuSendClick(event)) return;
		const view = event.currentTarget === pipWindow && pipWindow ? pipWindow : window;
		const root = view === pipWindow ? pipContainer : lineContainer;
		const { ids, ambiguous } = findMigakuTargetLineIds(
			root,
			miningSelectedIds,
			miningOrder(),
			view.getSelection?.(),
		);
		if (ambiguous) {
			setMigakuNotice(
				'Multiple highlighted lines matched. Use a line’s menu to send media to Migaku.',
				'error',
				{ dismissMs: 8000 },
			);
			return;
		}
		if (!ids.length) {
			setMigakuNotice(
				'Could not identify the looked-up line. Use a line’s menu to send media to Migaku.',
				'error',
				{ dismissMs: 8000 },
			);
			return;
		}
		const capturable = ids.filter(isMigakuCapturable);
		if (!capturable.length) {
			setMigakuNotice('This line is outside the replay buffer and has no saved clip.', 'error', {
				dismissMs: 8000,
			});
			return;
		}
		void runMigakuMedia(capturable);
	}

	async function runMigakuMedia(ids: string[]) {
		const capturable = ids.filter(isMigakuCapturable);
		if (!capturable.length) {
			setMigakuNotice('Selected line is outside the replay buffer and has no saved clip.', 'error', {
				dismissMs: 8000,
			});
			return;
		}
		const token = ++migakuRunToken;
		setMigakuNotice('Requesting media for Migaku Card Creator…', 'info', { active: true });
		try {
			let job: MigakuJobStatus = await startMigakuMediaJob(capturable, true);
			if (token !== migakuRunToken) return;
			applyMigakuJobStatus(job);
			const deadline = Date.now() + 100_000;
			while (isMigakuJobActive(job.state) && Date.now() < deadline) {
				await new Promise((resolve) => window.setTimeout(resolve, 500));
				if (token !== migakuRunToken) return;
				job = await fetchMigakuMediaJob(job.job_id);
				if (token !== migakuRunToken) return;
				applyMigakuJobStatus(job);
			}
			if (isMigakuJobActive(job.state) && token === migakuRunToken) {
				setMigakuNotice('Migaku media request timed out.', 'error', {
					jobId: job.job_id,
					folderReady: Boolean(job.folder_ready),
					dismissMs: 10_000,
				});
			}
		} catch (error) {
			if (token !== migakuRunToken) return;
			setMigakuNotice(getErrorMessage(error), 'error', { dismissMs: 8000 });
		}
	}

	function applyMigakuJobStatus(job: MigakuJobStatus) {
		const active = isMigakuJobActive(job.state);
		const folderReady = Boolean(job.folder_ready);
		if (active) {
			setMigakuNotice(job.message, 'info', { jobId: job.job_id, active: true, folderReady });
		} else if (job.state === 'delivered') {
			setMigakuNotice(job.message, 'success', {
				jobId: job.job_id,
				folderReady,
				dismissMs: 6000,
			});
		} else if (job.state === 'manual_ready') {
			setMigakuNotice(job.message, 'info', {
				jobId: job.job_id,
				folderReady,
				dismissMs: 15_000,
			});
		} else if (job.state === 'cancelled') {
			setMigakuNotice(job.message, 'info', { jobId: job.job_id, dismissMs: 3000 });
		} else {
			setMigakuNotice(job.message, 'error', {
				jobId: job.job_id,
				folderReady,
				dismissMs: 10_000,
			});
		}
	}

	async function handleCancelMigakuJob() {
		const jobId = migakuStatus?.jobId;
		migakuRunToken += 1;
		if (!jobId) {
			dismissMigakuStatus();
			return;
		}
		try {
			await cancelMigakuMediaJob(jobId);
			setMigakuNotice('Migaku media request cancelled.', 'info', { dismissMs: 3000 });
		} catch (error) {
			setMigakuNotice(getErrorMessage(error), 'error', { dismissMs: 6000 });
		}
	}

	async function handleOpenMigakuFolder() {
		const jobId = migakuStatus?.jobId;
		if (!jobId) return;
		try {
			await openMigakuMediaFolder(jobId);
		} catch (error) {
			setMigakuNotice(getErrorMessage(error), 'error', { dismissMs: 6000 });
		}
	}

	function handleMigakuSelected() {
		const ordered = miningOrder().filter((id) => miningSelectedIds.has(id));
		if (ordered.length) {
			void runMigakuMedia(ordered);
		}
	}

	const cjkCharacters = /[\p{scx=Hira}\p{scx=Kana}\p{scx=Han}]/imu;
	const initialLineData = lineData$.getValue();
	const deduplicatedInitialLineData = deduplicateLineData(initialLineData);
	if (deduplicatedInitialLineData !== initialLineData) {
		lineData$.next(deduplicatedInitialLineData);
	}

	const uniqueLines$ = preventGlobalDuplicate$.pipe(
		map((preventGlobalDuplicate) =>
			preventGlobalDuplicate ? new Set<string>($lineData$.map((line) => line.text)) : new Set<string>(),
		),
	);

	const handleLine$ = merge(newLine$, textfeedSessionSync$).pipe(
		// Apply live messages in order after the reconnect snapshot has finished rendering.
		concatMap((message) => Array.isArray(message)
			? of(message)
			: from(applyTextFeedSessionSync(message)).pipe(ignoreElements()),
		),
		filter(([value, lineType, id, lineMeta]) => {
			const isResetCheckboxes = lineType === LineType.RESETCHECKBOXES;
			const isAuthoritativeV2 = Number.isFinite(Number(lineMeta?.streamSequence));
			const isReplayBufferExpiry = lineMeta?.gsmStatus === 'timed_out' || lineMeta?.recordState === 'expired';
			const isPaste = lineType === LineType.PASTE;
			const shouldAutoStartTimer = isPaste ? $autoStartTimerDuringPausePaste$ : $autoStartTimerDuringPause$;
			const hasNoUserInteraction = !isPaste || (!$notesOpen$ && !$dialogOpen$ && !$settingsOpen$ && !lineInEdit);
			const skipExternalLine = blockNextExternalLine && lineType === LineType.EXTERNAL;

			if (skipExternalLine) {
				blockNextExternalLine = false;
			}

			if (isResetCheckboxes) {
				resetCheckBoxes()
				return false;
			}
			if (isReplayBufferExpiry) {
				if ($lineIDs$.includes(id)) $lineIDs$ = $lineIDs$.filter((lineId) => lineId !== id);
				rememberTimedOutId(id);
				return $lineData$.some((line) => line.id === id);
			}
			// Keep corrections for displayed stream records flowing
			// while paused. New records must still respect the pause settings below.
			if (isAuthoritativeV2 && $lineData$.some((line) => line.id === id)) {
				if ($isPaused$ && shouldAutoStartTimer && hasNoUserInteraction && !skipExternalLine) {
					$isPaused$ = false;
				}
				return true;
			}

			if (
				(!$isPaused$ ||
					shouldAutoStartTimer ||
					(isPaste ? $allowPasteDuringPause$ : $allowNewLineDuringPause$)) &&
				hasNoUserInteraction &&
				!skipExternalLine
			) {
				if ($isPaused$ && shouldAutoStartTimer) {
					$isPaused$ = false;
				}

				return true;
			}

			if (!skipExternalLine && hasNoUserInteraction && $flashOnMissedLine$) {
				handleMissedLine();
			}

			return false;
		}),
		tap((newLine: [string, LineType, string, Partial<LineItem>?]) => {
			const [lineContent, requestedType, requestedId, requestedLineMeta] = newLine;
			const type = requestedType || LineType.SOCKET;
			const id = requestedId || generateRandomUUID();
			const lineMeta: Partial<LineItem> = { gsmStatus: 'external', ...(requestedLineMeta ?? {}) };
			if (lineMeta.gsmSessionId && isRemovedGSMLine(id, lineMeta.gsmSessionId)) {
				return;
			}
			const isAuthoritativeV2 = Number.isFinite(Number(lineMeta.streamSequence));
			const lastLineIndex = $lineData$.length - 1;
			const existingLineIndex = $lineData$[lastLineIndex]?.id === id
				? lastLineIndex
				: $lineData$.findIndex((line) => line.id === id);
			const text = transformLine(lineContent, type !== LineType.TL, !isAuthoritativeV2);
			if (!text) {
				return;
			}

			if (existingLineIndex >= 0) {
				const existing = $lineData$[existingLineIndex];
				const incomingRevision = Number(lineMeta.revision ?? 1);
				if (incomingRevision > Number(existing.revision ?? 0)) {
					$lineData$[existingLineIndex] = { ...existing, ...lineMeta, text };
				}
				return;
			}

			if (lineMeta.gsmStatus === 'active') {
				$lineIDs$ = [...$lineIDs$, id];
			}

			if (text) {
				// Capture before render: content grows, so a later check is too late.
				const mainAtEnd = !historyAnchor && !expandedSavedCount && (nativeFeedVisible
					? isScrolledToEnd(window, lineContainer, $reverseLineOrder$, $displayVertical$)
					: feedScroll.newest);
				const canResume = !needle && !clipsViewOpen && !lineInEdit && miningDrag?.view !== window && !selectedLineIds.length;
				if (shouldAutoScroll($alwaysScrollToNewest$, mainAtEnd, canResume ? resumeAt : undefined)) {
					compactHistory();
					if (!nativeFeedVisible) feedScroll.newest = true;
				} else {
					resumeAt ??= nextFollowDeadline();
					historyAnchor ||= pageLines[0]?.id ?? '';
					newLinesBelow += 1;
				}
				if (pipWindow) {
					const pipAtEnd = isScrolledToEnd(pipWindow, pipContainer, $reverseLineOrder$, false);
					if (shouldAutoScroll($alwaysScrollToNewest$, pipAtEnd, miningDrag?.view === pipWindow ? undefined : pipResumeAt)) {
						pipResumeAt = undefined;
					} else {
						pipResumeAt ??= nextFollowDeadline();
					}
				}

				const nextLineData = [
					...applyMaxLinesAndGetRemainingLineData(1),
					{ id, text, ...lineMeta },
				];
				$lineData$ = isAuthoritativeV2 ? nextLineData : applyEqualLineStartMerge(nextLineData);
				if (lineMeta.scene && setHistoryScene(lineMeta.scene)) void preloadSavedHistory();
			}
		}),
		reduceToEmptyString(),
	);

	function rememberTimedOutId(id: string) {
		if (!$timedOutIDs$.includes(id)) {
			$timedOutIDs$ = [...$timedOutIDs$.slice(1 - DEFAULT_TEXTFEED_SESSION_SYNC_LINE_LIMIT), id];
		}
	}

	const pasteHandler$ = enablePaste$.pipe(
		switchMap((enablePaste) => (enablePaste ? fromEvent<ClipboardEvent>(document, 'paste') : NEVER)),
		filter((event) => event.target !== searchInput),
		tap((event) => newLine$.next([event.clipboardData?.getData('text/plain') ?? '', LineType.PASTE, ''])),
		reduceToEmptyString(),
	);

	const copyBlocker$ = blockCopyOnPage$.pipe(
		switchMap((blockCopyOnPage) => {
			blockNextExternalLine = false;

			return blockCopyOnPage ? fromEvent(document, 'copy') : NEVER;
		}),
		tap(() => (blockNextExternalLine = true)),
		reduceToEmptyString(),
	);

	const resizeHandler$ = fromEvent(window, 'resize').pipe(
		debounceTime(500),
		tap(mountFunction),
		reduceToEmptyString(),
	);

	// Capture vertical element scrolling too. Update before the next resize callback
	// so reflow can't pull the reader back while they're scrolling away.
	const scrollHandler$ = fromEvent(window, 'scroll', { capture: true, passive: true }).pipe(
		filter((event) => event.target === window || event.target === document || event.target === lineContainer),
		tap(handleFeedScroll),
		reduceToEmptyString(),
	);

	$: isAtNewest = resumeAt === undefined;
	let newLinesBelow = 0;

	// Automatic translations currently belong to mounted rows. Keep that mode's
	// background processing live even while the window is hidden.
	$: needle = searchText.trim();
	$: searchScene = historyScene || (needle && $lineData$.findLast(line => line.scene)?.scene) || '';
	$: scheduleSearch(needle, searchScene);
	$: feedLines = needle ? mergeSearchLines(searchHistory, $lineData$, needle, searchScene, removedGSMLineIds) : $lineData$;
	$: sourceIndices = needle || $autoTranslateLines$ ? new Map($lineData$.map((line, index) => [line.id, index])) : undefined;
	$: pageStart = historyAnchor
		? Math.max(0, feedLines.findIndex((line) => line.id === historyAnchor))
		: Math.max(0, feedLines.length - feedPageSize);
	$: pageLines = feedLines.slice(pageStart);
	// Translation runs on mounted live rows, including rows outside the current view.
	$: visibleIds = new Set(pageLines.map(line => line.id));
	$: mountedLines = $autoTranslateLines$ ? [...$lineData$.filter(line => !visibleIds.has(line.id)), ...pageLines] : pageLines;
	$: liveIds = new Set($lineData$.map((line) => line.id));
	$: availableSavedHistory = needle ? [] : savedHistory.filter((line) => !liveIds.has(line.id));
	$: shownSavedCount = Math.max(0, feedPageSize - pageLines.length, expandedSavedCount);
	$: shownSavedHistory = availableSavedHistory.slice(Math.max(0, availableSavedHistory.length - shownSavedCount));
	$: if (!feedLines.length) historyAnchor = '';
	$: if (isAtNewest) newLinesBelow = 0;
	$: showScrollToNewest = (!isAtNewest || !!historyAnchor || !!expandedSavedCount) &&
		!!(pageLines.length || shownSavedHistory.length);
	$: newestIconPath = $displayVertical$
		? $reverseLineOrder$
			? mdiChevronRight
			: mdiChevronLeft
		: $reverseLineOrder$
			? mdiChevronUp
			: mdiChevronDown;

	$: iconSize = isSmFactor ? '1.5rem' : '1.25rem';
	$: audioProgressPercent = audioDuration > 0 ? Math.min(100, (audioCurrentTime / audioDuration) * 100) : 0;

	$: $enabledReplacements$ = $replacements$.filter((replacment) => replacment.enabled);

	$: pipAvailable = 'documentPictureInPicture' in window && !!pipContainer;

	$: pipLines = pipAvailable && $lineData$ ? $lineData$.slice(-$maxPipLines$) : [];

	$: if (pipWindow) {
		pipWindow.document.body.dataset.theme = $theme$;

		applyCustomCSS(pipWindow.document, $customCSS$, $remoteCSS$);
	}

	$: syncMigakuListeners($migakuIntegration$, pipWindow);
	$: syncMigakuDetectionObserver($migakuIntegration$, $migakuPromptDismissed$, migakuPromptDeferred, migakuExtensionDetected);
	$: showMigakuPrompt = migakuExtensionDetected && !$migakuIntegration$ && !$migakuPromptDismissed$ && !migakuPromptDeferred;

	// Observe visible rows together. In vertical mode the container stays the same
	// width even when ruby or a late font changes the width of its contents.
	const feedObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
		if (!nativeFeedVisible || clipsViewOpen) return;
		const following = isAtNewest && !historyAnchor && !expandedSavedCount && !lineInEdit && miningDrag?.view !== window;
		handleFeedResize(window, lineContainer, $reverseLineOrder$, $displayVertical$, following);
	});

	onMount(() => {
		syncNativeFeedVisibility();
		window.addEventListener('gsm-native-visibilitychange', syncNativeFeedVisibility);
		mountFunction();
		initializeAudioElement();
		void fetchGSMTextIntakePausedState();
		audioEventsSub = texthookerAudioEvents$.subscribe(handleAudioEvent);
		void loadSavedClips();
		window.addEventListener('focus', loadSavedClips);

		return () => {
			window.removeEventListener('gsm-native-visibilitychange', syncNativeFeedVisibility);
			feedObserver?.disconnect();
			pipObserver?.disconnect();
			cancelFeedScroll(lineContainer);
			cancelFeedScroll(pipContainer);
			pipWindow?.removeEventListener('scroll', handlePipScroll);
			textFeedSessionSyncVersion += 1;
			savedHistoryRequest?.abort();
			searchRequest?.abort();
			window.clearTimeout(searchTimer);
			audioEventsSub?.unsubscribe();
			finishMiningSelection(false);
			syncMigakuListeners(false, undefined);
			stopMigakuObserver?.();
			stopMigakuObserver = undefined;
			clearMigakuDismissTimer();
			window.removeEventListener('focus', loadSavedClips);
			if (audioElement) {
				audioElement.pause();
				audioElement.src = '';
				audioElement = undefined;
			}
		};
	});

	function mountFunction() {
		isSmFactor = window.matchMedia('(min-width: 640px)').matches;
		if (!historyAnchor && !expandedSavedCount && isAtNewest) executeUpdateScroll();
	}

	async function syncNativeFeedVisibility() {
		const visible = (window as Window & { __GSM_NATIVE_WINDOW_VISIBLE__?: boolean }).__GSM_NATIVE_WINDOW_VISIBLE__ !== false;
		if (visible === nativeFeedVisible) return;
		if (!visible) {
			feedScroll = {
				x: lineContainer.scrollLeft,
				y: window.scrollY,
				newest: !historyAnchor && !expandedSavedCount &&
					isScrolledToEnd(window, lineContainer, $reverseLineOrder$, $displayVertical$),
			};
			finishMiningSelection(false);
		}
		nativeFeedVisible = visible;
		if (!visible) return;
		// Rows mount first, then reveal their text for dictionary extensions.
		// Restoring against empty rows lets scroll anchoring shift the saved position.
		await tick();
		await tick();
		if (!nativeFeedVisible) return;
		if (feedScroll.newest) executeUpdateScroll();
		else if ($displayVertical$) lineContainer.scrollLeft = feedScroll.x;
		else window.scrollTo(0, feedScroll.y);
	}

	function handleFeedScroll() {
		if (!nativeFeedVisible || clipsViewOpen || !lineContainer) return;
		const position = userScrollDistances(window, lineContainer, $reverseLineOrder$, $displayVertical$);
		if (!position) return;
		const { oldest, newest } = position;
		if (newest <= FOLLOW_NEWEST_THRESHOLD) {
			resumeAt = undefined;
			if ((historyAnchor || expandedSavedCount) && !miningSelectedIds.size && !selectedLineIds.length && !lineInEdit) {
				void scrollToNewest('auto');
			}
			return;
		}
		resumeAt = nextFollowDeadline();
		historyAnchor ||= pageLines[0]?.id ?? '';
		if (oldest <= loadOlderThreshold) void loadOlderLines();
	}

	function setHistoryScene(scene: string) {
		if (historyScene === scene) return false;
		savedHistoryRequest?.abort();
		historyScene = scene;
		historyCursor = undefined;
		savedHistory = [];
		expandedSavedCount = 0;
		return true;
	}

	async function toggleSearch(open: boolean) {
		searchOpen = open;
		if (!open) searchText = '';
		else {
			await tick();
			searchInput?.focus();
		}
	}

	function mergeSearchLines(saved: LineItem[], live: LineItem[], query: string, scene: string, removed: Set<string>) {
		// Keep saved rows in capture order, but let live revisions supply the text and actions.
		const parsed = parseJapaneseQuery(query);
		const byId = new Map(live.map(line => [line.id, line]));
		const matches: LineItem[] = [];
		for (const line of saved) {
			const current = byId.get(line.id);
			byId.delete(line.id);
			if (removed.has(line.id)) continue;
			if (!current) matches.push(line);
			else {
				const reading = current.reading ?? (current.text === line.text ? line.reading : undefined);
				if (current.text === line.text || matchesLive(current, reading)) {
					matches.push(reading && !current.reading ? { ...current, reading } : current);
				}
			}
		}
		for (const line of byId.values()) {
			if (matchesLive(line, line.reading)) matches.push(line);
		}
		return matches;

		function matchesLive(line: LineItem, reading?: string) {
			return (!scene || !line.scene || line.scene === scene) && matchesJapaneseSearch(line.text, parsed, reading);
		}
	}

	function scheduleSearch(query: string, scene: string) {
		const wasSearching = !!searchRequest;
		searchRequest?.abort();
		window.clearTimeout(searchTimer);
		searchRequest = undefined;
		searchHistory = [];
		searchFailed = false;
		searchPending = !!query;
		if (!query && !wasSearching) return;
		void scrollToNewest('auto');
		if (!query) {
			void preloadSavedHistory();
			return;
		}
		savedHistoryRequest?.abort();
		const request = new AbortController();
		searchRequest = request;
		searchTimer = window.setTimeout(async () => {
			try {
				const page = await fetchTextFeedHistory(scene, undefined, undefined, request.signal, query);
				if (request.signal.aborted) return;
				if (page.scene && page.scene !== scene) {
					setHistoryScene(page.scene);
					return;
				}
				searchHistory = page.lines.map(line => ({ ...line, gsmStatus: 'previous_session', sessionBackfill: true }));
				await tick();
				if (!request.signal.aborted && isAtNewest) updateScroll(window, lineContainer, $reverseLineOrder$, $displayVertical$);
			} catch {
				if (!request.signal.aborted) searchFailed = true;
			} finally {
				if (!request.signal.aborted) searchPending = false;
			}
		}, 150);
	}

	async function preloadSavedHistory() {
		await tick();
		if (!needle && historyScene && !savedHistory.length && $lineData$.length < feedPageSize) {
			await loadOlderLines(true);
		}
	}

	async function requestSavedHistory(): Promise<TextFeedHistoryPage | undefined> {
		if (historyCursor === null) return;
		const request = new AbortController();
		const timeout = window.setTimeout(() => request.abort(), 8000);
		savedHistoryRequest = request;
		try {
			let cursor = historyCursor;
			let scene = historyScene || $lineData$.findLast((line) => line.scene)?.scene || '';
			const oldest = $lineData$.find((line) => line.scene && line.scene === scene) ??
				$lineData$.find((line) => !line.scene && line.gsmStatus !== 'external');
			let page;
			do {
				page = await fetchTextFeedHistory(scene, cursor, cursor ? undefined : oldest, request.signal);
				if (request.signal.aborted || !Array.isArray(page.lines)) return;
				scene = page.scene;
				cursor = page.nextCursor ?? undefined;
			} while (page.hasMore && cursor && page.lines.every((line) => liveIds.has(line.id)));
			return page;
		} catch (error) {
			if (!request.signal.aborted) console.debug('Could not load saved Text Feed history', error);
		} finally {
			window.clearTimeout(timeout);
			if (savedHistoryRequest === request) savedHistoryRequest = undefined;
		}
	}

	// A short transcript may have no scroll range yet, so an upward wheel gesture
	// can still request history even when the browser emits no scroll event.
	function handleHistoryWheel(event: WheelEvent) {
		if (event.ctrlKey || clipsViewOpen || !nativeFeedVisible || !lineContainer) return;
		if (!isAtNewest && (event.deltaX || event.deltaY)) resumeAt = nextFollowDeadline();
		const towardOlder = $displayVertical$ && event.deltaX
			? ($reverseLineOrder$ ? event.deltaX < 0 : event.deltaX > 0)
			: (!$displayVertical$ && $reverseLineOrder$ ? event.deltaY > 0 : event.deltaY < 0);
		const { oldest, newest } = feedScrollDistances(window, lineContainer, $reverseLineOrder$, $displayVertical$);
		if (towardOlder && oldest <= loadOlderThreshold && newest <= FOLLOW_NEWEST_THRESHOLD) void loadOlderLines();
	}

	async function loadOlderLines(preload = false) {
		if (loadingHistory || clipsViewOpen || !nativeFeedVisible || !lineContainer) return;
		const cachedOlder = availableSavedHistory.length > shownSavedHistory.length;
		if (!pageStart && !cachedOlder && (needle || historyCursor === null)) return;
		const requestedScene = historyScene;
		loadingHistory = true;
		try {
			const page = pageStart || cachedOlder ? undefined : await requestSavedHistory();
			if (!pageStart && !cachedOlder && !page) return;
			if (!lineContainer || !nativeFeedVisible || clipsViewOpen) return;
			await prependHistory(page, preload);
		} finally {
			loadingHistory = false;
			if (historyScene !== requestedScene && !savedHistory.length) void preloadSavedHistory();
		}
	}

	async function prependHistory(page: TextFeedHistoryPage | undefined, preload: boolean) {
		const anchor = lineContainer.querySelector<HTMLElement>('[data-line-id]:not([hidden])');
		const vertical = $displayVertical$;
		const reverse = $reverseLineOrder$;
		const before = anchor?.getBoundingClientRect();
		const atOlderEdge = feedScrollDistances(window, lineContainer, reverse, vertical).oldest <= loadOlderThreshold;
		if (page) {
			setHistoryScene(page.scene);
			historyCursor = page.hasMore ? page.nextCursor : page.scene ? null : undefined;
			const known = new Set(savedHistory.map((line) => line.id));
			savedHistory = [
				...page.lines.filter((line) => !known.has(line.id) && !liveIds.has(line.id)).map((line): LineItem => ({
					...line, gsmStatus: 'previous_session', sessionBackfill: true,
				})),
				...savedHistory,
			];
		}
		if (!preload && atOlderEdge) {
			resumeAt = nextFollowDeadline();
			if (pageLines.length) {
				historyAnchor = feedLines[Math.max(0, pageStart - feedPageSize)]?.id ?? '';
			}
			if (!pageStart) expandedSavedCount = shownSavedHistory.length + feedPageSize;
		}
		// Rows reveal their text on the next tick after mounting.
		await tick();
		await tick();
		if (preload && isAtNewest) {
			updateScroll(window, lineContainer, reverse, vertical);
		} else if (before && anchor?.isConnected && nativeFeedVisible && !clipsViewOpen &&
			vertical === $displayVertical$ && reverse === $reverseLineOrder$) {
			const after = anchor.getBoundingClientRect();
			if (vertical && after.left !== before.left) {
				lineContainer.scrollTo({ left: lineContainer.scrollLeft + after.left - before.left, behavior: 'instant' });
			} else if (!vertical && after.top !== before.top) {
				window.scrollTo({ top: window.scrollY + after.top - before.top, behavior: 'instant' });
			}
		}
	}

	function handleKeyPress(event: KeyboardEvent) {
		if (searchOpen && event.key === 'Escape') {
			void toggleSearch(false);
			return;
		}
		if (event.target === searchInput) return;
		if ($notesOpen$ || $dialogOpen$ || $settingsOpen$ || showMigakuPrompt || lineInEdit) {
			if (showMigakuPrompt && event.key === 'Escape') {
				deferMigakuPrompt();
			}
			return;
		}

		const key = (event.key || '')?.toLowerCase();

		if (key === 'delete') {
			const selection = window.getSelection();
			if (selection?.toString().trim() && selection.rangeCount) {
				const range = selection.getRangeAt(0);

				for (let index = 0, { length } = lineElements; index < length; index += 1) {
					const lineElement = lineElements[index];
					const selectedId = lineElement?.getIdIfSelected(range);

					if (selectedId) {
						selectedLineIds.push(selectedId);
					}
				}
			}

			if (selectedLineIds.length) {
				removeLines();
			} else if (event.altKey) {
				removeLastLine();
			}
		} else if (key === 'escape') {
			if (selectedLineIds.length) deselectLines();
			if (miningSelectedIds.size || miningDrag) clearMiningSelection();
		} else if (event.altKey && key === 'a') {
			settingsComponent.handleReset(false);
		} else if (event.altKey && key === 'q') {
			settingsComponent.handleReset(true);
		} else if ((event.ctrlKey || event.metaKey) && key === ' ') {
			void handleTextFeedTimerToggle(false);
		}
	}

	async function handleTextFeedTimerToggle(showClarification = true) {
		const requestedPausedState = !$isPaused$;
		if ($syncTextFeedPauseWithGSMStats$) {
			const updatedPausedState = await setGSMTextIntakePaused(requestedPausedState);
			if (updatedPausedState !== undefined) {
				$isPaused$ = updatedPausedState;
			}
			return;
		}

		$isPaused$ = requestedPausedState;

		if (!showClarification || timerPauseClarificationShown) {
			return;
		}

		timerPauseClarificationShown = true;
		try {
			if (window.localStorage.getItem(TIMER_PAUSE_CLARIFICATION_KEY)) {
				return;
			}
			window.localStorage.setItem(TIMER_PAUSE_CLARIFICATION_KEY, 'true');
		} catch (error) {
			console.warn('Could not save the TextFeed timer clarification state:', error);
		}

		$openDialog$ = {
			icon: mdiInformationOutline,
			message:
				'This play/pause button only controls the TextFeed timer and CPH display. It does not pause GSM stats collection. Use the database button beside it to pause or resume GSM stats collection.',
			showCancel: false,
		};
	}

	async function fetchGSMTextIntakePausedState() {
		const version = miningVersion;
		try {
			const response = await fetch(getGSMEndpoint('/get_ids'));
			if (!response.ok) {
				throw new Error(`HTTP error: ${response.status}`);
			}
			const data = await response.json();
			if (version === miningVersion && Array.isArray(data.selected_ids)) receiveMiningSelection(data.selected_ids);
			if (typeof data.text_intake_paused === 'boolean') {
				gsmTextIntakePaused = data.text_intake_paused;
			}
		} catch (error) {
			console.error('Failed to fetch GSM stats collection state:', error);
		}
	}

	async function setGSMTextIntakePaused(requestedPausedState: boolean): Promise<boolean | undefined> {
		if (gsmTextIntakeStateRequestPending) {
			return undefined;
		}
		gsmTextIntakeStateRequestPending = true;
		try {
			const response = await fetch(getGSMEndpoint('/set_text_intake_paused'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ paused: requestedPausedState }),
			});
			if (!response.ok) {
				throw new Error(`HTTP error: ${response.status}`);
			}

			const data = await response.json();
			if (typeof data.paused !== 'boolean') {
				throw new Error('GSM returned an invalid text intake state');
			}
			gsmTextIntakePaused = data.paused;
			return data.paused;
		} catch (error) {
			console.error('Failed to update GSM stats collection state:', error);
			$openDialog$ = {
				type: 'error',
				message: 'Could not update GSM stats collection state.',
				showCancel: false,
			};
			return undefined;
		} finally {
			gsmTextIntakeStateRequestPending = false;
		}
	}

	async function handleGSMTextIntakeToggle() {
		if (gsmTextIntakePaused === undefined) {
			return;
		}
		await setGSMTextIntakePaused(!gsmTextIntakePaused);
	}

	function initializeAudioElement() {
		const createdAudioElement = new Audio();
		audioElement = createdAudioElement;
		createdAudioElement.preload = 'auto';
		createdAudioElement.addEventListener('play', () => {
			lastBrowserAudioStartAt = Date.now();
			browserAudioPlaying = true;
		});
		createdAudioElement.addEventListener('pause', () => {
			browserAudioPlaying = false;
		});
		createdAudioElement.addEventListener('ended', () => {
			browserAudioPlaying = false;
			audioCurrentTime = 0;
		});
		createdAudioElement.addEventListener('timeupdate', () => {
			audioCurrentTime = createdAudioElement.currentTime || 0;
		});
		createdAudioElement.addEventListener('loadedmetadata', () => {
			audioDuration = Number.isFinite(createdAudioElement.duration) ? createdAudioElement.duration : 0;
		});
	}

	function getLineTextById(lineId: string) {
		return $lineData$.find((line) => line.id === lineId)?.text || '';
	}

	function stopBrowserAudio(clearActiveLine = false) {
		if (!audioElement) {
			return;
		}
		audioElement.pause();
		try {
			audioElement.currentTime = 0;
		} catch (_error) {
			// no-op
		}
		browserAudioPlaying = false;
		audioCurrentTime = 0;
		if (clearActiveLine) {
			activeAudioLineId = '';
		}
	}

	async function playBrowserAudioGuarded() {
		if (!audioElement) {
			return;
		}

		const now = Date.now();
		if (now - lastBrowserAudioStartAt < AUDIO_PLAY_START_GUARD_MS) {
			return;
		}
		lastBrowserAudioStartAt = now;
		try {
			await audioElement.play();
		} catch (error) {
			// Allow immediate retry if browser rejects autoplay/start.
			lastBrowserAudioStartAt = 0;
			throw error;
		}
	}

	function handleAudioEvent(payload: Record<string, any>) {
		const eventType = payload?.event;
		if (!eventType) {
			return;
		}
		if (eventType === 'reset_buttons') {
			pendingAudioLineId = '';
			activeAudioLineId = '';
			browserAudioPlaying = false;
			if (audioElement) {
				stopBrowserAudio(true);
			}
			return;
		}

		if (eventType === 'clip_saved' || eventType === 'clip_save_failed') {
			const lineIds: string[] = Array.isArray(payload.line_ids) ? payload.line_ids : [];
			savingClipIds = savingClipIds.filter((id) => !lineIds.includes(id));
			if (eventType === 'clip_saved') {
				void loadSavedClips();
			} else {
				showClipError(`Could not save clip: ${payload.error || 'Unknown error'}`);
			}
			return;
		}

		if (eventType === 'audio_ready') {
			const lineId = payload.line_id || '';
			const audioUrl = payload.audio_url || '';
			if (pendingAudioLineId && lineId !== pendingAudioLineId) {
				return;
			}
			if (!pendingAudioLineId && lineId !== activeAudioLineId) {
				return;
			}
			pendingAudioLineId = '';
			if (!audioUrl || !lineId) {
				return;
			}
			activeAudioLineId = lineId;
			audioWidgetText = getLineTextById(lineId);
			audioWidgetVisible = true;
			void playAudioUrl(getGSMEndpoint(audioUrl), lineId);
			return;
		}

		if (eventType === 'audio_error') {
			const lineId = payload.line_id || '';
			if (pendingAudioLineId && lineId !== pendingAudioLineId) {
				return;
			}
			pendingAudioLineId = '';
			console.error('Audio playback failed:', payload.error || 'Unknown error');
			return;
		}

	}

	async function playAudioUrl(audioUrl: string, lineId: string) {
		if (!audioElement) {
			initializeAudioElement();
		}
		if (!audioElement) {
			return;
		}

		const resolvedUrl = new URL(audioUrl, window.location.href).toString();
		if (audioElement.src !== resolvedUrl) {
			audioElement.src = resolvedUrl;
			audioCurrentTime = 0;
			audioDuration = 0;
		}

		activeAudioLineId = lineId;
		try {
			await playBrowserAudioGuarded();
		} catch (error) {
			console.error('Could not start browser audio playback:', error);
		}
	}

	async function requestAudioForLine(lineId: string) {
		pendingAudioLineId = lineId;
		try {
			const response = await fetch(getGSMEndpoint('/play-audio'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					id: lineId,
					trim_with_vad: $trimAudioWithVAD$,
					playback_mode: 'browser',
				}),
			});
			if (!response.ok) {
				throw new Error(`HTTP error: ${response.status}`);
			}
		} catch (error) {
			pendingAudioLineId = '';
			console.error('Error requesting audio playback:', error);
		}
	}

	async function handleAudioToggle(event: CustomEvent<{ lineId: string; text: string }>) {
		const { lineId, text } = event.detail;
		audioWidgetText = text || '';
		if (pendingAudioLineId === lineId) {
			return;
		}

		if (lineId === activeAudioLineId && audioElement && audioElement.src) {
			if (browserAudioPlaying) {
				stopBrowserAudio();
			} else {
				try {
					audioElement.currentTime = 0;
					await playBrowserAudioGuarded();
				} catch (error) {
					console.error('Could not restart browser audio playback:', error);
				}
			}
			return;
		}

		if (audioElement) {
			stopBrowserAudio();
		}

		audioWidgetVisible = true;
		await requestAudioForLine(lineId);
	}

	async function toggleAudioWidgetPlayback() {
		if (!audioElement || !audioElement.src) {
			return;
		}
		if (browserAudioPlaying) {
			stopBrowserAudio();
			return;
		}
		try {
			audioElement.currentTime = 0;
			await playBrowserAudioGuarded();
		} catch (error) {
			console.error('Could not restart audio from widget:', error);
		}
	}

	async function handleVideoTrim(event: CustomEvent<{ lineId: string; text: string }>) {
		const { lineId } = event.detail;
		try {
			const response = await fetch(getGSMEndpoint('/trim-video'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					id: lineId,
					trim_with_vad: $trimVideoWithVAD$,
					show_in_explorer: true,
				}),
			});
			if (!response.ok) {
				throw new Error(`HTTP error: ${response.status}`);
			}
		} catch (error) {
			console.error('Error requesting video trim:', error);
		}
	}

	function showClipError(message: string) {
		$openDialog$ = { type: 'error', message, showCancel: false };
	}

	// Clips live on disk, not in this browser's history: saved lines keep their replay buttons
	// and are listed in the Clips view.
	async function loadSavedClips() {
		try {
			savedClips = await fetchSavedClips();
		} catch (error) {
			console.warn('Could not load the saved clips:', error);
		}
	}

	function toggleClipsView() {
		clipsViewOpen = !clipsViewOpen;
		if (clipsViewOpen) {
			void toggleSearch(false);
			void loadSavedClips();
		}
	}

	$: clipByLine = new Map(savedClips.flatMap((clip) => clip.lines.map((line) => [line.id, clip])));
	$: clipLines = savedClips.flatMap((clip) => clip.lines);

	async function handleOpenClipFolder(event: CustomEvent<{ lineId: string }>) {
		const clip = clipByLine.get(event.detail.lineId);
		try {
			const response = await fetch(getGSMEndpoint('/api/clips/open'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id: clip?.id }),
			});
			if (!response.ok) {
				throw new Error(`HTTP error: ${response.status}`);
			}
		} catch (error) {
			showClipError(`Could not open the clip folder: ${getErrorMessage(error)}`);
		}
	}

	async function handleDeleteClip(event: CustomEvent<{ lineId: string }>) {
		const clip = clipByLine.get(event.detail.lineId);
		if (!clip) {
			return;
		}
		try {
			await trashSavedClips([clip]);
		} catch (error) {
			showClipError(`Could not delete clip: ${getErrorMessage(error)}`);
		}
		await loadSavedClips();
	}

	async function handleSaveClip(event: CustomEvent<{ lineId: string }>) {
		const { lineId } = event.detail;
		if (savingClipIds.includes(lineId)) {
			return;
		}
		savingClipIds = [...savingClipIds, lineId];
		try {
			const response = await fetch(getGSMEndpoint('/save-clip'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id: lineId }),
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(data.error || `HTTP error: ${response.status}`);
			}
			if (data.already_saved) {
				savingClipIds = savingClipIds.filter((id) => id !== lineId);
				await loadSavedClips();
			}
		} catch (error) {
			savingClipIds = savingClipIds.filter((id) => id !== lineId);
			showClipError(`Could not save clip: ${getErrorMessage(error)}`);
		}
	}

	async function applyTextFeedSessionSync(sync: TextFeedSessionSync) {
		if (!sync.sessionId) {
			return;
		}

		const syncVersion = ++textFeedSessionSyncVersion;
		if (sync.scene) setHistoryScene(sync.scene);
		currentGSMSessionId = sync.sessionId;
		activateRemovedGSMSession(sync.sessionId);
		await yieldToBrowser();
		if (syncVersion !== textFeedSessionSyncVersion) {
			return;
		}

		const { syncedLines, retainedLines, insertionIndex } = buildTextFeedSessionSyncPlan(
			sync,
			$lineData$,
			normalizeLineContent,
			removedGSMLineIds,
		);
		$lineIDs$ = sync.activeIds;
		$timedOutIDs$ = sync.timedOutIds;

		if (!syncedLines.length) {
			$lineData$ = retainedLines;
			$lineData$ = applyMaxLinesAndGetRemainingLineData();
			updateGSMLineStatuses(sync.activeIds, sync.timedOutIds, sync.sessionId);
			if (sync.scene) void preloadSavedHistory();
			return;
		}

		let batchEnd = syncedLines.length;
		let firstRenderedId = '';
		while (batchEnd > 0) {
			const batchStart = Math.max(0, batchEnd - TEXTFEED_SESSION_SYNC_BATCH_SIZE);
			const snapshotBatch = syncedLines.slice(batchStart, batchEnd);
			const { batchLines, remainingLines } = reconcileTextFeedSessionSyncBatch(
				snapshotBatch,
				firstRenderedId ? $lineData$ : retainedLines,
			);

			if (!firstRenderedId) {
				const boundedInsertionIndex = Math.min(insertionIndex, remainingLines.length);
				$lineData$ = [
					...remainingLines.slice(0, boundedInsertionIndex),
					...batchLines,
					...remainingLines.slice(boundedInsertionIndex),
				];
			} else {
				const renderedBlockIndex = remainingLines.findIndex((line) => line.id === firstRenderedId);
				if (renderedBlockIndex < 0) {
					return;
				}
				$lineData$ = [
					...remainingLines.slice(0, renderedBlockIndex),
					...batchLines,
					...remainingLines.slice(renderedBlockIndex),
				];
			}

			for (const line of batchLines) {
				$uniqueLines$.add(line.text);
			}
			firstRenderedId = batchLines[0].id;
			batchEnd = batchStart;

			if (batchEnd > 0) {
				await yieldToBrowser();
				if (syncVersion !== textFeedSessionSyncVersion) {
					return;
				}
			}
		}
		$lineData$ = applyMaxLinesAndGetRemainingLineData();
		updateGSMLineStatuses(sync.activeIds, sync.timedOutIds, sync.sessionId);
		if (sync.scene) void preloadSavedHistory();
	}

	function yieldToBrowser() {
		return new Promise<void>((resolve) => window.setTimeout(resolve, 0));
	}

	function loadRemovedGSMLines(): { sessionId: string; ids: string[] } {
		try {
			const storedValue = window.localStorage.getItem(REMOVED_GSM_LINES_STORAGE_KEY);
			if (!storedValue) {
				return { sessionId: '', ids: [] };
			}

			const storedState = JSON.parse(storedValue) as { sessionId?: unknown; ids?: unknown };
			const sessionId = typeof storedState.sessionId === 'string' ? storedState.sessionId : '';
			const ids = Array.isArray(storedState.ids)
				? storedState.ids.filter((id): id is string => typeof id === 'string' && Boolean(id))
				: [];
			return {
				sessionId,
				ids: [...new Set(ids)].slice(-DEFAULT_TEXTFEED_SESSION_SYNC_LINE_LIMIT),
			};
		} catch (error) {
			console.warn('Could not restore removed GSM TextFeed lines:', error);
			return { sessionId: '', ids: [] };
		}
	}

	function persistRemovedGSMLines() {
		try {
			if (!removedGSMSessionId || !removedGSMLineIds.size) {
				window.localStorage.removeItem(REMOVED_GSM_LINES_STORAGE_KEY);
				return;
			}

			window.localStorage.setItem(
				REMOVED_GSM_LINES_STORAGE_KEY,
				JSON.stringify({ sessionId: removedGSMSessionId, ids: [...removedGSMLineIds] }),
			);
		} catch (error) {
			console.warn('Could not save removed GSM TextFeed lines:', error);
		}
	}

	function activateRemovedGSMSession(sessionId: string) {
		if (removedGSMSessionId === sessionId) {
			return;
		}

		removedGSMSessionId = sessionId;
		removedGSMLineIds = new Set();
		persistRemovedGSMLines();
	}

	function isRemovedGSMLine(id: string, sessionId: string) {
		return sessionId === removedGSMSessionId && removedGSMLineIds.has(id);
	}

	function rememberRemovedGSMLines(lines: LineItem[]) {
		if (!currentGSMSessionId) {
			return;
		}

		let changed = false;
		for (const line of lines) {
			if (line.gsmSessionId === currentGSMSessionId && !removedGSMLineIds.has(line.id)) {
				removedGSMLineIds.add(line.id);
				changed = true;
			}
		}

		while (removedGSMLineIds.size > DEFAULT_TEXTFEED_SESSION_SYNC_LINE_LIMIT) {
			const oldestId = removedGSMLineIds.values().next().value;
			if (!oldestId) {
				break;
			}
			removedGSMLineIds.delete(oldestId);
		}

		if (changed) {
			// Do not let a yielded snapshot batch repopulate the display after a
			// deletion or a clear-lines action performed while it was rendering.
			textFeedSessionSyncVersion += 1;
			persistRemovedGSMLines();
		}
	}

	function forgetRemovedGSMLines(lines: LineItem[]) {
		const changed = lines.reduce((didChange, line) => removedGSMLineIds.delete(line.id) || didChange, false);
		if (changed) {
			persistRemovedGSMLines();
		}
	}

	function updateGSMLineStatuses(ids: string[], timedOutIds: string[], sessionId: string | undefined) {
		const activeIds = new Set(ids);
		const expiredIds = new Set(timedOutIds);
		let changed = false;
		const nextLineData = $lineData$.map((line) => {
			if (line.gsmStatus === 'external') {
				return line;
			}

			let gsmStatus = line.gsmStatus;
			let gsmSessionId = line.gsmSessionId;
			if (sessionId && gsmSessionId && gsmSessionId !== sessionId) {
				gsmStatus = 'previous_session';
			} else if (activeIds.has(line.id)) {
				gsmStatus = 'active';
				gsmSessionId ||= sessionId;
			} else if (expiredIds.has(line.id)) {
				gsmStatus = 'timed_out';
				gsmSessionId ||= sessionId;
			} else if (!gsmStatus) {
				// Legacy persisted lines predate explicit source/session metadata.
				gsmStatus = 'previous_session';
			}

			if (gsmStatus === line.gsmStatus && gsmSessionId === line.gsmSessionId) {
				return line;
			}
			changed = true;
			return { ...line, gsmStatus, gsmSessionId };
		});

		if (changed) {
			$lineData$ = nextLineData;
		}
	}

	function resetCheckBoxes() {
		const staleIds = new Set([...miningSelectedIds, ...pendingMiningUpdates.keys(), ...inFlightMiningUpdates.map(({ id }) => id)]);
		finishMiningSelection(false);
		miningVersion += 1;
		miningResetVersion += 1;
		pendingMiningUpdates.clear();
		miningSelectedIds = new Set();
		miningAnchor = '';
		miningError = '';
		// A request already on the wire may arrive after the authoritative reset.
		// Follow it with explicit clears so it cannot leave a hidden selection in GSM.
		if (inFlightMiningUpdates.length) {
			for (const id of staleIds) pendingMiningUpdates.set(id, false);
		}
	}

	async function undoLastAction() {
		if (!$actionHistory$.length) {
			return;
		}

		const linesToRevert = $actionHistory$.pop();
		if (!linesToRevert) {
			return;
		}

		const restoredLines: LineItem[] = [];
		let lineToRevert = linesToRevert.pop();

		while (lineToRevert) {
			const text = transformLine(lineToRevert.text, false);

			if (text) {
				const { id } = lineToRevert;
				const index = lineToRevert.index ?? $lineData$.length;
				const existingIndex = $lineData$.findIndex((line) => line.id === id);
				restoredLines.push(lineToRevert);

				if (existingIndex >= 0) {
					$lineData$[existingIndex] = { ...lineToRevert, id, text };
				} else if (index > $lineData$.length - 1) {
					$lineData$.push({ ...lineToRevert, id, text });
				} else {
					$lineData$.splice(index, 0, { ...lineToRevert, id, text });
				}
			}

			lineToRevert = linesToRevert.pop();
		}

		forgetRemovedGSMLines(restoredLines);
		await tick();

		$lineData$ = applyEqualLineStartMerge(applyMaxLinesAndGetRemainingLineData());
		$actionHistory$ = $actionHistory$;
	}

	function removeLastLine() {
		if (!$lineData$.length) {
			return;
		}

		const [removedLine] = $lineData$.splice($lineData$.length - 1, 1);

		rememberRemovedGSMLines([removedLine]);
		selectedLineIds = selectedLineIds.filter((selectedLineId) => selectedLineId !== removedLine.id);
		$lineData$ = $lineData$;
		$actionHistory$ = [...$actionHistory$, [{ ...removedLine, index: $lineData$.length }]];

		$uniqueLines$.delete(removedLine.text);
	}

	function removeLines() {
		const linesToDelete = new Set(selectedLineIds);
		const newActionHistory: LineItem[] = [];

		$lineData$ = $lineData$.filter((oldLine, index) => {
			const hasLine = linesToDelete.has(oldLine.id);

			linesToDelete.delete(oldLine.id);

			if (hasLine) {
				newActionHistory.push({ ...oldLine, index: index - newActionHistory.length });
				$uniqueLines$.delete(oldLine.text);
			}

			return !hasLine;
		});

		selectedLineIds = linesToDelete.size ? [...linesToDelete] : [];

		if (newActionHistory.length) {
			rememberRemovedGSMLines(newActionHistory);
			$actionHistory$ = [...$actionHistory$, newActionHistory];
		}
	}

	function deselectLines() {
		for (let index = 0, { length } = lineElements; index < length; index += 1) {
			lineElements[index]?.deselect();
		}

		selectedLineIds = [];
	}

	async function handlePipAction() {
		if (pipWindow) {
			return pipWindow.close();
		}

		pipWindow = await window.documentPictureInPicture
			.requestWindow(
				$lastPipHeight$ > 0 && $lastPipWidth$ > 0
					? { height: $lastPipHeight$, width: $lastPipWidth$, preferInitialWindowPlacement: false }
					: { preferInitialWindowPlacement: false },
			)
			.catch(({ message }) => {
				$openDialog$ = {
					message: `Error opening floating window: ${message}`,
					showCancel: false,
				};

				return undefined;
			});

		if (!pipWindow) {
			return;
		}
		const activePipWindow = pipWindow;

		pipResumeAt = undefined;
		activePipWindow.document.body.appendChild(pipContainer);

		// Resize callbacks run on the observing window's frames. The main page
		// may be idle or backgrounded while the floating window is visible.
		const PipResizeObserver = (activePipWindow as Window & typeof globalThis).ResizeObserver;
		if (PipResizeObserver) {
			pipObserver = new PipResizeObserver(() => {
				const following = pipResumeAt === undefined && miningDrag?.view !== activePipWindow;
				handleFeedResize(activePipWindow, pipContainer, $reverseLineOrder$, false, following);
			});
		}
		activePipWindow.addEventListener('pagehide', onPipHide, { once: true });
		activePipWindow.addEventListener('scroll', handlePipScroll, { passive: true });
		activePipWindow.addEventListener('resize', onPipResize, false);
		activePipWindow.addEventListener('blur', onPipFocusBlur, false);
		activePipWindow.addEventListener('focus', onPipFocusBlur, false);

		[...document.styleSheets].forEach((styleSheet) => {
			// applyCustomCSS keeps the user sheets live in the pip window
			if (
				styleSheet.ownerNode instanceof Element &&
				['user-css', 'user-css-url'].includes(styleSheet.ownerNode.id)
			) {
				return;
			}

			try {
				const cssRules = [...styleSheet.cssRules].map((rule) => rule.cssText).join('');
				const style = document.createElement('style');

				style.textContent = cssRules;
				activePipWindow.document.head.appendChild(style);
			} catch (_error) {
				const link = document.createElement('link');

				link.rel = 'stylesheet';
				link.type = styleSheet.type;
				link.media = styleSheet.media.toString();
				if (styleSheet.href) {
					link.href = styleSheet.href;
				}
				activePipWindow.document.head.appendChild(link);
			}
		});
	}

	function onPipHide() {
		const closingPipWindow = pipWindow;
		if (!closingPipWindow) {
			return;
		}
		updatePipDimensions();

		closingPipWindow.removeEventListener('scroll', handlePipScroll);
		pipObserver?.disconnect();
		pipObserver = undefined;
		cancelFeedScroll(pipContainer);
		closingPipWindow.removeEventListener('resize', onPipResize, false);
		closingPipWindow.removeEventListener('blur', onPipFocusBlur, false);
		closingPipWindow.removeEventListener('focus', onPipFocusBlur, false);

		hasPipFocus = false;
		pipWindow = undefined;
	}

	function handlePipScroll() {
		if (!pipWindow) return;
		const position = userScrollDistances(pipWindow, pipContainer, $reverseLineOrder$, false);
		if (!position) return;
		pipResumeAt = position.newest <= FOLLOW_NEWEST_THRESHOLD ? undefined : nextFollowDeadline();
	}

	function onPipResize() {
		window.clearTimeout(pipResizeTimeout);

		pipResizeTimeout = window.setTimeout(updatePipDimensions, 500);
	}

	function updatePipDimensions() {
		if (!pipWindow) {
			return;
		}

		$lastPipHeight$ = pipWindow.document.body.clientHeight;
		$lastPipWidth$ = pipWindow.document.body.clientWidth;
	}

	function onPipFocusBlur(event: Event) {
		hasPipFocus = event.type === 'focus';
	}

	function onAfkBlur({ detail: isAfk }: CustomEvent<boolean>) {
		applyAfkBlur(document, isAfk);

		if (pipWindow) {
			applyAfkBlur(pipWindow.document, isAfk);
		}
	}

	function executeUpdateScroll() {
		updateScroll(window, lineContainer, $reverseLineOrder$, $displayVertical$);

		if (pipWindow && pipResumeAt === undefined) {
			updateScroll(pipWindow, pipContainer, $reverseLineOrder$, false);
		}
	}

	function compactHistory() {
		const compacting = !!historyAnchor || !!expandedSavedCount;
		historyAnchor = '';
		expandedSavedCount = 0;
		if (compacting && $lineData$.length >= feedPageSize) {
			savedHistoryRequest?.abort();
			savedHistory = [];
			historyCursor = undefined;
		}
		resumeAt = undefined;
		return compacting;
	}

	async function scrollToNewest(behavior: ScrollBehavior = 'smooth') {
		const compacting = compactHistory();
		await tick();
		updateScroll(window, lineContainer, $reverseLineOrder$, $displayVertical$, compacting ? 'auto' : behavior);
	}

	function handleMissedLine() {
		clearTimeout($flashOnPauseTimeout$);

		if ($theme$ === Theme.GARDEN) {
			settingsContainer.classList.add('bg-base-200');
			settingsContainer.classList.remove('bg-base-100');
			document.body.classList.add('bg-base-200');
		}

		document.body.classList.add('animate-[pulse_0.5s_cubic-bezier(0.4,0,0.6,1)_1]');

		$flashOnPauseTimeout$ = window.setTimeout(() => {
			if ($theme$ === Theme.GARDEN) {
				settingsContainer.classList.add('bg-base-100');
				settingsContainer.classList.remove('bg-base-200');
				document.body.classList.remove('bg-base-200');
			}

			document.body.classList.remove('animate-[pulse_0.5s_cubic-bezier(0.4,0,0.6,1)_1]');
		}, 500);
	}

	function normalizeLineContent(text: string, useReplacements = true) {
		const textToAppend = useReplacements ? applyReplacements(text, $enabledReplacements$) : text;
		let lineToAppend = $removeAllWhitespace$ ? textToAppend.replace(/\s/gm, '').trim() : textToAppend;

		if ($filterNonCJKLines$ && !lineToAppend.match(cjkCharacters)) {
			lineToAppend = '';
		}

		return lineToAppend || undefined;
	}

	function transformLine(text: string, useReplacements = true, enforceDuplicateFilters = true) {
		const lineToAppend = normalizeLineContent(text, useReplacements);
		let canAppend = Boolean(lineToAppend);

		if (lineToAppend && enforceDuplicateFilters && $preventGlobalDuplicate$) {
			canAppend = !$uniqueLines$.has(lineToAppend);
			$uniqueLines$.add(lineToAppend);
		} else if (lineToAppend && enforceDuplicateFilters && $preventLastDuplicate$ && $lineData$.length) {
			canAppend = $lineData$.slice(-$preventLastDuplicate$).every((line) => line.text !== lineToAppend);
		}

		return canAppend ? lineToAppend : undefined;
	}

	function handleLineEdit(event: CustomEvent<LineItemEditEvent>) {
		const { inEdit, data } = event.detail;

		if (data && data.originalText !== data.newText) {
			const text = transformLine(data.newText);

			if (text) {
				$lineData$[data.lineIndex] = {
					...data.line,
					text,
				};
				$actionHistory$ = [...$actionHistory$, [{ ...data.line, index: data.lineIndex }]];
				$uniqueLines$.delete(data.originalText);
				$uniqueLines$.add(text);
			} else {
				tick().then(
					() =>
						($lineData$[data.lineIndex] = {
							...data.line,
							text: data.originalText,
						}),
				);
			}
		}

		lineInEdit = inEdit;
	}

	function applyMaxLinesAndGetRemainingLineData(diffMod = 0) {
		const linesToRemove = $maxLines$ ? Math.min($lineData$.length, $lineData$.length - $maxLines$ + diffMod) : 0;
		if (linesToRemove <= 0) {
			return $lineData$;
		}

		const oldLinesToRemove = new Set($lineData$.slice(0, linesToRemove).map((line) => line.id));
		for (let index = 0; index < linesToRemove; index += 1) {
			$uniqueLines$.delete($lineData$[index].text);
		}

		selectedLineIds = selectedLineIds.filter((selectedLineId) => !oldLinesToRemove.has(selectedLineId));

		return $lineData$.slice(linesToRemove);
	}

	function updateLineData(executeUpdate: boolean) {
		if (!executeUpdate) {
			return;
		}

		$showSpinner$ = true;

		try {
			for (let index = 0, { length } = $lineData$; index < length; index += 1) {
				const line = $lineData$[index];
				const newText = transformLine(line.text);

				if (newText && newText !== line.text) {
					$uniqueLines$.delete(line.text);

					$lineData$[index] = { ...line, text: newText };
				}
			}

			$openDialog$ = {
				message: `Operation executed`,
				showCancel: false,
			};
		} catch (error) {
			$openDialog$ = {
				type: 'error',
				message: `An Error occured: ${getErrorMessage(error)}`,
				showCancel: false,
			};
		}

		$lineData$ = applyEqualLineStartMerge(applyMaxLinesAndGetRemainingLineData());

		$showSpinner$ = false;
	}

	function applyEqualLineStartMerge(currentLineData: LineItem[]) {
		if (!$mergeEqualLineStarts$ || currentLineData.length < 2) {
			return currentLineData;
		}

		const lastIndex = currentLineData.length - 1;
		const comparisonIndex = lastIndex - 1;
		const lastLine = currentLineData[lastIndex];
		const comparisonLine = currentLineData[comparisonIndex].text;

		if (lastLine.text.startsWith(comparisonLine)) {
			$uniqueLines$.delete(comparisonLine);

			selectedLineIds = selectedLineIds.filter(
				(selectedLineId) => selectedLineId !== currentLineData[comparisonIndex].id,
			);

			currentLineData.splice(comparisonIndex, 2, lastLine);
		}

		return currentLineData;
	}

	// Non-Anki / Migaku helper: build media folders for the selected (or last) line without an Anki card.
	async function handleCreateMedia() {
		try {
			const response = await fetch(getGSMEndpoint('/create-media'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					ids: selectedLineIds,
					trim_with_vad: $trimAudioWithVAD$,
				}),
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				$openDialog$ = {
					type: 'error',
					message: data.error || `Failed to create media (HTTP ${response.status})`,
					showCancel: false,
				};
			}
		} catch (error) {
			console.error('Error creating media:', error);
		}
	}

	let numberOfLinesToTranslate = '';

	async function handleTranslate() {
		if (!numberOfLinesToTranslate.trim()) return;

		try {

			let ids = $lineIDs$;
			if (Number(numberOfLinesToTranslate) < ids.length) {
				ids = ids.slice(-Number(numberOfLinesToTranslate));
			}
			
			const response = await fetch(getGSMEndpoint('/translate-multiple'), {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ ids }),
			});
			
			if (response.ok) {
				const result = await response.text();
				// Add the translation result as a normal websocket event without adding to lineIDs
				newLine$.next([result, LineType.TL, '']);
			} else {
				const data = await response.json().catch(() => ({}));
				$openDialog$ = { type: 'error', message: data.error || 'Translation failed. Check AI / Translation settings.', showCancel: false };
			}
		} catch (error) {
			console.error('Translation failed:', error);
			$openDialog$ = { type: 'error', message: 'Could not reach GSM. Check that it is running and retry.', showCancel: false };
		}
	}
</script>

<svelte:window on:keyup={handleKeyPress} on:keydown={event => {
	if (!clipsViewOpen && !$settingsOpen$ && !$dialogOpen$ && !$notesOpen$ && !showMigakuPrompt &&
		(event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
		event.preventDefault();
		void toggleSearch(true);
	}
}} />

{$handleLine$ ?? ''}
{$pasteHandler$ ?? ''}
{$copyBlocker$ ?? ''}
{$resizeHandler$ ?? ''}
{$scrollHandler$ ?? ''}

{#if $showSpinner$}
	<Spinner />
{/if}

<DialogManager />

{#if showMigakuPrompt}
	<div
		class="migaku-modal-backdrop"
		lang="en"
		translate="no"
		data-migaku-ignore="true"
		role="presentation"
	>
		<div
			class="migaku-modal"
			role="dialog"
			aria-modal="true"
			aria-labelledby="migaku-modal-title"
			aria-describedby="migaku-modal-desc"
		>
			<div class="migaku-modal-header">
				<span class="migaku-modal-badge">Migaku detected</span>
				<h2 id="migaku-modal-title" class="migaku-modal-title">Enable Migaku Card Creator integration?</h2>
			</div>
			<p id="migaku-modal-desc" class="migaku-modal-lead">
				GSM can automatically capture game media when you mine from Text Feed with Migaku:
			</p>
			<ul class="migaku-modal-list">
				<li>Captures the game screenshot and confirmed voice audio when you click Migaku’s <strong>Send</strong> button.</li>
				<li>Automatically pastes media into Migaku Card Creator on Windows (with a manual folder fallback).</li>
				<li>Adds manual <strong>Send to Migaku</strong> actions to each line menu and multi-line selection bar.</li>
			</ul>
			<p class="migaku-modal-note">
				<strong>Clipboard note:</strong> Auto-paste on Windows briefly uses the clipboard to send media to Migaku, then automatically clears and restores your previous clipboard (text, images, or files).
			</p>
			<p class="migaku-modal-footnote">
				You can turn this on or off anytime in Text Feed Settings under <strong>GSM Specific Settings → Migaku</strong>.
			</p>
			<div class="migaku-modal-actions">
				<button type="button" class="migaku-modal-btn migaku-modal-btn-never" on:click={neverAskMigakuPrompt}>
					Never ask
				</button>
				<div class="migaku-modal-actions-right">
					<button type="button" class="migaku-modal-btn migaku-modal-btn-secondary" on:click={deferMigakuPrompt}>
						Not now
					</button>
					<button type="button" class="migaku-modal-btn migaku-modal-btn-primary" on:click={enableMigakuFromPrompt}>
						Turn on
					</button>
				</div>
			</div>
		</div>
	</div>
{/if}

<header class="fixed top-0 right-0 z-40 flex justify-end items-center px-2 py-1 bg-base-100" bind:this={settingsContainer}>
	{#if !clipsViewOpen}
		<button type="button" class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5" aria-label="Search transcript"
			title="Search transcript (Ctrl+F)" aria-expanded={searchOpen} on:click={() => toggleSearch(!searchOpen)}>
			<Icon path={mdiMagnify} width={iconSize} height={iconSize} />
		</button>
		{#if searchOpen}
			<div class="absolute right-2 top-full z-40 flex items-center gap-2 rounded bg-base-100 p-2 shadow">
				<input class="input input-sm w-48" type="search" aria-label="Transcript search" placeholder="Search transcript"
					bind:this={searchInput} bind:value={searchText} />
				<button type="button" class="inline-flex items-center justify-center rounded p-1 hover:text-primary" aria-label="Close search" on:click={() => toggleSearch(false)}>✕</button>
			</div>
		{/if}
	{/if}
	<Stats on:afkBlur={onAfkBlur} />
	{#if $websocketUrl$}
		<SocketConnector />
	{/if}
	{#if $secondaryWebsocketUrl$}
		<SocketConnector isPrimary={false} />
	{/if}
	{#if $isPaused$}
		<button
			type="button"
			title="Continue"
			aria-label="Continue"
			class="inline-flex items-center justify-center rounded p-1 animate-[pulse_1.25s_cubic-bezier(0.4,0,0.6,1)_infinite] hover:text-primary sm:mr-0.5"
			on:click={() => void handleTextFeedTimerToggle()}
		>
			<Icon path={mdiPlay} width={iconSize} height={iconSize} />
		</button>
	{:else}
		<button
			type="button"
			title="Pause"
			aria-label="Pause"
			class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
			on:click={() => void handleTextFeedTimerToggle()}
		>
			<Icon path={mdiPause} width={iconSize} height={iconSize} />
		</button>
	{/if}
	<button
		type="button"
		title={gsmTextIntakePaused === undefined
			? 'Checking GSM stats collection status…'
			: gsmTextIntakePaused
				? 'Resume GSM stats collection'
				: 'Pause GSM stats collection'}
		aria-label={gsmTextIntakePaused === undefined
			? 'Checking GSM stats collection status…'
			: gsmTextIntakePaused
				? 'Resume GSM stats collection'
				: 'Pause GSM stats collection'}
		aria-disabled={gsmTextIntakePaused === undefined || gsmTextIntakeStateRequestPending}
		class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
		class:animate-[pulse_1.25s_cubic-bezier(0.4,0,0.6,1)_infinite]={gsmTextIntakePaused === true}
		class:opacity-50={gsmTextIntakePaused === undefined || gsmTextIntakeStateRequestPending}
		class:cursor-not-allowed={gsmTextIntakePaused === undefined || gsmTextIntakeStateRequestPending}
		on:click={handleGSMTextIntakeToggle}
	>
		<Icon
			path={gsmTextIntakePaused ? mdiDatabaseOff : mdiDatabase}
			width={iconSize}
			height={iconSize}
		/>
	</button>
	<button
		type="button"
		title="Delete last Line"
		aria-label="Delete last Line"
		aria-disabled={!$lineData$.length}
		class="inline-flex items-center justify-center rounded p-1 sm:mr-0.5"
		class:opacity-50={!$lineData$.length}
		class:cursor-not-allowed={!$lineData$.length}
		class:hover:text-primary={$lineData$.length}
		on:click={removeLastLine}
	>
		<Icon path={mdiDeleteForever} width={iconSize} height={iconSize} />
	</button>
	<button
		type="button"
		title="Undo last Action"
		aria-label="Undo last Action"
		aria-disabled={!$actionHistory$.length}
		class="inline-flex items-center justify-center rounded p-1 sm:mr-0.5"
		class:opacity-50={!$actionHistory$.length}
		class:cursor-not-allowed={!$actionHistory$.length}
		class:hover:text-primary={$actionHistory$.length}
		on:click={undoLastAction}
	>
		<Icon path={mdiArrowULeftTop} width={iconSize} height={iconSize} />
	</button>
	{#if selectedLineIds.length}
		<button
			type="button"
			title="Remove selected Lines"
			aria-label="Remove selected Lines"
			class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
			on:click={removeLines}
		>
			<Icon path={mdiDelete} width={iconSize} height={iconSize} />
		</button>
		<button
			type="button"
			title="Deselect Lines"
			aria-label="Deselect Lines"
			class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
			on:click={deselectLines}
		>
			<Icon path={mdiCancel} width={iconSize} height={iconSize} />
		</button>
	{/if}
	<button
		type="button"
		title="Open Notes"
		aria-label="Open Notes"
		class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
		on:click={() => ($notesOpen$ = true)}
	>
		<Icon path={mdiNoteEdit} width={iconSize} height={iconSize} />
	</button>
	<button
		type="button"
		title="Create media folder (no Anki card) for selected or last line"
		aria-label="Create media folder (no Anki card) for selected or last line"
		class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
		on:click={handleCreateMedia}
	>
		<Icon path={mdiFolderMultipleImage} width={iconSize} height={iconSize} />
	</button>
	{#if pipAvailable}
		<button
			type="button"
			class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
			title={pipWindow ? 'Close Floating Window' : 'Open Floating Window'}
			aria-label={pipWindow ? 'Close Floating Window' : 'Open Floating Window'}
			on:click={handlePipAction}
		>
			<Icon
				width={iconSize}
				height={iconSize}
				path={pipWindow ? mdiWindowMaximize : mdiWindowRestore}
			/>
		</button>
	{/if}
	<button
		type="button"
		class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
		class:text-primary={clipsViewOpen}
		title={clipsViewOpen ? 'Back to TextFeed' : 'Show Saved Clips'}
		aria-label={clipsViewOpen ? 'Back to TextFeed' : 'Show Saved Clips'}
		on:click={toggleClipsView}
	>
		<Icon path={mdiContentSaveAll} width={iconSize} height={iconSize} />
	</button>
	<button
		type="button"
		class="inline-flex items-center justify-center rounded p-1 hover:text-primary sm:mr-0.5"
		title="Open Statistics Page"
		aria-label="Open Statistics Page"
		on:click={() => window.open('/overview', '_blank')}
	>
		<Icon
			path={mdiChartBar}
			width={iconSize}
			height={iconSize}
		/>
	</button>
	
	<button
		type="button"
		class="inline-flex items-center justify-center rounded p-1 hover:text-primary md:mr-1"
		aria-label="Settings"
		aria-expanded={$settingsOpen$}
		bind:this={settingsElement}
		on:click={() => ($settingsOpen$ = !$settingsOpen$)}
	>
		<Icon
			path={mdiCog}
			width={iconSize}
			height={iconSize}
		/>
	</button>
	<Settings
		{settingsElement}
		{pipAvailable}
		bind:selectedLineIds
		bind:this={settingsComponent}
		on:applyReplacements={() => updateLineData(!!$enabledReplacements$.length)}
		on:layoutChange={executeUpdateScroll}
		on:linesRemoved={({ detail }) => rememberRemovedGSMLines(detail)}
		on:maxLinesChange={() => ($lineData$ = applyMaxLinesAndGetRemainingLineData())}
		on:savedClipsChanged={loadSavedClips}
	/>
	<Presets isQuickSwitch={true} on:layoutChange={executeUpdateScroll} />
</header>
<main
	class="flex flex-col flex-1 break-all px-4 w-full h-full overflow-auto"
	class:py-16={!$displayVertical$}
	class:pt-12={$displayVertical$}
	class:pb-8={$displayVertical$}
	class:opacity-50={$notesOpen$}
	class:selection-dragging={!!miningDrag}
	class:flex-col-reverse={$reverseLineOrder$}
	style:font-size={`${$fontSize$}px`}
	style:font-family={$onlineFont$ !== OnlineFont.OFF ? $onlineFont$ : undefined}
	style:writing-mode={$displayVertical$ ? 'vertical-rl' : 'horizontal-tb'}
	style:overflow-anchor={isAtNewest ? 'none' : undefined}
	bind:this={lineContainer}
	on:wheel|passive={handleHistoryWheel}
>
	{@html newLineCharacter}
	{#if !nativeFeedVisible && !$autoTranslateLines$ && !lineInEdit}
		<!-- The socket and transcript stay live while the overlay is hidden. -->
	{:else if clipsViewOpen}
		<h2 class="my-4 text-2xl font-semibold select-none">{describeSavedClips(savedClips, 'Saved Clip')}</h2>
		{#each clipLines as line, index (line.id)}
			<Line
				{line}
				{index}
				isLast={clipLines.length - 1 === index}
				miningSelected={miningSelectedIds.has(line.id)}
				on:miningStart={beginMiningSelection}
				on:miningToggle={toggleMiningSelection}
				on:miningClick={clickMiningRow}
				audioLineId={activeAudioLineId}
				audioIsPlaying={browserAudioPlaying}
				audioPendingLineId={pendingAudioLineId}
				on:audioToggle={handleAudioToggle}
				on:videoTrim={handleVideoTrim}
				on:deleteClip={handleDeleteClip}
				on:openClipFolder={handleOpenClipFolder}
				on:migakuMedia={({ detail }) => void runMigakuMedia([detail.lineId])}
				isClipSaved
				clipSizeBytes={clipByLine.get(line.id)?.size_bytes}
			/>
		{/each}
	{:else}
		{#if needle && (searchPending || searchFailed || (!shownSavedHistory.length && !pageLines.length))}
			<p class="text-sm opacity-75" role="status">{searchPending ? 'Searching…' : searchFailed ? 'Could not search saved history.' : 'No matching lines.'}</p>
		{/if}
		{#each shownSavedHistory as line (line.id)}
			<Line {line} index={-1} isLast={false} readOnly resizeObserver={feedObserver} />
		{/each}
		{#each mountedLines as line, offset (line.id)}
			{@const index = sourceIndices ? sourceIndices.get(line.id) ?? -1 : pageStart + offset}
			{#if index < 0}
				<Line {line} {index} isLast={false} readOnly resizeObserver={feedObserver} />
			{:else}
				<Line
					{line}
					{index}
					resizeObserver={feedObserver}
					following={isAtNewest}
					hidden={!visibleIds.has(line.id)}
					isLast={$lineData$.length - 1 === index}
					miningSelected={miningSelectedIds.has(line.id)}
					on:miningStart={beginMiningSelection}
					on:miningToggle={toggleMiningSelection}
					on:miningClick={clickMiningRow}
					audioLineId={activeAudioLineId}
					audioIsPlaying={browserAudioPlaying}
					audioPendingLineId={pendingAudioLineId}
					bind:this={lineElements[offset]}
					isSelected={selectedLineIds.includes(line.id)}
					on:selected={({ detail }) => {
						selectedLineIds = [...selectedLineIds, detail];
					}}
					on:deselected={({ detail }) => {
						selectedLineIds = selectedLineIds.filter((selectedLineId) => selectedLineId !== detail);
					}}
					on:edit={handleLineEdit}
					on:audioToggle={handleAudioToggle}
					on:videoTrim={handleVideoTrim}
					on:saveClip={handleSaveClip}
					on:deleteClip={handleDeleteClip}
					on:openClipFolder={handleOpenClipFolder}
					on:migakuMedia={({ detail }) => void runMigakuMedia([detail.lineId])}
					isSavingClip={savingClipIds.includes(line.id)}
					isClipSaved={clipByLine.has(line.id)}
					clipSizeBytes={clipByLine.get(line.id)?.size_bytes}
				/>
			{/if}
		{/each}
	{/if}
	
	
</main>

<div class="reader-footer">
{#if $migakuIntegration$ && migakuStatus}
	<aside
		class="mining-toolbar migaku-toast"
		class:migaku-toast-error={migakuStatus.tone === 'error'}
		class:migaku-toast-success={migakuStatus.tone === 'success'}
		lang="en"
		translate="no"
		data-migaku-ignore="true"
		aria-label="Migaku media status"
		aria-live="polite"
	>
		<span class="migaku-toast-message" role="status">{migakuStatus.message}</span>
		{#if migakuStatus.active}
			<button type="button" on:click={handleCancelMigakuJob}>Cancel</button>
		{:else}
			{#if migakuStatus.folderReady}
				<button type="button" on:click={handleOpenMigakuFolder}>Open folder</button>
			{/if}
			<button type="button" aria-label="Dismiss Migaku status" on:click={dismissMigakuStatus}>✕</button>
		{/if}
	</aside>
{/if}
{#if miningSelectedIds.size || miningSaving || miningError}
	<aside class="mining-toolbar" aria-label="Mining selection" aria-busy={miningSaving}>
		<span class="mining-summary" role="status">
			{#if miningSelectedIds.size}
				Create card with <a href="https://docs.gamesentenceminer.com/docs/getting-started/yomitan-anki/" target="_blank" rel="noopener noreferrer">Yomitan</a> to mine {miningSelectedIds.size} {miningSelectedIds.size === 1 ? 'line' : 'lines'}
			{:else}
				{miningSaving ? 'Saving selection…' : 'No lines selected'}
			{/if}
		</span>
		{#if miningError}<span class="mining-error" role="alert">{miningError}</span><button type="button" on:click={saveMiningSelection}>Retry</button>{/if}
		{#if $migakuIntegration$ && miningSelectedIds.size}
			<button type="button" on:click={handleMigakuSelected}>Send to Migaku</button>
		{/if}
		<button type="button" class="mining-clear" title="Clear selection (Esc)" on:click={clearMiningSelection}>Clear</button>
	</aside>
{/if}

{#if showScrollToNewest}
	<div transition:fade={{ duration: 150 }}>
		<button
			class="flex items-center gap-1 rounded-full border border-base-content/20 bg-base-100/95 py-1.5 pl-2 pr-3 text-xs shadow-lg backdrop-blur transition-colors hover:text-primary"
		on:click={() => void scrollToNewest()}
			title="Jump to newest line"
		>
			<Icon path={newestIconPath} width="1rem" height="1rem" />
			<span>{newLinesBelow > 0 ? `${newLinesBelow > 99 ? '99+' : newLinesBelow} new` : 'Newest'}</span>
		</button>
	</div>
{/if}

</div>
<!-- Small translate textbox positioned at bottom right -->
<div class="fixed bottom-2 right-2 z-30">
	<input
		type="text"
		bind:value={numberOfLinesToTranslate}
		on:keydown={(e) => e.key === 'Enter' && handleTranslate()}
		placeholder="TL"
		class="w-8 h-6 text-xs p-1 border border-gray-300 rounded text-center bg-base-100"
		title="Press Enter to translate a number of lines"
	/>
</div>

{#if audioWidgetVisible}
	<div class="fixed bottom-2 left-2 z-30 min-w-[240px] max-w-[360px] rounded-md border border-base-content/20 bg-base-100/95 px-3 py-2 shadow-lg">
		<div class="flex items-center gap-2">
			<Icon path={mdiVolumeHigh} width="1rem" height="1rem" />
			<div class="truncate text-xs" title={audioWidgetText || 'Audio playback'}>
				{audioWidgetText || 'Audio playback'}
			</div>
			<button class="ml-auto rounded border border-base-content/20 px-2 py-1 text-xs" on:click={toggleAudioWidgetPlayback}>
				{browserAudioPlaying ? 'Stop' : 'Replay'}
			</button>
		</div>
		<div class="mt-2 h-1.5 w-full rounded bg-base-300">
			<div
				class="h-full rounded bg-primary transition-[width] duration-100"
				style:width={`${audioProgressPercent}%`}
			></div>
		</div>
	</div>
{/if}

{#if $notesOpen$}
	<div
		class="bg-base-200 fixed top-0 right-0 z-[60] flex h-full w-full max-w-3xl flex-col justify-between"
		in:fly|local={{ x: 100, duration: 100, easing: quintInOut }}
	>
		<Notes />
	</div>
{/if}
<div
	id="pip-container"
	class="flex flex-col flex-1 flex flex-col break-all px-4 w-full h-full overflow-auto"
	class:flex-col-reverse={$reverseLineOrder$}
	class:hidden={!pipWindow}
	class:selection-dragging={!!miningDrag}
	style:font-size={`${$fontSize$}px`}
	style:font-family={$onlineFont$ !== OnlineFont.OFF ? $onlineFont$ : undefined}
	style:overflow-anchor={pipResumeAt === undefined ? 'none' : undefined}
	bind:this={pipContainer}
>
	{#if pipWindow}
		{#each pipLines as line, index (line.id)}
			<Line
				{line}
				{index}
				{pipWindow}
				resizeObserver={pipObserver}
				following={pipResumeAt === undefined}
				miningSelected={miningSelectedIds.has(line.id)}
				on:miningStart={beginMiningSelection}
				on:miningToggle={toggleMiningSelection}
				on:miningClick={clickMiningRow}
				isLast={pipLines.length - 1 === index}
				audioLineId={activeAudioLineId}
				audioIsPlaying={browserAudioPlaying}
				audioPendingLineId={pendingAudioLineId}
				on:audioToggle={handleAudioToggle}
				on:videoTrim={handleVideoTrim}
				on:saveClip={handleSaveClip}
				on:deleteClip={handleDeleteClip}
				on:openClipFolder={handleOpenClipFolder}
				on:migakuMedia={({ detail }) => void runMigakuMedia([detail.lineId])}
				isSavingClip={savingClipIds.includes(line.id)}
				isClipSaved={clipByLine.has(line.id)}
				clipSizeBytes={clipByLine.get(line.id)?.size_bytes}
			/>
		{/each}
	{/if}
</div>
<style>
	.reader-footer {
		position: fixed;
		z-index: 30;
		bottom: 18px;
		left: 50%;
		transform: translateX(-50%);
		display: flex;
		flex-direction: column-reverse;
		align-items: center;
		gap: 10px;
		width: max-content;
		max-width: calc(100vw - 24px);
	}
	.mining-toolbar {
		display: flex;
		align-items: center;
		gap: 10px;
		max-width: calc(100vw - 24px);
		padding: 9px 12px;
		border: 1px solid color-mix(in srgb, var(--color-primary) 25%, transparent);
		border-radius: 12px;
		background: var(--color-base-200);
		color: var(--color-base-content);
		box-shadow: 0 6px 28px rgb(0 0 0 / 18%);
		font: 12px/1.4 system-ui, sans-serif;
		writing-mode: horizontal-tb;
	}
	.mining-summary { white-space: nowrap; }
	.mining-summary a { color: color-mix(in srgb, var(--color-primary) 45%, var(--color-base-content)); text-decoration: underline; text-underline-offset: 2px; }
	.mining-toolbar button { padding: 4px 7px; border: 0; border-radius: 5px; background: transparent; color: var(--color-primary); cursor: pointer; font: inherit; }
	.mining-toolbar button:hover { background: color-mix(in srgb, var(--color-primary) 9%, transparent); }
	.mining-toolbar button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
	.mining-error { color: var(--color-error); }
	.migaku-toast-message {
		max-width: min(36em, 72vw);
		text-align: left;
		line-height: 1.45;
	}
	.migaku-toast-error { border-color: color-mix(in srgb, var(--color-error) 45%, transparent); }
	.migaku-toast-error .migaku-toast-message { color: var(--color-error); }
	.migaku-toast-success { border-color: color-mix(in srgb, var(--color-success) 45%, transparent); }
	.migaku-modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 90;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 20px;
		background: rgb(0 0 0 / 64%);
		backdrop-filter: blur(4px);
		writing-mode: horizontal-tb;
	}
	.migaku-modal {
		width: 100%;
		max-width: 500px;
		padding: 24px 26px 22px;
		border: 1px solid color-mix(in srgb, var(--color-primary) 35%, var(--color-base-content) 15%);
		border-radius: 14px;
		background: var(--color-base-100);
		color: var(--color-base-content);
		box-shadow: 0 24px 64px rgb(0 0 0 / 48%);
		font: 14px/1.55 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
		text-align: left;
	}
	.migaku-modal-header {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 8px;
		margin-bottom: 12px;
	}
	.migaku-modal-badge {
		display: inline-block;
		padding: 2px 9px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--color-primary) 18%, transparent);
		color: var(--color-primary);
		font-size: 11px;
		font-weight: 700;
		letter-spacing: 0.04em;
		text-transform: uppercase;
	}
	.migaku-modal-title {
		margin: 0;
		font-size: 19px;
		font-weight: 700;
		line-height: 1.3;
	}
	.migaku-modal-lead {
		margin: 0 0 12px;
		opacity: 0.9;
	}
	.migaku-modal-list {
		margin: 0 0 14px;
		padding-left: 18px;
		list-style: disc;
		display: flex;
		flex-direction: column;
		gap: 6px;
		opacity: 0.88;
	}
	.migaku-modal-note {
		margin: 0 0 12px;
		padding: 9px 12px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--color-base-content) 7%, transparent);
		font-size: 12.5px;
		line-height: 1.45;
		opacity: 0.86;
	}
	.migaku-modal-footnote {
		margin: 0 0 20px;
		font-size: 12.5px;
		opacity: 0.68;
	}
	.migaku-modal-actions {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding-top: 14px;
		border-top: 1px solid color-mix(in srgb, var(--color-base-content) 12%, transparent);
		flex-wrap: wrap;
	}
	.migaku-modal-actions-right {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.migaku-modal-btn {
		padding: 8px 16px;
		border-radius: 8px;
		border: 1px solid transparent;
		font: 600 13.5px/1.2 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
		cursor: pointer;
		transition: background-color 120ms ease, border-color 120ms ease, filter 120ms ease, opacity 120ms ease;
	}
	.migaku-modal-btn:focus-visible {
		outline: 2px solid var(--color-primary);
		outline-offset: 2px;
	}
	.migaku-modal-btn-primary {
		background: var(--color-primary);
		color: var(--color-primary-content);
	}
	.migaku-modal-btn-primary:hover {
		filter: brightness(1.08);
	}
	.migaku-modal-btn-secondary {
		background: var(--color-base-200);
		border-color: color-mix(in srgb, var(--color-base-content) 18%, transparent);
		color: var(--color-base-content);
	}
	.migaku-modal-btn-secondary:hover {
		background: var(--color-base-300);
	}
	.migaku-modal-btn-never {
		padding-left: 8px;
		padding-right: 8px;
		background: transparent;
		color: var(--color-base-content);
		opacity: 0.65;
		font-weight: 500;
	}
	.migaku-modal-btn-never:hover {
		opacity: 1;
		background: color-mix(in srgb, var(--color-base-content) 8%, transparent);
	}
	/* Neutralize Migaku's ruby/token wrapper CSS if Migaku parses English UI copy,
	   without overriding block/list-item layout on headings, paragraphs, or list items. */
	:global(.migaku-modal span.migaku-token),
	:global(.migaku-modal span.migaku-fragment),
	:global(.migaku-modal span.migaku-surface),
	:global(.migaku-modal :is(h2, p, li, span, strong, button) div.migaku-sentence),
	:global(.migaku-toast span.migaku-token),
	:global(.migaku-toast span.migaku-fragment),
	:global(.migaku-toast span.migaku-surface),
	:global(.migaku-toast :is(span, button) div.migaku-sentence) {
		display: inline !important;
		text-align: inherit !important;
		vertical-align: baseline !important;
		line-height: inherit !important;
		margin: 0 !important;
		padding: 0 !important;
	}
	:global(.migaku-modal span.migaku-spacer),
	:global(.migaku-toast span.migaku-spacer) {
		display: none !important;
	}
	:global(.selection-dragging .line-body) { user-select: none; }
	@media (max-width: 640px) {
		.reader-footer { bottom: 10px; }
		.mining-toolbar { gap: 7px; flex-wrap: wrap; }
	}
</style>
