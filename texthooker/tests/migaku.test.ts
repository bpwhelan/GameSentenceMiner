import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
	findMigakuTargetLineIds,
	isMigakuExtensionDetected,
	isMigakuJobActive,
	isMigakuSendClick,
	observeMigakuExtension,
} from '../src/migaku.ts';

function fakeNode(props: { id?: string; ariaLabel?: string }) {
	return {
		id: props.id,
		getAttribute(name: string) {
			return name === 'aria-label' ? (props.ariaLabel ?? null) : null;
		},
	} as unknown as EventTarget;
}

test('isMigakuSendClick matches trusted left clicks on Migaku Send button inside #MigakuShadowDom', () => {
	const sendEvent = {
		isTrusted: true,
		button: 0,
		composedPath: () => [
			fakeNode({}),
			fakeNode({ ariaLabel: 'ID:UiDictEntry.send.0' }),
			fakeNode({ id: 'MigakuShadowDom' }),
		],
	};
	assert.equal(isMigakuSendClick(sendEvent), true);

	// Rejects Create button (different aria-label)
	assert.equal(
		isMigakuSendClick({
			isTrusted: true,
			button: 0,
			composedPath: () => [
				fakeNode({ ariaLabel: 'ID:UiDictEntry.create.0' }),
				fakeNode({ id: 'MigakuShadowDom' }),
			],
		}),
		false,
	);

	// Rejects clicks outside Migaku shadow root
	assert.equal(
		isMigakuSendClick({
			isTrusted: true,
			button: 0,
			composedPath: () => [fakeNode({ ariaLabel: 'ID:UiDictEntry.send.2' })],
		}),
		false,
	);

	// Rejects synthetic or non-primary button clicks
	assert.equal(
		isMigakuSendClick({
			...sendEvent,
			isTrusted: false,
		}),
		false,
	);
	assert.equal(
		isMigakuSendClick({
			...sendEvent,
			button: 2,
		}),
		false,
	);
});

test('findMigakuTargetLineIds resolves hovered row, multi-line selection, ambiguity, and selection fallback', () => {
	const dom = new JSDOM(`
		<main>
			<div class="textline2" data-line-id="line-1"><p><span class="token">一</span></p></div>
			<div class="textline2" data-line-id="line-2"><p><span class="token -mgk-hover">二</span></p></div>
			<div class="textline2" data-line-id="line-3"><p><span class="token">三</span></p></div>
			<div class="textline2" data-line-id="line-hidden" hidden><p><span class="-mgk-hover">隠</span></p></div>
		</main>
	`);
	const main = dom.window.document.querySelector('main')!;

	// Single hovered line (ignores hidden row even if it has -mgk-hover)
	assert.deepEqual(
		findMigakuTargetLineIds(main, new Set(), ['line-1', 'line-2', 'line-3']),
		{ ids: ['line-2'], ambiguous: false },
	);

	// Hovered line inside multi-line mining selection returns full ordered selection
	assert.deepEqual(
		findMigakuTargetLineIds(main, new Set(['line-2', 'line-3']), ['line-1', 'line-2', 'line-3']),
		{ ids: ['line-2', 'line-3'], ambiguous: false },
	);

	// Hovered line outside an older mining selection uses only the hovered line
	assert.deepEqual(
		findMigakuTargetLineIds(main, new Set(['line-1']), ['line-1', 'line-2', 'line-3']),
		{ ids: ['line-2'], ambiguous: false },
	);

	// Multiple visible hovered rows -> ambiguous
	main.querySelector('[data-line-id="line-3"] .token')!.classList.add('-mgk-hover');
	assert.deepEqual(
		findMigakuTargetLineIds(main, new Set(), ['line-1', 'line-2', 'line-3']),
		{ ids: [], ambiguous: true },
	);

	// No -mgk-hover -> falls back to browser selection inside a single row
	for (const el of main.querySelectorAll('.-mgk-hover')) {
		el.classList.remove('-mgk-hover');
	}
	const token1 = main.querySelector('[data-line-id="line-1"] .token')!.firstChild;
	assert.deepEqual(
		findMigakuTargetLineIds(main, new Set(), ['line-1', 'line-2', 'line-3'], {
			rangeCount: 1,
			anchorNode: token1,
			focusNode: token1,
		}),
		{ ids: ['line-1'], ambiguous: false },
	);
});

test('isMigakuJobActive identifies only in-progress job states', () => {
	assert.equal(isMigakuJobActive('queued'), true);
	assert.equal(isMigakuJobActive('capturing'), true);
	assert.equal(isMigakuJobActive('waiting_for_creator'), true);
	assert.equal(isMigakuJobActive('delivered'), false);
	assert.equal(isMigakuJobActive('manual_ready'), false);
	assert.equal(isMigakuJobActive('cancelled'), false);
	assert.equal(isMigakuJobActive('failed'), false);
});

test('isMigakuExtensionDetected recognizes live Migaku DOM markers', () => {
	const plain = new JSDOM('<html><body><main></main></body></html>');
	assert.equal(isMigakuExtensionDetected(plain.window.document), false);

	const shadowDom = new JSDOM(
		'<html><body><div id="MigakuShadowDom" data-mgk-ready="true"></div></body></html>',
	);
	assert.equal(isMigakuExtensionDetected(shadowDom.window.document), true);

	const bodyClass = new JSDOM('<html><body class="texthooker-parser -mgk-active"></body></html>');
	assert.equal(isMigakuExtensionDetected(bodyClass.window.document), true);

	const readyAttr = new JSDOM('<html><body><div data-mgk-ready="true"></div></body></html>');
	assert.equal(isMigakuExtensionDetected(readyAttr.window.document), true);
});

test('observeMigakuExtension fires immediately or when Migaku injects into body, and only once', async () => {
	const existing = new JSDOM('<html><body><div id="MigakuShadowDom"></div></body></html>');
	let hits = 0;
	const stopExisting = observeMigakuExtension(existing.window.document, () => {
		hits += 1;
	});
	assert.equal(hits, 1);
	stopExisting();

	const delayed = new JSDOM('<html><body><main></main></body></html>');
	let delayedHits = 0;
	const stopDelayed = observeMigakuExtension(delayed.window.document, () => {
		delayedHits += 1;
	});
	assert.equal(delayedHits, 0);

	const host = delayed.window.document.createElement('div');
	host.id = 'MigakuShadowDom';
	host.setAttribute('data-mgk-ready', 'true');
	delayed.window.document.body.appendChild(host);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(delayedHits, 1);

	// Further mutations after detection must not re-fire
	delayed.window.document.body.classList.add('-mgk-active');
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(delayedHits, 1);
	stopDelayed();
});
