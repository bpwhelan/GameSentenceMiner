export const MIGAKU_SHADOW_HOST_ID = 'MigakuShadowDom';
export const MIGAKU_ACTIVE_BODY_CLASS = '-mgk-active';
export const MIGAKU_SEND_ARIA_PATTERN = /^ID:UiDictEntry\.send\.\d+$/;

/**
 * Detect whether the Migaku browser extension is loaded on the page.
 * Checks Migaku's injected shadow root host (`#MigakuShadowDom`), its active
 * body class (`-mgk-active`), or its `data-mgk-ready` attribute.
 */
export function isMigakuExtensionDetected(doc: Document | null | undefined): boolean {
	if (!doc) return false;
	if (doc.getElementById(MIGAKU_SHADOW_HOST_ID)) return true;
	if (doc.body?.classList?.contains(MIGAKU_ACTIVE_BODY_CLASS)) return true;
	if (doc.querySelector('[data-mgk-ready]')) return true;
	return false;
}

/**
 * Watch for the Migaku extension to initialize on `doc`, firing `onDetected`
 * at most once and disconnecting immediately afterwards.
 */
export function observeMigakuExtension(doc: Document | null | undefined, onDetected: () => void): () => void {
	if (!doc) return () => {};
	if (isMigakuExtensionDetected(doc)) {
		onDetected();
		return () => {};
	}
	const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
	if (typeof Observer !== 'function') {
		return () => {};
	}
	let stopped = false;
	let observer: MutationObserver | undefined;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		observer?.disconnect();
		observer = undefined;
	};
	const check = () => {
		if (stopped) return;
		if (isMigakuExtensionDetected(doc)) {
			stop();
			onDetected();
		}
	};
	observer = new Observer(check);
	const target = doc.body ?? doc.documentElement;
	if (!target) {
		stop();
		return () => {};
	}
	// Watch only direct body/root children and body class changes — never subtree —
	// so live dialogue updates incur zero observer overhead.
	observer.observe(target, {
		childList: true,
		attributes: true,
		attributeFilter: ['class'],
	});
	return stop;
}

export type MigakuJobState =
	| 'queued'
	| 'capturing'
	| 'waiting_for_creator'
	| 'delivered'
	| 'manual_ready'
	| 'cancelled'
	| 'failed';

export interface MigakuJobStatus {
	job_id: string;
	state: MigakuJobState;
	message: string;
	has_screenshot?: boolean;
	has_audio?: boolean;
	folder_ready?: boolean;
}

export function isMigakuJobActive(state: MigakuJobState): boolean {
	return state === 'queued' || state === 'capturing' || state === 'waiting_for_creator';
}

interface PathNodeLike {
	id?: string;
	getAttribute?: (name: string) => string | null;
}

/**
 * Detect a genuine left-click on Migaku's orange "Send to Card Creator" button
 * inside its open shadow DOM without intercepting Migaku's separate Create action.
 */
export function isMigakuSendClick(
	event: Pick<MouseEvent, 'isTrusted' | 'button'> & { composedPath?: () => EventTarget[] },
): boolean {
	if (!event.isTrusted || event.button !== 0 || typeof event.composedPath !== 'function') {
		return false;
	}
	const path = event.composedPath() as PathNodeLike[];
	let inMigakuShadow = false;
	let isSendButton = false;
	for (const node of path) {
		if (!node) continue;
		if (node.id === MIGAKU_SHADOW_HOST_ID) {
			inMigakuShadow = true;
		}
		if (typeof node.getAttribute === 'function') {
			const label = node.getAttribute('aria-label');
			if (label && MIGAKU_SEND_ARIA_PATTERN.test(label)) {
				isSendButton = true;
			}
		}
		if (inMigakuShadow && isSendButton) {
			return true;
		}
	}
	return false;
}

function closestLineId(node: Node | null | undefined, root: ParentNode): string | undefined {
	if (!node) return undefined;
	const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
	const row = element?.closest?.<HTMLElement>('[data-line-id]:not([hidden])');
	if (!row || ('contains' in root && typeof root.contains === 'function' && !root.contains(row))) {
		return undefined;
	}
	return row.dataset.lineId || undefined;
}

function resolveWithMiningSelection(
	hoveredId: string,
	selectedMiningIds: ReadonlySet<string>,
	orderedMiningIds: readonly string[],
): string[] {
	if (selectedMiningIds.has(hoveredId)) {
		const ordered = orderedMiningIds.filter((id) => selectedMiningIds.has(id));
		if (ordered.length > 0) {
			return ordered;
		}
	}
	return [hoveredId];
}

/**
 * Resolve which GSM dialogue line(s) belong to the word Migaku is sending.
 * Prefers the unique rendered row containing Migaku's `-mgk-hover` marker,
 * expanding to GSM's multi-line mining selection when the hovered row is part of it.
 */
export function findMigakuTargetLineIds(
	root: ParentNode | null | undefined,
	selectedMiningIds: ReadonlySet<string>,
	orderedMiningIds: readonly string[],
	selection?: Pick<Selection, 'rangeCount' | 'anchorNode' | 'focusNode'> | null,
): { ids: string[]; ambiguous: boolean } {
	if (!root) {
		return { ids: [], ambiguous: false };
	}
	const hoveredIds: string[] = [];
	const rows = root.querySelectorAll<HTMLElement>('[data-line-id]:not([hidden])');
	for (const row of rows) {
		const id = row.dataset.lineId;
		if (!id) continue;
		if (row.querySelector('.-mgk-hover')) {
			hoveredIds.push(id);
		}
	}
	if (hoveredIds.length > 1) {
		return { ids: [], ambiguous: true };
	}
	if (hoveredIds.length === 1) {
		return {
			ids: resolveWithMiningSelection(hoveredIds[0], selectedMiningIds, orderedMiningIds),
			ambiguous: false,
		};
	}

	if (selection && selection.rangeCount > 0) {
		const anchorId = closestLineId(selection.anchorNode, root);
		const focusId = closestLineId(selection.focusNode, root);
		if (anchorId && anchorId === focusId) {
			return {
				ids: resolveWithMiningSelection(anchorId, selectedMiningIds, orderedMiningIds),
				ambiguous: false,
			};
		}
	}

	return { ids: [], ambiguous: false };
}
