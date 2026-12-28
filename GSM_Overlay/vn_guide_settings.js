(() => {
  const _t = (key, vars, fallback) => {
    const i18n = globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== 'string') return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  };

  const { ipcRenderer } = require('electron');
  const el = id => document.getElementById(id);
  let routeSignature = '';
  let catalogueGuides = [];
  let catalogueGeneration = 0;
  let catalogueLoading = false;
  let catalogueMessage = '';
  let catalogueLoadFailed = false;
  let sourceUrl = '';
  let lastState = null;
  let commandUnreachable = false;

  function renderCatalogue() {
    const intlLocale = globalThis.GSMOverlayI18n?.intlLocale?.();
    const search = el('vn-guide-search').value.trim().toLocaleLowerCase();
    const guides = catalogueGuides.filter(game => [game.title, game.alttitle, game.slug, game.target]
      .some(value => (value || '').toLocaleLowerCase().includes(search)))
      .sort((a, b) => a.title.localeCompare(b.title, intlLocale));
    const select = el('vn-guide-catalogue');
    select.replaceChildren(new Option(
      catalogueLoading
        ? _t('vnGuideSettings.catalogue.loadingOption', null, 'Loading catalogue…')
        : _t('vnGuideSettings.catalogue.chooseGuide', null, 'Choose a guide…'),
      '',
    ));
    for (const game of guides) select.add(new Option(`${game.title}${game.alttitle && game.alttitle !== game.title ? ` · ${game.alttitle}` : ''}${game.target ? ` — ${game.target}` : ''}`, game.url));
    select.value = guides.some(game => game.url === sourceUrl) ? sourceUrl : '';
    select.disabled = catalogueLoading || !guides.length;
    el('vn-guide-catalogue-refresh').disabled = catalogueLoading;
    const message = catalogueLoadFailed
      ? _t('vnGuideSettings.catalogue.loadError', null, 'Could not load the guide catalogue. Try refreshing it.')
      : catalogueMessage;
    el('vn-guide-catalogue-status').textContent = catalogueLoading
      ? _t('vnGuideSettings.catalogue.loadingStatus', null, 'Loading guide catalogue…')
      : [
          message,
          catalogueGuides.length
            ? _t('vnGuideSettings.catalogue.availableCount', { shown: guides.length, total: catalogueGuides.length }, '{shown} of {total} guides available.')
            : _t('vnGuideSettings.catalogue.noneAvailable', null, 'No guides available.'),
        ].filter(Boolean).join(' ');
  }

  async function loadCatalogue(options = {}) {
    const generation = ++catalogueGeneration;
    catalogueLoading = true;
    catalogueLoadFailed = false;
    renderCatalogue();
    try {
      const result = await ipcRenderer.invoke('vn-guide-catalogue', { refresh: true, ...options });
      if (generation !== catalogueGeneration) return;
      if (result?.cancelled) return;
      catalogueGuides = result?.guides || [];
      catalogueMessage = result?.error || result?.warning || '';
      catalogueLoadFailed = false;
      if (result?.source && document.activeElement !== el('vnGuideCatalogueSource')) el('vnGuideCatalogueSource').value = result.source;
    } catch {
      if (generation !== catalogueGeneration) return;
      catalogueGuides = [];
      catalogueMessage = '';
      catalogueLoadFailed = true;
    }
    finally {
      if (generation === catalogueGeneration) { catalogueLoading = false; renderCatalogue(); }
    }
  }

  function render(state) {
    if (!state) return;
    lastState = state;
    commandUnreachable = false;
    if (typeof state.sourceUrl === 'string') sourceUrl = state.sourceUrl;
    el('vn-guide-catalogue').value = catalogueGuides.some(game => game.url === sourceUrl) ? sourceUrl : '';
    const routeSelect = el('vnGuideRoute');
    const routes = state.routes || [];
    const currentLocale = globalThis.GSMOverlayI18n?.getLocale?.() || 'en';
    const signature = JSON.stringify([routes, currentLocale]);
    if (signature !== routeSignature) {
      routeSignature = signature;
      routeSelect.replaceChildren(new Option(_t('vnGuideSettings.route.defaultOption', null, 'From URL or first route'), ''));
      for (const route of routes) {
        routeSelect.add(new Option(
          route.reviewed
            ? route.title
            : _t('vnGuideSettings.route.unreviewedOption', { title: route.title }, '{title} (not reviewed upstream)'),
          route.id,
        ));
      }
    }
    routeSelect.dataset.currentRoute = state.routeId || '';
    routeSelect.value = state.routeId || '';
    routeSelect.disabled = state.loading || !routes.length;
    const startIndex = state.startIndex ?? state.index;
    const endIndex = state.chainEndIndex ?? state.index;
    const position = startIndex < endIndex
      ? _t('vnGuideSettings.status.stepsRange', { start: startIndex + 1, end: endIndex + 1 }, 'Steps {start}–{end}')
      : _t('vnGuideSettings.status.stepSingle', { step: state.index + 1 }, 'Step {step}');
    let statusText = state.error;
    if (!statusText) {
      if (state.loading) {
        statusText = _t('vnGuideSettings.status.loading', null, 'Loading VN-Guide…');
      } else if (state.total) {
        const progress = state.complete
          ? _t('vnGuideSettings.status.complete', null, 'Complete')
          : _t('vnGuideSettings.status.progressOf', { position, total: state.total }, '{position} of {total}');
        const parts = [String(state.title), String(state.routeTitle), progress];
        if (state.target) parts.push(state.target);
        if (!state.reviewed) parts.push(_t('vnGuideSettings.status.unreviewedRoute', null, 'Route not yet reviewed upstream'));
        if (state.changed) parts.push(_t('vnGuideSettings.status.contentChanged', null, 'Guide content changed; check your position before continuing.'));
        if (state.recoveredFrom != null) {
          parts.push(_t('vnGuideSettings.status.caughtUp', { step: state.recoveredFrom + 1 }, 'Caught up from step {step}; Back undoes this.'));
        }
        statusText = parts.join(' · ');
      } else {
        statusText = _t('vnGuideSettings.status.empty', null, 'Enable the helper and choose a game guide.');
      }
    }
    el('vn-guide-status').textContent = statusText;
    el('vn-guide-current').textContent = state.complete
      ? _t('vnGuideSettings.status.completeMessage', null, 'おつかれさま！')
      : state.text || '';
    const updateStatus = [];
    if (state.updateAvailable) {
      updateStatus.push(_t('vnGuideSettings.updates.available', null, 'A guide update is available. Reload to apply it; changed instructions may reset your position.'));
    }
    if (state.checkingUpdates) {
      updateStatus.push(_t('vnGuideSettings.updates.checking', null, 'Checking for guide updates…'));
    } else if (state.updateError) {
      updateStatus.push(_t('vnGuideSettings.updates.error', { error: state.updateError }, 'Could not check for updates: {error}. Your cached guide is still available.'));
    } else if (state.lastCheckedAt != null) {
      const time = new Date(state.lastCheckedAt).toLocaleString(globalThis.GSMOverlayI18n?.intlLocale?.());
      updateStatus.push(state.updateAvailable
        ? _t('vnGuideSettings.updates.lastChecked', { time }, 'Last checked: {time}.')
        : _t('vnGuideSettings.updates.upToDate', { time }, 'Guide is up to date. Last checked: {time}.'));
    }
    el('vn-guide-update-status').textContent = updateStatus.join(' ');
    const saves = state.saveInstructions || [];
    el('vn-guide-save').hidden = !saves.length;
    el('vn-guide-save').textContent = saves.length
      ? _t('vnGuideSettings.saveBeforeChoosing', { saves: saves.join(' · ') }, 'Save before choosing: {saves}')
      : '';
    const canGoPreviousRoute = startIndex === 0 && state.recoveredFrom == null && Boolean(state.previousRoute);
    const active = state.enabled && state.total > 0 && !state.loading;
    for (const name of ['back', 'next', 'toggle', 'jump']) el(`vn-guide-${name}`).disabled = !active;
    el('vn-guide-back').disabled = !active || (startIndex === 0 && state.recoveredFrom == null && !state.previousRoute);
    el('vn-guide-back').textContent = canGoPreviousRoute
      ? _t('vnGuideSettings.buttons.backToRoute', { route: state.previousRoute.title }, 'Back to {route}')
      : _t('vnGuideSettings.buttons.backUndo', null, 'Back / Undo');
    el('vn-guide-next').disabled = !active || (state.complete && !state.nextRoute);
    el('vn-guide-next').textContent = state.complete && state.nextRoute
      ? _t('vnGuideSettings.buttons.continueToRoute', { route: state.nextRoute.title }, 'Continue to {route}')
      : _t('vnGuideSettings.buttons.nextDone', null, 'Next / Done');
    el('vn-guide-refresh').disabled = !state.enabled || state.loading || state.checkingUpdates;
    el('vn-guide-refresh').textContent = state.updateAvailable
      ? _t('vnGuideSettings.buttons.updateFromSource', null, 'Update guide from source')
      : _t('vnGuideSettings.buttons.reloadFromSource', null, 'Reload guide from source');
    el('vn-guide-check-updates').disabled = !active || state.checkingUpdates;
    const step = el('vn-guide-step');
    step.disabled = !active;
    step.max = String(state.total || 1);
    if (document.activeElement !== step) step.value = String(Math.min((state.index || 0) + 1, state.total || 1));
  }
  function refreshLocale() {
    renderCatalogue();
    if (commandUnreachable) {
      el('vn-guide-status').textContent = _t('vnGuideSettings.status.unreachable', null, 'Could not reach the guide helper. Try again after reopening Overlay Settings.');
    } else if (lastState) {
      render(lastState);
    }
  }
  async function command(action, value) {
    try { render(await ipcRenderer.invoke('vn-guide-command', { action, value })); }
    catch {
      commandUnreachable = true;
      el('vn-guide-status').textContent = _t('vnGuideSettings.status.unreachable', null, 'Could not reach the guide helper. Try again after reopening Overlay Settings.');
    }
  }
  for (const action of ['back', 'next', 'toggle', 'refresh', 'check-updates']) el(`vn-guide-${action}`).addEventListener('click', () => command(action));
  el('vn-guide-jump').addEventListener('click', () => command('jump', Number(el('vn-guide-step').value) - 1));
  el('vn-guide-import').addEventListener('click', () => command('use-custom-page'));
  el('vn-guide-folder').addEventListener('click', () => command('choose-local'));
  el('vnGuideCatalogueSource').addEventListener('change', () => loadCatalogue({ source: el('vnGuideCatalogueSource').value }));
  el('vn-guide-catalogue-default').addEventListener('click', () => loadCatalogue({ source: '' }));
  el('vn-guide-catalogue-folder').addEventListener('click', () => loadCatalogue({ chooseFolder: true }));
  el('vn-guide-catalogue-refresh').addEventListener('click', () => loadCatalogue({ source: el('vnGuideCatalogueSource').value }));
  el('vn-guide-search').addEventListener('input', renderCatalogue);
  el('vn-guide-catalogue').addEventListener('change', () => {
    const url = el('vn-guide-catalogue').value;
    if (url) void command('select-guide', url);
  });
  ipcRenderer.on('vn-guide-state', (_event, state) => render(state));
  ipcRenderer.on('settings-updated', () => { void ipcRenderer.invoke('vn-guide-state').then(render).catch(() => {}); });
  window.GSMVnGuideSettings = { refreshLocale };
  void ipcRenderer.invoke('vn-guide-state').then(render).catch(() => {});
  void loadCatalogue();
})();
