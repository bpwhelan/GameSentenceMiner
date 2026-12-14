window.vnGuide.onState(state => {
  const rawScale = Number(state.hudScale);
  const hudScale = Number.isFinite(rawScale) && rawScale > 0 ? Math.min(1, Math.max(0.5, rawScale)) : 1;
  document.documentElement.style.setProperty('--hud-scale', String(hudScale));
  const el = id => document.getElementById(id);
  const card = document.querySelector('.card');
  const choiceLogged = typeof state.loggedChoice === 'string';
  card.dataset.choiceLogged = String(choiceLogged);
  card.dataset.displayStyle = state.displayStyle === 'text' ? 'text' : 'card';
  const headerEl = document.querySelector('header');
  if (headerEl) {
    headerEl.title = card.dataset.displayStyle === 'card' ? 'Drag header to reposition VN Guide' : '';
  }
  card.dataset.kind = choiceLogged ? '' : state.kind;
  card.dataset.saveNotice = String(!choiceLogged && state.saveNotice === true);
  card.dataset.complete = String(!choiceLogged && state.complete === true);
  for (const id of ['progress', 'route', 'note']) el(id).hidden = choiceLogged;
  if (choiceLogged) {
    el('status').textContent = 'VN Guide';
    // Clear all previous content, including hidden controls, so no future
    // instruction or route information is exposed by the confirmation.
    for (const id of ['progress', 'route', 'save-reminder', 'note', 'shortcut', 'next']) el(id).textContent = '';
    el('save-reminder').hidden = true;
    el('instruction').textContent = `Choice ${state.loggedChoice} logged`;
    el('instruction').lang = 'en';
    document.querySelector('footer').hidden = true;
    el('hide').title = 'Hide confirmation';
    el('next').disabled = true;
    el('next').title = '';
    return;
  }
  el('instruction').lang = 'ja';
  const saves = state.saveInstructions || [];
  const startIndex = state.startIndex ?? state.index;
  const endIndex = state.chainEndIndex ?? state.index;
  el('status').textContent = state.saveNotice ? 'Next step: save' : state.complete ? 'Route complete' : state.kind === 'save' ? 'Save your game' : state.kind === 'load' ? 'Load your save' : state.detected ? 'Choice detected' : state.rememberedChoice ? 'Last detected choice' : 'Next guide step';
  el('progress').textContent = `${startIndex < endIndex ? `${startIndex + 1}–` : ''}${Math.min(endIndex + 1, state.total)} / ${state.total}`;
  el('route').textContent = state.routeTitle;
  el('instruction').textContent = state.saveNotice ? saves.join('\n') : state.complete ? 'おつかれさま！' : state.text;
  el('save-reminder').hidden = state.saveNotice || !saves.length;
  el('save-reminder').textContent = saves.length && !state.saveNotice ? `Save before choosing: ${saves.join(' · ')}` : '';
  let note;
  if (state.saveNotice) note = 'Save at your earliest convenience, ideally at the next choice.';
  else if (state.complete) note = state.nextRoute
    ? `Continue to ${state.nextRoute.title}${state.nextHotkey ? ` · ${state.nextHotkey}` : ''}`
    : 'You have reached the last route in this guide.';
  else if (state.kind === 'save' || state.kind === 'load') note = 'Do this in the game, then press Done.';
  else if (state.recoveredFrom != null) note = `Caught up from step ${state.recoveredFrom + 1}; ${saves.length ? 'save here before choosing. ' : ''}Back undoes this.`;
  else if (state.chainEndIndex != null) note = 'Follow the instructions in order. Next advances past the whole group.';
  else if (state.rememberedChoice) note = 'Waiting for a fresh scan. You can also advance manually.';
  else if (saves.length) note = state.detected ? 'Save here, then choose this option in the game.' : state.tentative ? 'Save at the next choice. Back undoes the last advance if needed.' : 'At the next choice screen, save first, then choose this option.';
  else note = state.tentative ? 'Advanced after the menu cleared. Back undoes this if needed.' : state.detected ? 'Choose this option in the game.' : 'Waiting for a choice screen. You can advance manually.';
  el('note').textContent = state.error || (state.updateAvailable ? 'Guide update available. Reload in Overlay Settings → VN Guide.' : note);
  document.querySelector('footer').hidden = state.saveNotice === true;
  el('hide').title = state.saveNotice ? 'Dismiss this notice; the save reminder returns at the choice' : 'Hide this card; automatic mode shows it again at the next choice';
  el('shortcut').textContent = state.nextHotkey;
  el('back').disabled = state.loading || (startIndex === 0 && state.recoveredFrom == null);
  el('next').disabled = state.loading || (state.complete && !state.nextRoute) || state.saveNotice;
  el('next').textContent = state.complete && state.nextRoute ? `Continue to ${state.nextRoute.title}` : state.kind === 'save' || state.kind === 'load' ? 'Done' : 'Next';
  el('next').title = el('next').textContent;
});
for (const action of ['back', 'next', 'hide']) document.getElementById(action).addEventListener('click', () => window.vnGuide.command(action));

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
