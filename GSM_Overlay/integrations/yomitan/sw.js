import './sw.upstream.js';

// The popup must remain responsive when Home is closed and the overlay has
// spent a minute idle. Polling a worker API renews Chromium's idle timer.
if (typeof document === 'undefined') {
    setInterval(() => { void chrome.runtime.getPlatformInfo(); }, 20000);
}
