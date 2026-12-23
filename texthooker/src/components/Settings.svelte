<script lang="ts">
	import {
		mdiAlert,
		mdiClose,
		mdiDatabaseSync,
		mdiPickaxe,
		mdiDelete,
		mdiHelpCircle,
		mdiTimerCancel,
		mdiTimerEdit,
		mdiWeatherNight,
		mdiWhiteBalanceSunny,
		mdiTranslate
	} from '@mdi/js';
	import { createEventDispatcher, tick } from 'svelte';
	import {
		actionHistory$,
		adjustTimerOnAfk$,
		afkTimer$,
		alwaysScrollToNewest$,
		allowNewLineDuringPause$,
		allowPasteDuringPause$,
		autoStartTimerDuringPause$,
		autoStartTimerDuringPausePaste$,
		blockCopyOnPage$,
		blurStats$,
		characterMilestone$,
		continuousReconnect$,
		customCSS$,
		customCSSUrl$,
		remoteCSS$,
		dialogOpen$,
		displayVertical$,
		enableAfkBlur$,
		enableAfkBlurRestart$,
		enableExternalClipboardMonitor$,
		enableLineAnimation$,
		enablePaste$,
		filterNonCJKLines$,
		flashOnMissedLine$,
		fontSize$,
		lastSettingPreset$,
		lineData$,
		maxLines$,
		maxPipLines$,
		mergeEqualLineStarts$,
		milestoneLines$,
		newLine$,
		onlineFont$,
		openDialog$,
		persistActionHistory$,
		persistLines$,
		persistNotes$,
		persistStats$,
		preserveWhitespace$,
		preventGlobalDuplicate$,
		preventLastDuplicate$,
		reconnectSecondarySocket$,
		reconnectSocket$,
		removeAllWhitespace$,
		resetAllData,
		reverseLineOrder$,
		secondaryWebsocketUrl$,
		settingPresets$,
		showCharacterCount$,
		showConnectionErrors$,
		showLineCount$,
		showPresetQuickSwitch$,
		showSpeed$,
		showSpinner$,
		showTimer$,
		skipResetConfirmations$,
		syncTextFeedPauseWithGSMStats$,
		theme$,
		timeValue$,
		userNotes$,
		websocketUrl$,
		windowTitle$,
		autoTranslateLines$,
		blurAutoTranslatedLines$,
		showScreenshotButton$,
		showTranslateButton$,
		showAudioButton$,
		trimAudioWithVAD$,
		showTrimVideoButton$,
		showSaveClipButton$,
		trimVideoWithVAD$,
		showMenuButton$,
		showExpiredIcon$,
		migakuIntegration$,
		unblurTLTimer$,
		settingsOpen$,
	} from '../stores/stores';
	import {
		LineType,
		OnlineFont,
		Theme,
		type DialogResult,
		type ExportedData,
		type ExportedSettings,
		type LineItem,
		type SavedClip,
		type SettingPreset,
	} from '../types';
	import { deduplicateLineData } from '../session-sync';
	import { clickOutside } from '../use-click-outside';
	import { applyCustomCSS, dummyFn, getErrorMessage, timeStringToSeconds } from '../util';
	import Icon from './Icon.svelte';
	import Presets from './Presets.svelte';
	import ReplacementSettings from './ReplacementSettings.svelte';
	import { describeSavedClips, fetchSavedClips, getGSMEndpoint, trashSavedClips } from '../gsm';

	export let selectedLineIds: string[];
	export let settingsElement: HTMLElement | SVGElement;
	export let pipAvailable: boolean;

	export async function handleReset(linesOnly: boolean) {
		if (!$skipResetConfirmations$) {
			const { canceled } = await new Promise<DialogResult>((resolve) => {
				$openDialog$ = {
					icon: mdiHelpCircle,
					message: linesOnly
						? 'All displayed and stored Lines will be cleared'
						: 'Clear stored Lines + set Timer to 00:00:00',
					callback: resolve,
				};
			});

			if (canceled) {
				return;
			}
		}

		const removedLines = $lineData$;
		$lineData$ = [];
		selectedLineIds = [];
		lineData$.clearStoredValue();
		dispatch('linesRemoved', removedLines);

		if (!linesOnly) {
			$timeValue$ = 0;
		}
	}

	function notify(message: string, isError = true) {
		return new Promise<DialogResult>((resolve) => {
			$openDialog$ = isError
				? { icon: mdiClose, type: 'error', message, showCancel: false, callback: resolve }
				: { icon: mdiHelpCircle, message, showCancel: false, callback: resolve };
		});
	}

	async function trashClips(clips: SavedClip[]) {
		try {
			await trashSavedClips(clips);
		} catch (error) {
			await notify(`Could not move every clip to the trash: ${getErrorMessage(error)}`);
		} finally {
			dispatch('savedClipsChanged');
		}
	}

	async function handleResetAllData() {
		// GSM may not be running; the rest of the reset doesn't need it.
		const clips = await fetchSavedClips().catch(() => []);
		const removedLines = $lineData$;
		const clipsNote = clips.length ? `, and ${describeSavedClips(clips)} will be moved to the trash` : '';
		if (!(await resetAllData(clipsNote))) {
			return;
		}
		if (removedLines.length) {
			dispatch('linesRemoved', removedLines);
		}
		if (clips.length) {
			await trashClips(clips);
		}
	}

	// Saved clips are files on disk, so resetting them always asks first.
	async function handleResetSavedClips() {
		let clips: SavedClip[];
		try {
			clips = await fetchSavedClips();
		} catch (error) {
			return notify(`Could not load the saved clips: ${getErrorMessage(error)}`);
		}
		if (!clips.length) {
			return notify('There are no saved clips.', false);
		}
		const { canceled } = await new Promise<DialogResult>((resolve) => {
			$openDialog$ = {
				icon: mdiHelpCircle,
				message: `${describeSavedClips(clips)} will be moved to the trash.`,
				callback: resolve,
			};
		});
		if (!canceled) {
			await trashClips(clips);
		}
	}

	const dispatch = createEventDispatcher<{
		layoutChange: void;
		linesRemoved: LineItem[];
		maxLinesChange: void;
		savedClipsChanged: void;
	}>();
	const onlineFonts = [
		OnlineFont.OFF,
		OnlineFont.NOTO,
		OnlineFont.KLEE,
		OnlineFont.SHIPPORI,
		OnlineFont.ACKAISYO,
		OnlineFont.CINECAPTION226,
	];

	let dataFileInput: HTMLInputElement;
	let settingsFileInput: HTMLInputElement;
	let presetFileInput: HTMLInputElement;
	let presetComponent: Presets;
	let clipboardMutationObserver: MutationObserver | undefined;

	$: websocketUrl = $websocketUrl$;

	$: secondaryWebsocketUrl = "";

	$: document.body.dataset.theme = $theme$;

	$: updateExternalClipboardMonitor($enableExternalClipboardMonitor$);

	$: loadCustomCSSUrl($customCSSUrl$);

	$: applyCustomCSS(document, $customCSS$, $remoteCSS$);

	$: getWebsocketPort().then((port) => {
		// If Protocol is https, do not replace, let them do whatever
		if (window.location.protocol === 'https:') {
			return;
		}
		const hostname = window.location.hostname;
			if (port && $websocketUrl$ !== `ws://${hostname}:${port}/ws/texthooker`) {
				$websocketUrl$ = `ws://${hostname}:${port}/ws/texthooker`;
			}
		});

	function handleSecondaryWebsocketChange(event: Event) {
		const target = event.target as HTMLInputElement;

		target.setCustomValidity('');

		if (secondaryWebsocketUrl === websocketUrl) {
			target.setCustomValidity('Duplicate Websocket');
			secondaryWebsocketUrl = '';
			$secondaryWebsocketUrl$ = '';
		} else {
			$secondaryWebsocketUrl$ = target.value;
		}

		target.reportValidity();
	}

	function updateExternalClipboardMonitor(enableExternalClipboardMonitor: boolean) {
		if (enableExternalClipboardMonitor && !clipboardMutationObserver) {
			tick().then(() => {
				clipboardMutationObserver = new MutationObserver(clipboardMutationObserverCallback);
				clipboardMutationObserver.observe(document.body, { childList: true });
			});
		} else if (!enableExternalClipboardMonitor && clipboardMutationObserver) {
			clipboardMutationObserver.disconnect();
			clipboardMutationObserver = undefined;
		}
	}

	function clipboardMutationObserverCallback(mutations: MutationRecord[]) {
		for (let index = 0, { length } = mutations; index < length; index += 1) {
			const { addedNodes } = mutations[index];

			for (let index2 = 0, { length: length2 } = addedNodes; index2 < length2; index2 += 1) {
				const addedNode = addedNodes[index] as HTMLElement;

				if (addedNode?.tagName === 'P') {
					newLine$.next([addedNode.textContent, LineType.EXTERNAL, '']);
					addedNode.remove();
				}
			}
		}
	}

	function handleSettingsClick(event: MouseEvent) {
		const target = event.target as any;

		if (
			!$showSpinner$ &&
			!(target instanceof Node && settingsElement?.contains(target)) &&
			target !== dataFileInput &&
			target !== settingsFileInput &&
			target !== presetFileInput &&
			!$dialogOpen$
		) {
			$settingsOpen$ = false;
		}
	}

	async function handleSetTimer() {
		const { canceled, data } = await new Promise<DialogResult<string>>((resolve) => {
			$openDialog$ = {
				icon: mdiHelpCircle,
				askForData: 'text',
				dataValue: '00:00:00',
				message: 'New Time',
				callback: resolve,
			};
		});

		if (canceled) {
			return;
		}

		if (!/^[\d]{1,}:[\d]{1,2}:[\d]{1,2}$/.test(data)) {
			return new Promise<DialogResult<string>>((resolve) => {
				$openDialog$ = {
					icon: mdiClose,
					type: 'error',
					message: 'Invalid Time value (x:xx:xx)',
					showCancel: false,
					callback: resolve,
				};
			});
		}

		$timeValue$ = timeStringToSeconds(data);
	}

	async function handleResetTimer() {
		if (!$skipResetConfirmations$) {
			const { canceled } = await new Promise<DialogResult>((resolve) => {
				$openDialog$ = {
					icon: mdiHelpCircle,
					message: 'Timer will be set to 00:00:00',
					callback: resolve,
				};
			});

			if (canceled) {
				return;
			}
		}

		$timeValue$ = 0;
	}

	async function handleExportImportData(event: MouseEvent) {
		if (event.altKey) {
			await handleImport(dataFileInput, 'Existing Data will be overwritten');
		} else {
			handleExport<ExportedData>('texthooker-ui_data.json', {
				'bannou-texthooker-timeValue': $timeValue$,
				'bannou-texthooker-userNotes': $userNotes$,
				'bannou-texthooker-lineData': $lineData$,
				'bannou-texthooker-actionHistory': $actionHistory$,
			});
		}
	}

	async function handleExportImportSettings(event: MouseEvent) {
		if (event.altKey) {
			await handleImport(settingsFileInput, 'Presets, Settings etc. will be overwritten');
		} else {
			handleExport<ExportedSettings>('texthooker-ui_settings.json', {
				currentSettings: presetComponent.getCurrentSettings(),
				settingPresets: $settingPresets$,
				lastSettingsPreset: $lastSettingPreset$,
			});
		}
	}

	async function handleExportImportPreset(event: MouseEvent) {
		if (event.altKey) {
			await handleImport(presetFileInput, 'Preset will be overwritten or otherwise added');
		} else if ($lastSettingPreset$) {
			const existingEntry = $settingPresets$.find((entry) => entry.name === $lastSettingPreset$);

			if (existingEntry) {
				handleExport<SettingPreset>('texthooker-ui_preset.json', {
					name: existingEntry.name,
					settings: existingEntry.settings,
				});
			}
		}
	}

	async function handleDataFileChange() {
		const data = await loadFile<ExportedData>(dataFileInput).catch(({ message }) => {
			$openDialog$ = {
				type: 'error',
				message,
				showCancel: false,
			};
		});

		if (data) {
			const entries = Object.entries(data);

			for (let index = 0, { length } = entries; index < length; index += 1) {
				const [key, value] = entries[index];

				switch (key) {
					case 'bannou-texthooker-timeValue':
						$timeValue$ = value;
						break;
					case 'bannou-texthooker-userNotes':
						$userNotes$ = value;
						break;
					case 'bannou-texthooker-lineData':
						$lineData$ = deduplicateLineData(value);
						break;
					case 'bannou-texthooker-actionHistory':
						$actionHistory$ = value;
						break;
					default:
						break;
				}
			}
		}

		dataFileInput.value = '';
	}

	async function handleSettingsFileChange() {
		const data = await loadFile<ExportedSettings>(settingsFileInput).catch(({ message }) => {
			$openDialog$ = {
				type: 'error',
				message,
				showCancel: false,
			};
		});

		if (data) {
			$settingPresets$ = data.settingPresets || [];
			$lastSettingPreset$ = data.lastSettingsPreset || '';

			if (data.currentSettings) {
				presetComponent.updateSettingsWithPreset({ name: '', settings: data.currentSettings }, false);
			}
		}

		settingsFileInput.value = '';
	}

	async function handlePresetFileChange() {
		const data = await loadFile<SettingPreset>(presetFileInput).catch(({ message }) => {
			$openDialog$ = {
				type: 'error',
				message,
				showCancel: false,
			};
		});

		if (data && data.name && data.settings) {
			const presetIndex = $settingPresets$.findIndex((entry) => entry.name === data.name);

			if (presetIndex > -1) {
				$settingPresets$[presetIndex] = data;
				$settingPresets$ = [...$settingPresets$];
			} else {
				$settingPresets$ = [...$settingPresets$, data];
			}

			$lastSettingPreset$ = data.name;
			presetComponent.updateSettingsWithPreset(data);
		}

		presetFileInput.value = '';
	}

	async function handlePersistenceChange(settingEnabled: boolean, message: String, storageKey: string) {
		if (settingEnabled) {
			return;
		}

		const { canceled } = await new Promise<DialogResult>((resolve) => {
			$openDialog$ = {
				icon: mdiHelpCircle,
				message,
				callback: resolve,
			};
		});

		if (!canceled) {
			window.localStorage.removeItem(storageKey);
		}
	}

	async function handlePauseSyncChange() {
		if (!$syncTextFeedPauseWithGSMStats$) {
			return;
		}

		const { canceled } = await new Promise<DialogResult>((resolve) => {
			$openDialog$ = {
				icon: mdiAlert,
				type: 'warning',
				message:
					'Only enable this if you understand the consequences. The TextFeed play/pause control will also pause or resume GSM text intake and stats collection. Lines missed while GSM collection is paused cannot be recovered.',
				callback: resolve,
			};
		});

		if (canceled) {
			$syncTextFeedPauseWithGSMStats$ = false;
		}
	}

	function handleCharacterMilestoneBlur(event: FocusEvent) {
		const target = event.target as HTMLInputElement;
		const value = Number.parseInt(target.value || '0');

		if (!value || value < 2) {
			$characterMilestone$ = 0;
		} else {
			$characterMilestone$ = value;
		}

		if ($characterMilestone$ === 0) {
			$milestoneLines$ = new Map<string, string>();
		}

		target.value = `${$characterMilestone$}`;
	}

	function handlePreventLastDuplicateBlur(event: FocusEvent) {
		const target = event.target as HTMLInputElement;
		const value = Number.parseInt(target.value || '0');
		const wasChange = value !== $preventLastDuplicate$;

		if (!value || value < 0) {
			$preventLastDuplicate$ = 0;
		} else {
			$preventLastDuplicate$ = value;
		}

		target.value = `${$preventLastDuplicate$}`;

		if (wasChange) {
			handlePreventLastDuplicateChange();
		}
	}

	async function handlePreventLastDuplicateChange() {
		if (!$preventLastDuplicate$ || $lineData$.length < 2) {
			return;
		}

		const { canceled } = await new Promise<DialogResult>((resolve) => {
			$openDialog$ = {
				icon: mdiHelpCircle,
				message: 'Apply to current lines',
				callback: resolve,
			};
		});

		if (canceled) {
			return;
		}

		const nonDuplicateLines: LineItem[] = [];
		const nonDuplicateLineText = new Set<string>();
		const removedIds = new Set<string>();
		const lines = $lineData$.splice(-($preventLastDuplicate$ + 1));

		for (let index = 0, { length } = lines; index < length; index += 1) {
			const line = lines[index];

			if (nonDuplicateLineText.has(line.text)) {
				removedIds.add(line.id);
			} else {
				nonDuplicateLines.push(line);
				nonDuplicateLineText.add(line.text);
			}
		}

		$lineData$ = [...$lineData$, ...nonDuplicateLines];
		selectedLineIds = selectedLineIds.filter((selectedLineId) => !removedIds.has(selectedLineId));
	}

	function handleMaxLinesBlur(event: FocusEvent) {
		const target = event.target as HTMLInputElement;
		const value = Number.parseInt(target.value || '0');
		const wasChange = value !== $maxLines$;

		if (!value || value < 0) {
			$maxLines$ = 1000;
		} else {
			$maxLines$ = value;
		}

		target.value = `${$maxLines$}`;

		if (wasChange) {
			handleMaxLinesChange();
		}
	}

	function handleMaxPipLinesBlur(event: FocusEvent) {
		const target = event.target as HTMLInputElement;
		const value = Number.parseInt(target.value || '0');

		if (!value || value < 0) {
			$maxPipLines$ = 1;
		} else {
			$maxPipLines$ = value;
		}

		target.value = `${$maxPipLines$}`;
	}

	async function handleMaxLinesChange() {
		const lineDiff = $lineData$.length - $maxLines$;

		if (!$maxLines$ || lineDiff < 1) {
			return;
		}

		const { canceled } = await new Promise<DialogResult>((resolve) => {
			$openDialog$ = {
				icon: mdiHelpCircle,
				message: `This will remove the first ${lineDiff} line(s)`,
				callback: resolve,
			};
		});

		if (canceled) {
			$maxLines$ = 0;
		} else {
			dispatch('maxLinesChange');
		}
	}

	async function handlePreventGlobalDuplicateChange() {
		if (!$preventGlobalDuplicate$ || $lineData$.length < 2) {
			return;
		}

		const { canceled } = await new Promise<DialogResult>((resolve) => {
			$openDialog$ = {
				icon: mdiHelpCircle,
				message: 'Apply to current lines',
				callback: resolve,
			};
		});

		if (!canceled) {
			const uniqueLines = new Set<string>();
			const removedLineIds = new Set<string>();

			$lineData$ = $lineData$.filter((line) => {
				if (uniqueLines.has(line.text)) {
					removedLineIds.add(line.id);
					return false;
				}

				uniqueLines.add(line.text);
				return true;
			});
			selectedLineIds = selectedLineIds.filter((selectedLineId) => !removedLineIds.has(selectedLineId));
		}
	}

	async function handleRemoveAllWhiteSpaceChange() {
		if ($removeAllWhitespace$) {
			const { canceled } = await new Promise<DialogResult>((resolve) => {
				$openDialog$ = {
					icon: mdiHelpCircle,
					message: 'Apply to current Lines',
					callback: resolve,
				};
			});

			if (!canceled) {
				$lineData$ = $lineData$.map((oldLine) => {
					oldLine.text = oldLine.text.replace(/\s/g, '').trim();
					return oldLine;
				});
			}
		}
	}

	function handleCustomCSSBlur(event: FocusEvent) {
		$customCSS$ = (event.target as HTMLTextAreaElement).value;
	}

	function loadCustomCSSUrl(url: string) {
		if (!url) {
			$remoteCSS$ = '';
			return;
		}

		fetch(url, { cache: 'no-cache' })
			.then((response) => response.text())
			.then((css) => ($remoteCSS$ = css))
			.catch((error) => console.warn('Failed to load Custom CSS URL', error));
	}

	async function handleImport(fileInput: HTMLInputElement, message: string) {
		if (!$skipResetConfirmations$) {
			const { canceled } = await new Promise<DialogResult>((resolve) => {
				$openDialog$ = {
					icon: mdiHelpCircle,
					message,
					callback: resolve,
				};
			});

			if (canceled) {
				return;
			}
		}

		fileInput.click();
	}

	function handleExport<T>(fileName: string, exportData: T) {
		const a = document.createElement('a');

		a.href = URL.createObjectURL(new Blob([JSON.stringify(exportData)], { type: `application/json` }));
		a.rel = 'noopener';
		a.download = fileName;

		setTimeout(() => {
			URL.revokeObjectURL(a.href);
		}, 1e4);

		setTimeout(() => {
			a.click();
		});
	}

	function loadFile<T>(inputElement: HTMLInputElement) {
		return new Promise<T | void>((resolve, reject) => {
			const file = inputElement.files?.[0];
			const fileReader = new FileReader();

			if (!file) {
				return resolve();
			}

			if (!file.name.endsWith('.json')) {
				$openDialog$ = {
					type: 'error',
					message: `Expected json File`,
					showCancel: false,
				};

				inputElement.value = '';
				return resolve();
			}

			fileReader.addEventListener('loadend', (event) => {
				try {
					const data = JSON.parse(String(event.target?.result ?? ''));

					resolve(data);
				} catch (error) {
					reject(new Error('Error parsing File'));
				}
			});
			fileReader.addEventListener('error', () => reject(new Error('Failed to read File')));
			fileReader.readAsText(file, 'utf-8');
		});
	}

	async function getWebsocketPort() {
		try {
			const response = await fetch(getGSMEndpoint('/get_websocket_port'));
			if (!response.ok) {
				throw new Error('Failed to fetch websocket port');
			}
			const data = await response.json();
			return data.port;
		} catch (error) {
			console.error('Error fetching websocket port:', error);
			return null;
		}
	}
</script>

<svelte:head>
	<title>{$windowTitle$ || 'GSM TextFeed'}</title>
</svelte:head>

{#if $settingsOpen$}
	<input class="hidden" type="file" bind:this={dataFileInput} on:change={handleDataFileChange} />
	<input class="hidden" type="file" bind:this={settingsFileInput} on:change={handleSettingsFileChange} />
	<input class="hidden" type="file" bind:this={presetFileInput} on:change={handlePresetFileChange} />
	<div
		class="flex flex-col max-[800px]:w-[90vw] min-[800px]:grid grid-cols-[max-content,auto,max-content,auto] gap-3 absolute overflow-auto h-[90vh] top-11 z-50 py-4 pr-8 pl-4 border bg-base-200 overscroll-contain"
		use:clickOutside={handleSettingsClick}
	>
		<div class="mb-2" style="grid-column: 1/5;">
			<div class="flex text-sm gap-x-5 min-[600px]:justify-between max-[600px]:flex-wrap max-[600px]:gap-y-5">
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={handleSetTimer}
					on:keyup={dummyFn}
				>
					<Icon path={mdiTimerEdit} />
					<span class="label-text">Set TextFeed Timer</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={handleResetTimer}
					on:keyup={dummyFn}
				>
					<Icon path={mdiTimerCancel} />
					<span class="label-text">Reset TextFeed Timer</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={() => handleReset(true)}
					on:keyup={dummyFn}
				>
					<Icon path={mdiDelete} />
					<span class="label-text">Reset Lines</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={handleResetSavedClips}
					on:keyup={dummyFn}
					title="Move every saved clip to the trash"
				>
					<Icon path={mdiDelete} />
					<span class="label-text">Reset Saved Clips</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={() => handleReset(false)}
					on:keyup={dummyFn}
				>
					<Icon path={mdiDelete} />
					<span class="label-text">Reset Data</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={handleResetAllData}
					on:keyup={dummyFn}
				>
					<Icon path={mdiDelete} />
					<span class="label-text">Reset All</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={handleExportImportData}
					on:keyup={dummyFn}
				>
					<Icon path={mdiDatabaseSync} />
					<span class="label-text">Ex-/Import Data</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={handleExportImportSettings}
					on:keyup={dummyFn}
				>
					<Icon path={mdiDatabaseSync} />
					<span class="label-text">Ex-/Import Settings</span>
				</div>
				<div
					role="button"
					class="flex flex-col items-center hover:text-primary"
					on:click={() => ($theme$ = $theme$ === Theme.BUSINESS ? Theme.GARDEN : Theme.BUSINESS)}
					on:keyup={dummyFn}
				>
					<label class="swap swap-rotate">
						<input
							type="checkbox"
							checked={$theme$ === Theme.BUSINESS}
							on:change={() => ($theme$ = $theme$ === Theme.BUSINESS ? Theme.GARDEN : Theme.BUSINESS)}
						/>
						<Icon class="swap-on" path={mdiWeatherNight} />
						<Icon class="swap-off" path={mdiWhiteBalanceSunny} />
					</label>
					<span class="label-text">Theme</span>
				</div>
			</div>
		</div>
		<details role="button" class="col-span-4 mb-2">
			<summary>Links</summary>
			<ul>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/Renji-XD/texthooker-ui" target="_blank" rel="noreferrer">
						texthooker-ui Repository
					</a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/Artikash/Textractor" target="_blank" rel="noreferrer">Textractor</a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/kuroahna/textractor_websocket" target="_blank" rel="noreferrer">
						textractor-websocket Extension
					</a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/KamWithK/TextractorSender" target="_blank" rel="noreferrer">
						TextractorSender Extension
					</a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/kuroahna/mpv_websocket" target="_blank" rel="noreferrer">
						mpv_websocket Plugin
					</a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/0xDC00/agent" target="_blank" rel="noreferrer"> Agent </a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/kmltml/clipboard-inserter" target="_blank" rel="noreferrer">
						Clipboard Inserter
					</a>
				</li>
				<li class="my-0.5 hover:text-primary">
					<a href="https://github.com/laplus-sadness/lap-clipboard-inserter" target="_blank" rel="noreferrer">
						lap-clipboard-inserter
					</a>
				</li>
			</ul>
		</details>
		<Presets
			on:layoutChange
			on:exportImportPreset={({ detail }) => handleExportImportPreset(detail)}
			bind:this={presetComponent}
		/>
		<ReplacementSettings on:applyReplacements />
		<span class="label-text col-span-2">Window Title</span>
		<input class="input input-bordered h-8 col-span-2" bind:value={$windowTitle$} />
		<span class="label-text col-span-2">Primary Websocket</span>
		<input
			class="input input-bordered h-8 col-span-2"
			bind:value={websocketUrl}
			on:change={() => ($websocketUrl$ = websocketUrl)}
		/>
		<!-- <span class="label-text col-span-2">Secondary Websocket</span>
		<input
			class="input input-bordered h-8 col-span-2"
			bind:value={secondaryWebsocketUrl}
			on:change={handleSecondaryWebsocketChange}
		/> -->
		<span class="label-text col-span-2">Font Size</span>
		<input
			type="number"
			class="input input-bordered h-8 col-span-2"
			min="1"
			bind:value={$fontSize$}
			on:blur={() => {
				if (!$fontSize$ || $fontSize$ < 1) {
					$fontSize$ = 24;
				}
			}}
		/>
		<span class="label-text col-span-2">Character Milestone</span>
		<input
			type="number"
			class="input input-bordered h-8 col-span-2"
			min="0"
			value={$characterMilestone$}
			on:blur={handleCharacterMilestoneBlur}
		/>
		<span class="label-text mr-4 col-span-2">Online Font</span>
		<select class="select col-span-2" bind:value={$onlineFont$}>
			{#each onlineFonts as font (font)}
				<option value={font}>
					{font}
				</option>
			{/each}
		</select>
		<span class="label-text col-span-2">Prevent Last Line Duplicate</span>
		<input
			type="number"
			class="input input-bordered h-8 col-span-2"
			min="0"
			value={$preventLastDuplicate$}
			on:blur={handlePreventLastDuplicateBlur}
		/>
		<span class="label-text col-span-2">Max lines</span>
		<input
			type="number"
			class="input input-bordered h-8 mb-2 col-span-2"
			min="0"
			value={$maxLines$}
			on:blur={handleMaxLinesBlur}
		/>
		{#if pipAvailable}
			<span class="label-text col-span-2">Max lines (floating window)</span>
			<input
				type="number"
				class="input input-bordered h-8 mb-2 col-span-2"
				min="0"
				value={$maxPipLines$}
				on:blur={handleMaxPipLinesBlur}
			/>
		{/if}
		<span class="label-text col-span-2">AFK Timer (s)</span>
		<input
			type="number"
			class="input input-bordered h-8 mb-2 col-span-2"
			min="0"
			bind:value={$afkTimer$}
			on:blur={() => {
				if ($afkTimer$ === null || $afkTimer$ < 0) {
					$afkTimer$ = 0;
				}
			}}
		/>
		<span class="label-text">Adjust Timer after AFK</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$adjustTimerOnAfk$} />
		<span class="label-text">Enable external Clipboard Monitor</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$enableExternalClipboardMonitor$} />
		<span class="label-text">Show Preset Quick Switch</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$showPresetQuickSwitch$} />
		<span class="label-text">Skip Reset Confirmations</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$skipResetConfirmations$} />
		<span class="label-text">Store TextFeed stats persistently</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$persistStats$}
			on:change={() =>
				handlePersistenceChange($persistStats$, 'Clear stored TextFeed stats', 'bannou-texthooker-timeValue')}
		/>
		<span class="label-text">Store Notes persistently</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$persistNotes$}
			on:change={() =>
				handlePersistenceChange($persistNotes$, 'Clear stored notes', 'bannou-texthooker-userNotes')}
		/>
		<span class="label-text">Store Lines persistently</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$persistLines$}
			on:change={() =>
				handlePersistenceChange($persistLines$, 'Clear stored lines', 'bannou-texthooker-lineData')}
		/>
		<span class="label-text">Store Action History persistently</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$persistActionHistory$}
			on:change={() =>
				handlePersistenceChange(
					$persistActionHistory$,
					'Clear action history',
					'bannou-texthooker-actionHistory',
				)}
		/>
		<span class="label-text">Enable Paste</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$enablePaste$} />
		<span class="label-text">Block Copy from Page</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$blockCopyOnPage$} />
		<span class="label-text">Allow Paste during Pause</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$allowPasteDuringPause$} />
		<span class="label-text">Allow new Line during Pause</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$allowNewLineDuringPause$} />
		<span class="label-text">Autostart Timer by Paste during Pause</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$autoStartTimerDuringPausePaste$} />
		<span class="label-text">Autostart Timer by Line during Pause</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$autoStartTimerDuringPause$} />
		<span class="label-text">Prevent Global Duplicate</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$preventGlobalDuplicate$}
			on:change={handlePreventGlobalDuplicateChange}
		/>
		<span class="label-text">Merge equal Line Starts</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$mergeEqualLineStarts$} />
		<span class="label-text">Filter lines without jp content</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$filterNonCJKLines$} />
		<span class="label-text">Flash on missed Line</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$flashOnMissedLine$} />
		<span class="label-text">Display Text vertically</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$displayVertical$}
			on:change={() => dispatch('layoutChange')}
		/>
		<span class="label-text">Reverse Line Order</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$reverseLineOrder$}
			on:change={() => dispatch('layoutChange')}
		/>
		<span class="label-text">Always scroll to newest line</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$alwaysScrollToNewest$} />
		<span class="label-text">Preserve Whitespace</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$preserveWhitespace$} />
		<span class="label-text">Remove all Whitespace</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$removeAllWhitespace$}
			on:change={handleRemoveAllWhiteSpaceChange}
		/>
		<span class="label-text">Show TextFeed Timer</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$showTimer$} />
		<span class="label-text">Show TextFeed CPH</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$showSpeed$} />
		<span class="label-text">Show TextFeed Character Count</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$showCharacterCount$} />
		<span class="label-text">Show TextFeed Line Count</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$showLineCount$} />
		<span class="label-text">Blur TextFeed Stats</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$blurStats$} />
		<span class="label-text">Enable Line Animation</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$enableLineAnimation$} />
		<span class="label-text">Enable AFK Blur</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$enableAfkBlur$} />
		<span class="label-text">Restart Timer after AFK Blur</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$enableAfkBlurRestart$} />
		<span class="label-text">Continuous Reconnect</span>
		<input
			type="checkbox"
			class="checkbox checkbox-primary ml-2"
			bind:checked={$continuousReconnect$}
			on:change={() => {
				reconnectSocket$.next();
				reconnectSecondarySocket$.next();
			}}
		/>
		<span class="label-text">Show Connection Errors</span>
		<input type="checkbox" class="checkbox checkbox-primary ml-2" bind:checked={$showConnectionErrors$} />

		<div class="col-span-4 flex items-center gap-2 mt-6 mb-2">
			<Icon path={mdiPickaxe} class="text-primary w-6 h-6" />
			<h2 class="text-lg font-bold tracking-wide">GSM Specific Settings</h2>
		</div>
		<div class="col-span-4 mb-4">
			<div class="h-1 w-full bg-gradient-to-r from-primary to-secondary rounded"></div>
		</div>

		<!-- Stats Collection Subsection -->
		<div class="col-span-4 mt-2 mb-1 flex items-center gap-2">
			<Icon path={mdiDatabaseSync} class="text-secondary w-5 h-5" />
			<h3 class="font-semibold text-base tracking-wide">Stats Collection</h3>
		</div>
		<div class="col-span-4 grid grid-cols-4 gap-x-2 gap-y-1 mb-2">
			<span class="label-text col-span-2">Sync TextFeed play/pause with GSM stats collection</span>
			<input
				type="checkbox"
				class="checkbox checkbox-primary ml-2 col-span-2"
				bind:checked={$syncTextFeedPauseWithGSMStats$}
				on:change={handlePauseSyncChange}
			/>
		</div>

		<!-- Auto Translate Subsection -->
		<div class="col-span-4 mt-2 mb-1 flex items-center gap-2">
			<Icon path={mdiTranslate} class="text-secondary w-5 h-5" />
			<h3 class="font-semibold text-base tracking-wide">Auto Translate</h3>
		</div>
		<div class="col-span-4 grid grid-cols-4 gap-x-2 gap-y-1 mb-2">
			<span class="label-text col-span-2">Auto Translate Lines:</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$autoTranslateLines$} />
			<span class="label-text col-span-2">Blur Auto Translated Lines:</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$blurAutoTranslatedLines$} />
			<span class="label-text col-span-2">Unblur Translation Timer (s):</span>
			<input
				type="number"
				class="input input-bordered h-8 col-span-2 ml-2"
				min="0"
				bind:value={$unblurTLTimer$}
				on:blur={() => {
					if ($unblurTLTimer$ === null || $unblurTLTimer$ < 0) {
						$unblurTLTimer$ = 0;
					}
				}}
			/>
		</div>

		<div class="col-span-4 mt-2 mb-1">
			<h3 class="font-semibold text-base tracking-wide">Audio &amp; Video</h3>
		</div>
		<div class="col-span-4 grid grid-cols-4 gap-x-2 gap-y-1 mb-2">
			<span class="label-text col-span-2">Trim Audio With VAD</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$trimAudioWithVAD$} />
			<span class="label-text col-span-2">Trim Video With VAD</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$trimVideoWithVAD$} />
		</div>

		<div class="col-span-4 mt-2 mb-1">
			<h3 class="font-semibold text-base tracking-wide">Migaku</h3>
		</div>
		<div class="col-span-4 grid grid-cols-4 gap-x-2 gap-y-1 mb-2">
			<label
				class="label-text col-span-2"
				for="migaku-integration"
				title="Capture screenshot and voiced sentence audio when you click Migaku's Send to Card Creator button, and show manual Send to Migaku actions. On Windows, auto-paste briefly uses the clipboard and automatically restores your previous clipboard afterward."
			>
				Migaku Card Creator integration
			</label>
			<input
				id="migaku-integration"
				type="checkbox"
				class="checkbox checkbox-primary ml-2 col-span-2"
				bind:checked={$migakuIntegration$}
			/>
		</div>

		<div class="col-span-4 mt-6 mb-2 flex items-center gap-2">
			<Icon path={mdiWhiteBalanceSunny} class="text-accent w-5 h-5" />
			<h2 class="text-lg font-bold tracking-wide">Buttons &amp; UI</h2>
		</div>
		<div class="col-span-4 mb-4">
			<div class="h-1 w-full bg-gradient-to-r from-primary to-secondary rounded"></div>
		</div>
		<div class="col-span-4 grid grid-cols-4 gap-x-2 gap-y-1 mb-2">
			<span class="label-text col-span-2">Show Screenshot Button</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showScreenshotButton$} />
			<span class="label-text col-span-2">Show Translate Button</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showTranslateButton$} />
			<span class="label-text col-span-2">Show Audio Button</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showAudioButton$} />
			<span class="label-text col-span-2">Show Save Cropped Replay Button</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showTrimVideoButton$} />
			<span class="label-text col-span-2">Show Save Clip Button</span>
			<input type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showSaveClipButton$} />
			<label class="label-text col-span-2" for="show-menu-button">Show Menu Button</label>
			<input id="show-menu-button" type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showMenuButton$} />
			<label class="label-text col-span-2" for="show-expired-icon" title="Show indicators for lines outside the replay buffer or from before GSM started">Show Expired / History Icons</label>
			<input id="show-expired-icon" type="checkbox" class="checkbox checkbox-primary ml-2 col-span-2" bind:checked={$showExpiredIcon$} />
		</div>
		<span class="label-text" style="grid-column: 1/5;">Custom CSS URL</span>
		<input
			type="url"
			class="input input-bordered h-8 w-full"
			style="grid-column: 1/5;"
			placeholder="https://gist.githubusercontent.com/user/id/raw/texthooker.css"
			value={$customCSSUrl$}
			on:change={(event) => ($customCSSUrl$ = event.currentTarget.value)}
		/>
		<span class="label-text" style="grid-column: 1/5;">Custom CSS</span>
		<textarea
			class="p-1 min-h-[10rem] font-mono"
			style="grid-column: 1/5;"
			rows="5"
			value={$customCSS$}
			on:blur={handleCustomCSSBlur}
		/>
	</div>
{/if}
