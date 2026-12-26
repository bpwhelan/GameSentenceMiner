// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebSocketSources, type Source } from './WebSocketSources';

const agent = { name: 'Agent', uri: 'localhost:9001', enabled: true };
const custom = { name: 'My tool', uri: 'wss://example.net/feed', enabled: false };
const onChange = vi.fn();
let node: HTMLDivElement;
let root: Root;
const render = (sources: Source[]) => act(async () => {
    root.render(
        <I18nProvider>
            <WebSocketSources id="sources" label="WebSocket" disabled={false} onChange={onChange}
                sources={sources} defaults={[agent]} outputPorts={[7275, 6767]} />
        </I18nProvider>,
    );
});
const click = (selector: string) => act(async () => node.querySelector<HTMLButtonElement>(selector)!.click());
const fill = (name: string, value: string) => act(async () => {
    const input = node.querySelector<HTMLInputElement>('input[name="' + name + '"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
});
const cancel = () => act(async () => {
    node.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
});
const submit = () => click('dialog button[type="submit"]');

beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    onChange.mockReset();
    node = document.createElement('div');
    document.body.appendChild(node);
    root = createRoot(node);
    await render([agent, custom]);
});

afterEach(async () => {
    await act(async () => root.unmount());
    node.remove();
});

it('only appends the completed source after explicit submission', async () => {
    await click('.mining-source-footer button');
    await fill('uri', 'localhost:');
    await cancel();
    expect(onChange).not.toHaveBeenCalled();
    await click('.mining-source-footer button');
    await fill('uri', ' localhost:2345 ');
    await fill('name', ' New tool ');
    expect(onChange).not.toHaveBeenCalled();
    await submit();
    expect(onChange).toHaveBeenCalledExactlyOnceWith([agent, custom, {
        name: 'New tool', uri: 'localhost:2345', enabled: true,
    }]);
    expect(node.querySelector('dialog')).toBeNull();
});

it.each([
    ['', 'valid WebSocket'],
    ['localhost:', 'valid WebSocket'],
    ['invalid address', 'valid WebSocket'],
    ['http://example.net/', 'valid WebSocket'],
    ['localhost:65536', 'valid WebSocket'],
    ['ws://[::1]:7275/test', 'GSM uses port 7275'],
    ['localhost:6767', 'GSM uses port 6767'],
    ['ws://LOCALHOST:9001/', 'already in the list'],
])('explains why %s cannot be added and keeps the editor open for corrections', async (uri, hint) => {
    await click('.mining-source-footer button');
    await fill('uri', uri);
    await submit();
    expect(node.querySelector('dialog [role="status"]')?.textContent).toContain(hint);
    expect(document.activeElement).toBe(node.querySelector('input[name="uri"]'));
    expect(onChange).not.toHaveBeenCalled();
    await fill('uri', 'wss://example.net/live');
    await submit();
    expect(onChange).toHaveBeenCalledTimes(1);
});

it('edits one source and retains its enabled state', async () => {
    await click('.mining-source-row:nth-child(2) button');
    await fill('name', 'Reader');
    await submit();
    expect(onChange).toHaveBeenCalledExactlyOnceWith([agent, { ...custom, name: 'Reader' }]);
});

it('can still enable or disable an individual source directly', async () => {
    await click('.mining-source-row input');
    expect(onChange).toHaveBeenCalledExactlyOnceWith([{ ...agent, enabled: false }, custom]);
});

it('names the source before removal and confirms a full reset separately', async () => {
    await click('.mining-source-row .danger');
    expect(node.querySelector('[role="alertdialog"]')?.textContent).toContain(agent.uri);
    await cancel();
    await click('.mining-source-footer button:last-child');
    expect(node.querySelector('[role="alertdialog"]')?.textContent).toContain('including custom entries');
    await click('dialog .mining-modal-foot button');
    expect(onChange).not.toHaveBeenCalled();

    await click('.mining-source-row .danger');
    await click('dialog .danger');
    expect(onChange).toHaveBeenLastCalledWith([custom]);
    await render([custom]);
    await click('.mining-source-footer button:last-child');
    await click('dialog .danger');
    expect(onChange).toHaveBeenLastCalledWith([agent]);
});

it('does not apply an edit or deletion to a reordered list after a reload', async () => {
    await click('.mining-source-row button');
    await fill('uri', 'localhost:1234');
    await render([{ ...agent }, { ...custom }]);
    expect(node.querySelector<HTMLInputElement>('input[name="uri"]')!.value).toBe('localhost:1234');
    await render([custom, agent]);
    expect(node.querySelector('dialog')).toBeNull();
    await render([agent, custom]);
    expect(node.querySelector('dialog')).toBeNull();
    await render([custom, agent]);
    await click('.mining-source-row .danger');
    await render([agent, custom]);
    expect(node.querySelector('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
});
