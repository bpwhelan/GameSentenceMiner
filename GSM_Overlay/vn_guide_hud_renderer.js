function _t(key, vars, fallback) {
  const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
  if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
  if (!vars) return fallback;
  return String(fallback).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
}

let lastState = null;
let hoverExpanded = false;
let hoverLeaveTimer = null;
let lockedHoverMinHeight = 0;
let lastPointer = null;

function isHoverControlsEnabled(state = lastState) {
  return Boolean(
    state
    && state.displayStyle === 'text'
    && state.hoverControls === true
    && state.visible !== false
  );
}

function hasHoverableContent() {
  const instruction = document.getElementById('instruction');
  if (instruction && instruction.textContent && instruction.textContent.trim().length > 0) {
    return true;
  }
  const note = document.getElementById('note');
  return Boolean(note && !note.hidden && note.textContent && note.textContent.trim().length > 0);
}

function syncLockedHoverHeight() {
  const card = document.querySelector('.card');
  if (!card || !hoverExpanded) return;
  const rect = card.getBoundingClientRect();
  const maxHeight = Math.max(0, window.innerHeight || 0);
  const measured = maxHeight > 0 ? Math.min(Math.ceil(rect.height), maxHeight) : Math.ceil(rect.height);
  if (measured > lockedHoverMinHeight) {
    lockedHoverMinHeight = measured;
    card.style.setProperty('--hover-min-height', `${lockedHoverMinHeight}px`);
  }
}

function setHoverExpanded(next) {
  const normalized = Boolean(next) && isHoverControlsEnabled();
  if (hoverLeaveTimer !== null) {
    clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = null;
  }
  const card = document.querySelector('.card');
  if (hoverExpanded === normalized) {
    if (card) card.dataset.hoverExpanded = String(hoverExpanded);
    return;
  }
  hoverExpanded = normalized;
  if (card) {
    card.dataset.hoverExpanded = String(hoverExpanded);
    if (!hoverExpanded) {
      lockedHoverMinHeight = 0;
      card.style.removeProperty('--hover-min-height');
    }
  }
  window.vnGuide.command('hover-controls', hoverExpanded);
  if (hoverExpanded) {
    syncLockedHoverHeight();
  }
}

function pointInCard(x, y, pad, requireInWindow) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (requireInWindow && (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight)) {
    return false;
  }
  const card = document.querySelector('.card');
  if (!card) return false;
  const rect = card.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  return (
    x >= rect.left - pad
    && x <= rect.right + pad
    && y >= rect.top - pad
    && y <= rect.bottom + pad
  );
}

function handleHoverPointer(point) {
  lastPointer = point;
  if (!isHoverControlsEnabled() || !hasHoverableContent()) {
    setHoverExpanded(false);
    return;
  }
  const x = Number(point?.x);
  const y = Number(point?.y);
  const buttons = Number(point?.buttons) || 0;
  if (!hoverExpanded) {
    if (buttons !== 0) return;
    if (pointInCard(x, y, 4, true)) {
      setHoverExpanded(true);
    }
    return;
  }
  if (buttons !== 0 || pointInCard(x, y, 8, false)) {
    if (hoverLeaveTimer !== null) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    return;
  }
  if (hoverLeaveTimer === null) {
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = null;
      if (!lastPointer) {
        setHoverExpanded(false);
        return;
      }
      const lx = Number(lastPointer.x);
      const ly = Number(lastPointer.y);
      const lb = Number(lastPointer.buttons) || 0;
      if (lb === 0 && !pointInCard(lx, ly, 8, false)) {
        setHoverExpanded(false);
      }
    }, 150);
  }
}

function renderState(state) {
  const rawScale = Number(state.hudScale);
  const hudScale = Number.isFinite(rawScale) && rawScale > 0 ? Math.min(1, Math.max(0.5, rawScale)) : 1;
  document.documentElement.style.setProperty('--hud-scale', String(hudScale));
  const el = id => document.getElementById(id);
  const card = document.querySelector('.card');
  const choiceLogged = typeof state.loggedChoice === 'string';
  card.dataset.choiceLogged = String(choiceLogged);
  card.dataset.displayStyle = state.displayStyle === 'text' ? 'text' : 'card';
  const hoverControls = state.displayStyle === 'text' && state.hoverControls === true;
  card.dataset.hoverControls = String(hoverControls);
  if (!isHoverControlsEnabled(state)) {
    setHoverExpanded(false);
  } else {
    card.dataset.hoverExpanded = String(hoverExpanded);
  }
  const headerEl = document.querySelector('header');
  if (headerEl) {
    headerEl.title = card.dataset.displayStyle === 'card'
      ? _t('vnGuideHud.dragHeaderTitle', null, 'Drag header to reposition VN Guide')
      : '';
  }
  card.dataset.kind = choiceLogged ? '' : state.kind;
  card.dataset.saveNotice = String(!choiceLogged && state.saveNotice === true);
  card.dataset.complete = String(!choiceLogged && state.complete === true);
  for (const id of ['progress', 'route', 'note']) el(id).hidden = choiceLogged;
  if (choiceLogged) {
    el('status').textContent = _t('vnGuideHud.title', null, 'VN Guide');
    // Clear all previous content, including hidden controls, so no future
    // instruction or route information is exposed by the confirmation.
    for (const id of ['progress', 'route', 'save-reminder', 'note', 'shortcut', 'back', 'next']) el(id).textContent = '';
    el('save-reminder').hidden = true;
    el('instruction').textContent = _t('vnGuideHud.choiceLogged', { choice: state.loggedChoice }, 'Choice {choice} logged');
    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    el('instruction').lang = i18n && typeof i18n.intlLocale === 'function' ? i18n.intlLocale() : 'en';
    document.querySelector('footer').hidden = true;
    el('hide').title = card.dataset.displayStyle === 'card'
      ? _t('vnGuideHud.hideConfirmationTitle', null, 'Hide confirmation')
      : '';
    el('back').disabled = true;
    el('back').title = '';
    el('back').dataset.routeAction = 'false';
    el('next').disabled = true;
    el('next').title = '';
    el('next').dataset.routeAction = 'false';
    return;
  }
  el('instruction').lang = 'ja';
  const saves = state.saveInstructions || [];
  const startIndex = state.startIndex ?? state.index;
  const endIndex = state.chainEndIndex ?? state.index;
  el('status').textContent = state.saveNotice
    ? _t('vnGuideHud.statusSaveNotice', null, 'Next step: save')
    : state.complete
      ? _t('vnGuideHud.statusComplete', null, 'Route complete')
      : state.kind === 'save'
        ? _t('vnGuideHud.statusSave', null, 'Save your game')
        : state.kind === 'load'
          ? _t('vnGuideHud.statusLoad', null, 'Load your save')
          : state.detected
            ? _t('vnGuideHud.statusDetected', null, 'Choice detected')
            : state.rememberedChoice
              ? _t('vnGuideHud.statusRemembered', null, 'Last detected choice')
              : _t('vnGuideHud.statusNextStep', null, 'Next guide step');
  el('progress').textContent = `${startIndex < endIndex ? `${startIndex + 1}–` : ''}${Math.min(endIndex + 1, state.total)} / ${state.total}`;
  el('route').textContent = state.routeTitle;
  el('instruction').textContent = state.saveNotice ? saves.join('\n') : state.complete ? 'おつかれさま！' : state.text;
  el('save-reminder').hidden = state.saveNotice || !saves.length;
  el('save-reminder').textContent = saves.length && !state.saveNotice
    ? _t('vnGuideHud.saveBeforeChoosing', { saves: saves.join(' · ') }, 'Save before choosing: {saves}')
    : '';
  let note;
  if (state.saveNotice) note = _t('vnGuideHud.noteSaveNotice', null, 'Save at your earliest convenience, ideally at the next choice.');
  else if (state.complete) note = state.nextRoute
    ? (state.nextHotkey
      ? _t('vnGuideHud.continueToWithHotkey', { route: state.nextRoute.title, hotkey: state.nextHotkey }, 'Continue to {route} · {hotkey}')
      : _t('vnGuideHud.continueTo', { route: state.nextRoute.title }, 'Continue to {route}'))
    : _t('vnGuideHud.noteLastRoute', null, 'You have reached the last route in this guide.');
  else if (state.kind === 'save' || state.kind === 'load') note = _t('vnGuideHud.noteDoInGame', null, 'Do this in the game, then press Done.');
  else if (state.recoveredFrom != null) note = saves.length
    ? _t('vnGuideHud.noteCaughtUpSave', { step: state.recoveredFrom + 1 }, 'Caught up from step {step}; save here before choosing. Back undoes this.')
    : _t('vnGuideHud.noteCaughtUp', { step: state.recoveredFrom + 1 }, 'Caught up from step {step}; Back undoes this.');
  else if (state.chainEndIndex != null) note = _t('vnGuideHud.noteChain', null, 'Follow the instructions in order. Next advances past the whole group.');
  else if (state.rememberedChoice) note = _t('vnGuideHud.noteRemembered', null, 'Waiting for a fresh scan. You can also advance manually.');
  else if (saves.length) note = state.detected
    ? _t('vnGuideHud.noteSaveDetected', null, 'Save here, then choose this option in the game.')
    : state.tentative
      ? _t('vnGuideHud.noteSaveTentative', null, 'Save at the next choice. Back undoes the last advance if needed.')
      : _t('vnGuideHud.noteSaveNext', null, 'At the next choice screen, save first, then choose this option.');
  else note = state.tentative
    ? _t('vnGuideHud.noteTentative', null, 'Advanced after the menu cleared. Back undoes this if needed.')
    : state.detected
      ? _t('vnGuideHud.noteDetected', null, 'Choose this option in the game.')
      : _t('vnGuideHud.noteWaiting', null, 'Waiting for a choice screen. You can advance manually.');
  el('note').textContent = state.error || (state.updateAvailable
    ? _t('vnGuideHud.updateAvailable', null, 'Guide update available. Reload in Overlay Settings → VN Guide.')
    : note);
  document.querySelector('footer').hidden = state.saveNotice === true;
  el('hide').title = card.dataset.displayStyle === 'card'
    ? (state.saveNotice
      ? _t('vnGuideHud.hideSaveNoticeTitle', null, 'Dismiss this notice; the save reminder returns at the choice')
      : _t('vnGuideHud.hideCardTitle', null, 'Hide this card; automatic mode shows it again at the next choice'))
    : '';
  el('shortcut').textContent = state.nextHotkey;
  const canGoPreviousRoute = startIndex === 0 && state.recoveredFrom == null && Boolean(state.previousRoute);
  const canGoNextRoute = Boolean(state.complete && state.nextRoute);
  el('back').disabled = state.loading || (startIndex === 0 && state.recoveredFrom == null && !state.previousRoute);
  el('back').textContent = canGoPreviousRoute
    ? _t('vnGuideHud.backTo', { route: state.previousRoute.title }, 'Back to {route}')
    : _t('vnGuideHud.back', null, 'Back');
  el('back').dataset.routeAction = String(canGoPreviousRoute);
  el('back').title = card.dataset.displayStyle === 'card' && canGoPreviousRoute ? el('back').textContent : '';
  el('next').disabled = state.loading || (state.complete && !state.nextRoute) || state.saveNotice;
  el('next').textContent = canGoNextRoute
    ? _t('vnGuideHud.continueTo', { route: state.nextRoute.title }, 'Continue to {route}')
    : state.kind === 'save' || state.kind === 'load'
      ? _t('vnGuideHud.done', null, 'Done')
      : _t('vnGuideHud.next', null, 'Next');
  el('next').dataset.routeAction = String(canGoNextRoute);
  el('next').title = card.dataset.displayStyle === 'card' ? el('next').textContent : '';
  if (hoverExpanded) {
    syncLockedHoverHeight();
  }
}

window.vnGuide.onState(state => {
  lastState = state;
  renderState(state);
});
if (typeof window.vnGuide.onPointer === 'function') {
  window.vnGuide.onPointer(point => handleHoverPointer(point));
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) setHoverExpanded(false);
});
if (window.GSMOverlayI18n && typeof window.GSMOverlayI18n.onChange === 'function') {
  window.GSMOverlayI18n.onChange(() => {
    if (lastState) renderState(lastState);
  });
}
for (const action of ['back', 'next', 'hide']) {
  document.getElementById(action).addEventListener('click', () => {
    if (action === 'hide') setHoverExpanded(false);
    window.vnGuide.command(action);
  });
}

(() => {
  const header = document.querySelector('header');
  const card = document.querySelector('.card');
  if (!header || !card) return;
  let dragging = null;

  function finishDrag(sendEnd) {
    if (!dragging) return;
    const current = dragging;
    dragging = null;
    if (current.rafId !== null) {
      cancelAnimationFrame(current.rafId);
    }
    header.classList.remove('dragging');
    try {
      header.releasePointerCapture(current.pointerId);
    } catch {}
    if (sendEnd && current.moved) {
      window.vnGuide.command('drag-end', { dx: current.dx, dy: current.dy });
    }
  }

  header.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || card.dataset.displayStyle === 'text') return;
    if (event.target instanceof Element && event.target.closest('button')) return;
    dragging = {
      pointerId: event.pointerId,
      startX: event.screenX,
      startY: event.screenY,
      dx: 0,
      dy: 0,
      moved: false,
      rafId: null,
    };
    try {
      header.setPointerCapture(event.pointerId);
    } catch {}
    event.preventDefault();
  });

  header.addEventListener('pointermove', (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return;
    const dx = Math.round(event.screenX - dragging.startX);
    const dy = Math.round(event.screenY - dragging.startY);
    if (!dragging.moved && Math.hypot(dx, dy) < 3) return;
    dragging.moved = true;
    dragging.dx = dx;
    dragging.dy = dy;
    header.classList.add('dragging');
    if (dragging.rafId === null) {
      dragging.rafId = requestAnimationFrame(() => {
        if (!dragging) return;
        dragging.rafId = null;
        window.vnGuide.command('drag-move', { dx: dragging.dx, dy: dragging.dy });
      });
    }
  });

  header.addEventListener('pointerup', (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return;
    dragging.dx = Math.round(event.screenX - dragging.startX);
    dragging.dy = Math.round(event.screenY - dragging.startY);
    finishDrag(true);
  });

  header.addEventListener('pointercancel', (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return;
    finishDrag(true);
  });
})();
