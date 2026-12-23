import type { LineItem, SavedClip, TextFeedHistoryCursor, TextFeedHistoryPage } from './types';
import type { MigakuJobStatus } from './migaku';

export function getGSMEndpoint(endpoint: string) {
	if (window.location.port === '4173' || window.location.port === '5174') {
		return window.location.protocol + '//' + window.location.hostname + ':7275' + endpoint;
	}
	return endpoint;
}

export async function fetchSavedClips(): Promise<SavedClip[]> {
	const response = await fetch(getGSMEndpoint('/api/clips'));
	return (await response.json()).clips || [];
}

export async function fetchTextFeedHistory(
	scene: string,
	cursor: TextFeedHistoryCursor | undefined,
	anchor: Pick<LineItem, 'id' | 'capturedAt'> | undefined,
	signal: AbortSignal,
	query?: string,
): Promise<TextFeedHistoryPage> {
	const response = await fetch(getGSMEndpoint('/api/textfeed/history'), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			scene, cursor, query, allMatches: query ? true : undefined, beforeLineId: anchor?.id,
			beforeTimestamp: anchor?.capturedAt ? Date.parse(anchor.capturedAt) / 1000 : undefined,
		}),
		signal,
	});
	if (!response.ok) throw new Error(`HTTP error: ${response.status}`);
	return response.json();
}

export async function trashSavedClips(clips: SavedClip[]) {
	const response = await fetch(getGSMEndpoint('/api/clips/trash'), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ids: clips.map((clip) => clip.id) }),
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok || data.failed?.length) {
		throw new Error(data.failed?.[0]?.error || data.error || `HTTP error: ${response.status}`);
	}
}

async function parseMigakuResponse<T>(response: Response, fallback: string): Promise<T> {
	const data = await response.json().catch(() => ({}));
	if (!response.ok) {
		const message = typeof data?.error === 'string' && data.error ? data.error : fallback;
		throw new Error(message);
	}
	return data as T;
}

export async function startMigakuMediaJob(ids: string[], replace = true): Promise<MigakuJobStatus> {
	const response = await fetch(getGSMEndpoint('/api/migaku/media'), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ids, replace }),
	});
	return parseMigakuResponse<MigakuJobStatus>(
		response,
		`Could not start Migaku media capture (HTTP ${response.status}).`,
	);
}

export async function fetchMigakuMediaJob(jobId: string): Promise<MigakuJobStatus> {
	const response = await fetch(getGSMEndpoint(`/api/migaku/media/${encodeURIComponent(jobId)}`), {
		cache: 'no-store',
	});
	return parseMigakuResponse<MigakuJobStatus>(
		response,
		`Could not read Migaku media status (HTTP ${response.status}).`,
	);
}

export async function cancelMigakuMediaJob(jobId: string): Promise<void> {
	const response = await fetch(getGSMEndpoint(`/api/migaku/media/${encodeURIComponent(jobId)}/cancel`), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: '{}',
	});
	await parseMigakuResponse(response, `Could not cancel Migaku media job (HTTP ${response.status}).`);
}

export async function openMigakuMediaFolder(jobId: string): Promise<void> {
	const response = await fetch(getGSMEndpoint(`/api/migaku/media/${encodeURIComponent(jobId)}/open`), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: '{}',
	});
	await parseMigakuResponse(response, `Could not open Migaku media folder (HTTP ${response.status}).`);
}

export function formatMegabytes(bytes: number) {
	const megabytes = bytes / 1024 / 1024;
	return `${megabytes.toFixed(megabytes < 10 ? 1 : 0)} MB`;
}

export function describeSavedClips(clips: SavedClip[], noun = 'saved clip') {
	const bytes = clips.reduce((total, clip) => total + clip.size_bytes, 0);
	return `${clips.length} ${noun}${clips.length === 1 ? '' : 's'} (${formatMegabytes(bytes)})`;
}

const GSM_TEXTHOOKER_WEBSOCKET_PATH = '/ws/texthooker';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function normalizeGSMWebSocketUrl(websocketUrl: string) {
	try {
		const url = new URL(websocketUrl);
		if (!['ws:', 'wss:'].includes(url.protocol) || (url.pathname && url.pathname !== '/')) {
			return websocketUrl;
		}

		const isSameHost = url.host === window.location.host;
		const isDefaultLocalGSM = LOOPBACK_HOSTS.has(url.hostname) && (!url.port || url.port === '7275');
		if (!isSameHost && !isDefaultLocalGSM) {
			return websocketUrl;
		}

		if (window.location.protocol === 'https:' && url.protocol === 'ws:' && isDefaultLocalGSM) {
			return `wss://${window.location.host}${GSM_TEXTHOOKER_WEBSOCKET_PATH}`;
		}

		url.pathname = GSM_TEXTHOOKER_WEBSOCKET_PATH;
		return url.toString();
	} catch (_) {
		return websocketUrl;
	}
}

export function isGSMTextFeedWebSocketUrl(websocketUrl: string) {
	try {
		const pathname = new URL(websocketUrl).pathname.replace(/\/+$/, '').toLowerCase();
		return pathname === GSM_TEXTHOOKER_WEBSOCKET_PATH;
	} catch (_) {
		return false;
	}
}

function getValidPort(value: unknown): number | null {
	const port = Number(value);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function buildGSMWebSocketFallbackUrl(websocketUrl: string, endpoint: unknown): string | null {
	const directPort = getValidPort((endpoint as { direct_port?: unknown } | null)?.direct_port);
	if (!directPort) return null;

	try {
		const url = new URL(websocketUrl);
		if (!['ws:', 'wss:'].includes(url.protocol) || url.port === String(directPort)) {
			return null;
		}
		url.port = String(directPort);
		return url.toString();
	} catch (_) {
		return null;
	}
}

export async function resolveGSMWebSocketFallbackUrl(websocketUrl: string): Promise<string | null> {
	if (typeof fetch !== 'function') return null;

	try {
		const endpoint = new URL(websocketUrl);
		if (!['ws:', 'wss:'].includes(endpoint.protocol)) return null;
		endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
		endpoint.pathname = '/get_websocket_port';
		endpoint.search = '';
		endpoint.hash = '';

		const controller = typeof AbortController === 'function' ? new AbortController() : null;
		const timeout = controller ? setTimeout(() => controller.abort(), 1500) : null;
		try {
			const response = await fetch(endpoint.toString(), controller ? { signal: controller.signal } : undefined);
			if (!response.ok) return null;
			return buildGSMWebSocketFallbackUrl(websocketUrl, await response.json());
		} finally {
			if (timeout) clearTimeout(timeout);
		}
	} catch (_) {
		return null;
	}
}
