import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

describe('Migaku extension auto-detection toast', () => {
	let stores: typeof import('../src/stores/stores');

	beforeEach(async () => {
		vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue();
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise(() => {})),
		);
		vi.stubGlobal(
			'WebSocket',
			class {
				static OPEN = 1;
				static CLOSED = 3;
				readyState = WebSocket.CLOSED;
				close() {}
			},
		);
		Object.defineProperty(window, 'matchMedia', {
			configurable: true,
			value: vi.fn(() => ({ matches: false })),
		});

		stores = await import('../src/stores/stores');
		stores.migakuIntegration$.next(false);
		stores.migakuPromptDismissed$.next(false);
		document.body.className = '';
		document.body.replaceChildren();
	});

	afterEach(() => {
		stores.migakuIntegration$.next(false);
		stores.migakuPromptDismissed$.next(false);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		document.body.className = '';
		document.body.replaceChildren();
	});

	function promptElement() {
		return document.querySelector<HTMLElement>('.migaku-modal[role="dialog"]');
	}

	function buttonByText(root: ParentNode, label: string) {
		return [...root.querySelectorAll<HTMLButtonElement>('button')].find(
			(btn) => btn.textContent?.trim() === label,
		);
	}

	test('does not show prompt until Migaku is detected, then appears when #MigakuShadowDom is injected', async () => {
		const { default: App } = await import('../src/components/App.svelte');
		const app = mount(App, { target: document.body });
		await tick();

		expect(promptElement()).toBeNull();

		const host = document.createElement('div');
		host.id = 'MigakuShadowDom';
		host.setAttribute('data-mgk-ready', 'true');
		document.body.appendChild(host);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await tick();

		expect(promptElement()).not.toBeNull();
		expect(promptElement()?.getAttribute('aria-modal')).toBe('true');
		expect(promptElement()?.textContent).toContain('Clipboard note:');
		expect(promptElement()?.textContent).toContain('restores your previous clipboard');
		await unmount(app);
	});

	test('Turn on enables migakuIntegration$ and hides the prompt', async () => {
		const host = document.createElement('div');
		host.id = 'MigakuShadowDom';
		document.body.appendChild(host);

		const { default: App } = await import('../src/components/App.svelte');
		const app = mount(App, { target: document.body });
		await tick();

		const prompt = promptElement();
		expect(prompt).not.toBeNull();
		buttonByText(prompt!, 'Turn on')!.click();
		await tick();

		expect(stores.migakuIntegration$.getValue()).toBe(true);
		expect(promptElement()).toBeNull();
		expect(document.querySelector('aside.migaku-toast')?.textContent).toContain(
			'Migaku Card Creator integration enabled',
		);

		await unmount(app);
	});

	test('Not now hides the prompt for the session without persisting dismissal', async () => {
		document.body.classList.add('-mgk-active');

		const { default: App } = await import('../src/components/App.svelte');
		const first = mount(App, { target: document.body });
		await tick();

		buttonByText(promptElement()!, 'Not now')!.click();
		await tick();

		expect(promptElement()).toBeNull();
		expect(stores.migakuIntegration$.getValue()).toBe(false);
		expect(stores.migakuPromptDismissed$.getValue()).toBe(false);
		await unmount(first);

		// Reopening Text Feed in a fresh mount can prompt again.
		const second = mount(App, { target: document.body });
		await tick();
		expect(promptElement()).not.toBeNull();
		await unmount(second);
	});

	test('Never ask persists dismissal and suppresses future prompts', async () => {
		document.body.classList.add('-mgk-active');

		const { default: App } = await import('../src/components/App.svelte');
		const first = mount(App, { target: document.body });
		await tick();

		buttonByText(promptElement()!, 'Never ask')!.click();
		await tick();

		expect(promptElement()).toBeNull();
		expect(stores.migakuIntegration$.getValue()).toBe(false);
		expect(stores.migakuPromptDismissed$.getValue()).toBe(true);
		await unmount(first);

		const second = mount(App, { target: document.body });
		await tick();
		expect(promptElement()).toBeNull();
		await unmount(second);
	});
});
