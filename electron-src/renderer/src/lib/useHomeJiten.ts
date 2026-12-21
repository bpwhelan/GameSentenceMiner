import { useCallback, useEffect, useRef, useState } from 'react';
import { invokeIpc } from './ipc';

export type HomeJitenFuriganaMode = 'default' | 'off' | 'hover';

export interface HomeJitenOptions {
  enabled: boolean;
  furigana: HomeJitenFuriganaMode;
  hoverPopup: boolean;
  statusBar: boolean;
  highlightHistory: boolean;
}

export type HomeJitenStatus =
  | 'idle'
  | 'attaching'
  | 'ready'
  | 'missing-key'
  | 'paused'
  | 'unavailable';

export const HOME_JITEN_STORAGE_KEY = 'gsm-reader-jiten-options';

export const DEFAULT_HOME_JITEN_OPTIONS: HomeJitenOptions = {
  enabled: false,
  furigana: 'default',
  hoverPopup: false,
  statusBar: false,
  highlightHistory: true,
};

const JAPANESE_SCRIPT_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function hasJapaneseScript(text: string): boolean {
  return JAPANESE_SCRIPT_REGEX.test(text);
}

export function normalizeFuriganaMode(value: unknown): HomeJitenFuriganaMode {
  if (value === 'off' || value === 'hover' || value === 'default') {
    return value;
  }
  return 'default';
}

export function loadHomeJitenOptions(): HomeJitenOptions {
  try {
    const raw = localStorage.getItem(HOME_JITEN_STORAGE_KEY);
    if (!raw) return DEFAULT_HOME_JITEN_OPTIONS;
    const parsed = JSON.parse(raw) as Partial<HomeJitenOptions> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_HOME_JITEN_OPTIONS;
    return {
      enabled: parsed.enabled === true,
      furigana: normalizeFuriganaMode(parsed.furigana),
      hoverPopup: parsed.hoverPopup === true,
      statusBar: parsed.statusBar === true,
      highlightHistory: parsed.highlightHistory !== false,
    };
  } catch {
    return DEFAULT_HOME_JITEN_OPTIONS;
  }
}

function saveHomeJitenOptions(options: HomeJitenOptions) {
  try {
    localStorage.setItem(HOME_JITEN_STORAGE_KEY, JSON.stringify(options));
  } catch {
    /* ignore storage quota errors */
  }
}

interface BridgeSettingsPayload {
  hasApiKey?: boolean;
  parsingPaused?: boolean;
}

const BRIDGE_TIMEOUT_MS = 1200;
const BRIDGE_RETRY_DELAY_MS = 1000;

export function useHomeJiten(presenting: boolean) {
  const [options, setOptions] = useState<HomeJitenOptions>(loadHomeJitenOptions);
  const [attached, setAttached] = useState(false);
  const [status, setStatus] = useState<HomeJitenStatus>('idle');
  const [error, setError] = useState('');

  const requestSeqRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const timeoutTimerRef = useRef<number | null>(null);
  const activeRequestIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    saveHomeJitenOptions(options);
  }, [options]);

  const updateOptions = useCallback((patch: Partial<HomeJitenOptions>) => {
    setOptions(prev => {
      const next: HomeJitenOptions = {
        enabled: patch.enabled ?? prev.enabled,
        furigana: patch.furigana !== undefined ? normalizeFuriganaMode(patch.furigana) : prev.furigana,
        hoverPopup: patch.hoverPopup ?? prev.hoverPopup,
        statusBar: patch.statusBar ?? prev.statusBar,
        highlightHistory: patch.highlightHistory ?? prev.highlightHistory,
      };
      return next;
    });
  }, []);

  const clearBridgeTimers = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (timeoutTimerRef.current !== null) {
      window.clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
  }, []);

  const requestBridgeSettings = useCallback(
    (allowRetry: boolean) => {
      clearBridgeTimers();
      const requestId = `home-jiten-${++requestSeqRef.current}`;
      activeRequestIdRef.current = requestId;
      try {
        window.postMessage({ type: 'gsm-jiten-settings-request', requestId }, '*');
      } catch {
        setStatus('unavailable');
        return;
      }
      timeoutTimerRef.current = window.setTimeout(() => {
        timeoutTimerRef.current = null;
        if (!mountedRef.current || activeRequestIdRef.current !== requestId) return;
        if (allowRetry) {
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            if (mountedRef.current) requestBridgeSettings(false);
          }, BRIDGE_RETRY_DELAY_MS);
        } else {
          setStatus('unavailable');
        }
      }, BRIDGE_TIMEOUT_MS);
    },
    [clearBridgeTimers],
  );

  // Attach Jiten extension & proxy on the backend before activating feed parsing.
  useEffect(() => {
    if (!presenting || !options.enabled) {
      clearBridgeTimers();
      activeRequestIdRef.current = null;
      if (!options.enabled) {
        setStatus('idle');
        setError('');
      }
      return;
    }

    let cancelled = false;
    setError('');
    setStatus(prev => (prev === 'ready' ? prev : 'attaching'));

    const applyBridgePayload = (payload: BridgeSettingsPayload | undefined) => {
      clearBridgeTimers();
      if (!payload || typeof payload !== 'object') {
        setStatus('unavailable');
        return;
      }
      if (payload.hasApiKey === false) {
        setStatus('missing-key');
      } else if (payload.parsingPaused === true) {
        setStatus('paused');
      } else {
        setStatus('ready');
      }
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (
        msg.type === 'gsm-jiten-settings-response' &&
        msg.requestId === activeRequestIdRef.current
      ) {
        applyBridgePayload(msg.data as BridgeSettingsPayload | undefined);
      } else if (
        msg.type === 'gsm-jiten-settings-ready' ||
        msg.type === 'gsm-jiten-settings-updated'
      ) {
        requestBridgeSettings(false);
      }
    };

    window.addEventListener('message', handleMessage);

    void invokeIpc('reader.attachJiten')
      .then(() => {
        if (cancelled) return;
        setAttached(true);
        requestBridgeSettings(true);
      })
      .catch(reason => {
        if (cancelled) return;
        setAttached(false);
        setStatus('unavailable');
        setError(reason instanceof Error ? reason.message : String(reason));
      });

    return () => {
      cancelled = true;
      clearBridgeTimers();
      activeRequestIdRef.current = null;
      window.removeEventListener('message', handleMessage);
    };
  }, [presenting, options.enabled, clearBridgeTimers, requestBridgeSettings]);

  const isActive = presenting && options.enabled && attached && status === 'ready';

  // Push live feed configuration to the Jiten Reader content script.
  useEffect(() => {
    const dataset = document.documentElement?.dataset;
    if (!dataset) return;
    dataset.gsmJitenFeed = isActive ? 'enabled' : 'disabled';
    dataset.gsmJitenPopup = options.hoverPopup ? 'on' : 'off';
    dataset.gsmJitenStatusBar = isActive && options.statusBar ? 'on' : 'off';
    window.dispatchEvent(new Event('gsm-jiten-feed-config'));
  }, [isActive, options.hoverPopup, options.statusBar]);

  // Cleanly deactivate on unmount so status bar / popup never linger across tabs.
  useEffect(
    () => () => {
      const dataset = document.documentElement?.dataset;
      if (!dataset) return;
      dataset.gsmJitenFeed = 'disabled';
      dataset.gsmJitenStatusBar = 'off';
      window.dispatchEvent(new Event('gsm-jiten-feed-config'));
    },
    [],
  );

  const openJitenSettings = useCallback(() => {
    setError('');
    void invokeIpc('dictionary.openJitenSettings').catch(reason => {
      if (mountedRef.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    });
  }, []);

  return {
    options,
    updateOptions,
    status,
    error,
    isActive,
    openJitenSettings,
  };
}
