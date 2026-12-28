import { filter, map, pipe } from 'rxjs';

import type { ReplacementItem } from './types';

export function dummyFn() {}

export function reduceToEmptyString() {
	return pipe(
		map((): '' => ''),
		filter((_, index) => !index),
	);
}

export const FOLLOW_NEWEST_THRESHOLD = 70;
const FOLLOW_IDLE_RESUME_MS = 4000;
const pendingScrolls = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
const feedLayouts = new WeakMap<HTMLElement, ReturnType<typeof feedScrollDistances>>();

// Match the desktop Reader. Only appends consult the deadline, so idling,
// corrections and delayed translations can't move someone reading history.
export function nextFollowDeadline() {
	return performance.now() + FOLLOW_IDLE_RESUME_MS;
}

export function shouldAutoScroll(alwaysScrollToNewest: boolean, wasAtNewest: boolean, resumeAt?: number) {
	return alwaysScrollToNewest || wasAtNewest || (resumeAt !== undefined && performance.now() >= resumeAt);
}

export function getErrorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

// A parser can expand the feed and a line can arrive in the same frame,
// before ResizeObserver has had a chance to restore the previous end.
export function isScrolledToEnd(
	window: Window,
	scrollElement: HTMLElement | null,
	reverseLineOrder: boolean,
	displayVertical: boolean,
): boolean {
	if (!scrollElement || pendingScrolls.has(scrollElement)) return true;
	const position = feedScrollDistances(window, scrollElement, reverseLineOrder, displayVertical);
	if (position.newest <= FOLLOW_NEWEST_THRESHOLD) return true;
	const previous = feedLayouts.get(scrollElement);
	return !!previous && position.extent > previous.extent &&
		Math.abs(position.oldest - previous.extent) <= FOLLOW_NEWEST_THRESHOLD;
}

export function feedScrollDistances(view: Window, container: HTMLElement, reverse: boolean, vertical: boolean) {
	const extent = Math.max(0, vertical
		? container.scrollWidth - container.clientWidth
		: container.scrollHeight - view.innerHeight);
	const position = vertical ? Math.abs(container.scrollLeft) : view.scrollY;
	const offset = Math.max(0, Math.min(position, extent));
	const oldest = !vertical && reverse ? extent - offset : offset;
	return { oldest, newest: extent - oldest, extent };
}

function scrollToFeedEnd(
	window: Window,
	scrollElement: HTMLElement,
	reverseLineOrder: boolean,
	displayVertical: boolean,
	behavior: ScrollBehavior,
) {
	if (displayVertical) {
		const left = reverseLineOrder ? scrollElement.scrollWidth : -scrollElement.scrollWidth;
		scrollElement.scrollTo({ top: 0, left, behavior });
	} else {
		const top = reverseLineOrder ? 0 : scrollElement.scrollHeight + 100;
		window.scrollTo({ top, left: 0, behavior });
	}
}

export function handleFeedResize(view: Window, container: HTMLElement, reverse: boolean, vertical: boolean, following: boolean) {
	const position = feedScrollDistances(view, container, reverse, vertical);
	feedLayouts.set(container, position);
	// A scheduled line scroll already measures the final layout. Let it finish
	// so the first resize notification doesn't cut off smooth scrolling.
	if (following && position.newest > 1 && !pendingScrolls.has(container)) {
		scrollToFeedEnd(view, container, reverse, vertical, 'instant');
	}
}

export function userScrollDistances(view: Window, container: HTMLElement, reverse: boolean, vertical: boolean) {
	const position = feedScrollDistances(view, container, reverse, vertical);
	const previous = feedLayouts.get(container);
	if (previous) {
		feedLayouts.set(container, position);
		// Scroll anchoring can fire before or after the resize callback. Ignore
		// only movement accounted for by the reflow, allowing for pixel rounding.
		const shift = position.oldest - previous.oldest;
		const growth = position.extent - previous.extent;
		if (shift === 0 || (growth !== 0 && shift >= Math.min(0, growth) - 1 && shift <= Math.max(0, growth) + 1)) return;
		if (pendingScrolls.has(container) && position.newest < previous.newest) return;
	}
	if (position.newest > FOLLOW_NEWEST_THRESHOLD && pendingScrolls.has(container)) cancelFeedScroll(container);
	return position;
}

export function cancelFeedScroll(container: HTMLElement) {
	clearTimeout(pendingScrolls.get(container));
	pendingScrolls.delete(container);
}

export function updateScroll(
	window: Window,
	scrollElement: HTMLElement | null,
	reverseLineOrder: boolean,
	displayVertical: boolean,
	behavior: ScrollBehavior = 'auto',
) {
	if (!scrollElement) return;
	cancelFeedScroll(scrollElement);
	const scroll = (mode: ScrollBehavior) => {
		pendingScrolls.delete(scrollElement);
		scrollToFeedEnd(window, scrollElement, reverseLineOrder, displayVertical, mode);
		if (mode === 'smooth') {
			pendingScrolls.set(scrollElement, setTimeout(() => scroll('auto'), 250));
		}
	};
	pendingScrolls.set(scrollElement, setTimeout(() => scroll(behavior)));
}

export function toTimeString(s: number) {
	const hours = Math.floor(s / 3600);
	const minutes = Math.floor((s - hours * 3600) / 60);
	const seconds = s - hours * 3600 - minutes * 60;

	return `${`${hours}`.padStart(2, '0')}:${`${minutes}`.padStart(2, '0')}:${`${seconds}`.padStart(2, '0')}`;
}

export function timeStringToSeconds(timeString: string) {
	const [hours, minutes, seconds] = timeString.split(':').map((part) => Number.parseInt(part, 10));

	return hours * 60 * 60 + minutes * 60 + seconds;
}

export function generateRandomUUID() {
	const bytes = new Uint8Array(16);

	crypto.getRandomValues(bytes);

	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;

	const uuid = Array.prototype.map
		.call(bytes, (b: number, i: number) => {
			return (b < 16 ? '0' : '') + b.toString(16) + (i % 2 && i < 10 && i > 2 ? '-' : '');
		})
		.join('');

	return uuid;
}

export function applyReplacements(originalText: string, replacements: ReplacementItem[]) {
	if (!originalText || !replacements.length) {
		return originalText;
	}

	let adjustedText = originalText;

	for (let index = 0, { length } = replacements; index < length; index += 1) {
		const replacement = replacements[index];

		adjustedText = adjustedText.replace(
			new RegExp(replacement.pattern, replacement.flags.join('')),
			replacement.replaces.replace(/\\t/gm, '\t').replace(/\\n/gm, '\n'),
		);
	}

	return adjustedText;
}

export function applyCustomCSS(document: Document, customCSS: string, remoteCSS = '') {
	// Created in this order so local Custom CSS can override the shared sheet per device
	const remoteStyleElement = getStyleElement(document, 'user-css-url');
	const styleElement = getStyleElement(document, 'user-css');

	remoteStyleElement.textContent = remoteCSS;
	styleElement.textContent = customCSS || '';
}

function getStyleElement(document: Document, id: string) {
	let styleElement = document.getElementById(id);

	if (!styleElement) {
		styleElement = document.createElement('style');
		styleElement.id = id;
		document.head.append(styleElement);
	}

	return styleElement;
}

export function applyAfkBlur(document: Document, isAfk: boolean) {
	if (isAfk) {
		document.body.style.filter = 'blur(8px)';
		document.body.style.pointerEvents = 'none';
	} else {
		document.body.style.filter = '';
		document.body.style.pointerEvents = 'auto';
	}
}

export const newLineCharacter = '\n';
