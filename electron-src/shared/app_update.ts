export interface AppUpdateStatus {
    currentVersion: string;
    latestVersion: string | null;
    updateAvailable: boolean;
    checkedAt: string | null;
    error: string | null;
    checking: boolean;
    downloading: boolean;
    downloaded?: boolean;
    downloadedVersion?: string | null;
    downloadProgress?: number | null;
    downloadedBytes?: number | null;
    totalBytes?: number | null;
    installing?: boolean;
    channel: 'latest' | 'beta';
    preview?: boolean;
}

export const APP_UPDATE_STATUS_CHANNEL = 'settings-app-update-status';
export const APP_UPDATE_DIALOG_OPEN_CHANNEL = 'settings-open-app-update-dialog';

export function formatUpdateBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(1)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
}
