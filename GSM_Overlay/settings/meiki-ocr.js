window.GSMMeikiModelSettings = (() => {
  const _t = (key, vars, fallback) => {
    const i18n = window.GSMOverlayI18n;
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== 'string') return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  };
  const row = document.getElementById('meiki-ocr-model-row');
  const select = document.getElementById('meiki-ocr-model');
  const message = document.getElementById('meiki-ocr-model-status');
  const error = document.getElementById('meiki-ocr-model-error');
  const retry = document.getElementById('meiki-ocr-model-refresh');
  let status = null;
  let changing = false;
  let refreshing = false;
  let generation = 0;
  let hasRendered = false;
  let lastFailure = '';
  function render(failure = '') {
    hasRendered = true;
    lastFailure = failure;
    if (!changing) select.value = status?.model || 'large';
    select.disabled = changing || !status?.available || status.busy;
    message.textContent = changing || status?.busy
      ? _t('ocrModels.meiki.busy', null, 'Downloading and checking model…')
      : status?.available
        ? _t('ocrModels.selectedReady', { model: status.model }, 'Selected model: {model}. Ready for the next scan.')
        : _t('ocrModels.meiki.unavailable', null, 'MeikiOCR is unavailable. Check the backend and local installation.');
    const detail = failure || status?.error || '';
    error.textContent = detail;
    error.hidden = !detail;
    retry.hidden = !detail;
    retry.disabled = changing;
  }
  function refreshLocale() {
    if (hasRendered) render(lastFailure);
  }
  async function refresh() {
    if (row.hidden || changing || refreshing) return;
    refreshing = true;
    const started = generation;
    try {
      const next = await ipcRenderer.invoke('overlay-meiki-model', {});
      if (!changing && started === generation) { status = next; render(); }
    } catch (cause) { if (!changing && started === generation) render(String(cause.message || cause)); }
    finally { refreshing = false; }
  }
  function sync() {
    const wasHidden = row.hidden;
    row.hidden = document.getElementById('engine_v2').value !== 'meikiocr';
    if (wasHidden && !row.hidden) void refresh();
  }
  select.addEventListener('change', async () => {
    generation += 1;
    changing = true;
    const model = select.value;
    render();
    let failure = '';
    try { status = await ipcRenderer.invoke('overlay-meiki-model', { model }); }
    catch (cause) { failure = String(cause.message || cause); }
    finally { changing = false; render(failure); }
  });
  retry.addEventListener('click', () => void refresh());
  window.addEventListener('focus', () => void refresh());
  const timer = setInterval(() => void refresh(), 3000);
  window.addEventListener('beforeunload', () => clearInterval(timer));
  return { sync, refreshLocale };
})();
