(function (global) {
  const _t = (key, vars, fallback) => {
    const i18n = global.GSMOverlayI18n;
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== 'string') return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  };

  let selected = [...GSMQuickActions.DEFAULT_ACTIONS];
  function render(value) {
    selected = GSMQuickActions.normalizeActions(value);
    const root = document.getElementById('quick-actions-choices');
    if (!root) return;
    root.replaceChildren();
    const ordered = [...selected, ...GSMQuickActions.ACTIONS.map(item => item.id).filter(id => !selected.includes(id))];
    const moveUpTitle = _t('settingsQuickActions.moveUp', null, 'Move up');
    const moveDownTitle = _t('settingsQuickActions.moveDown', null, 'Move down');
    ordered.forEach(id => {
      const action = GSMQuickActions.ACTIONS.find(item => item.id === id);
      const actionLabel = action.label;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:8px 0';
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:10px;flex:1;margin:0';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.checked = selected.includes(id); checkbox.dataset.quickAction = id;
      checkbox.onchange = () => save(checkbox.checked ? [...selected, id] : selected.filter(item => item !== id));
      label.append(checkbox, document.createTextNode(actionLabel)); row.append(label);
      for (const [delta, title, ariaKey, ariaFallback, glyph] of [
        [-1, moveUpTitle, 'settingsQuickActions.moveUpAria', 'Move up: {action}', '↑'],
        [1, moveDownTitle, 'settingsQuickActions.moveDownAria', 'Move down: {action}', '↓'],
      ]) {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = glyph; button.className = 'guide-button';
        button.setAttribute('aria-label', _t(ariaKey, { action: actionLabel }, ariaFallback)); button.title = title;
        const index = selected.indexOf(id);
        button.disabled = index < 0 || index + delta < 0 || index + delta >= selected.length;
        button.onclick = () => {
          const next = [...selected]; [next[index], next[index + delta]] = [next[index + delta], next[index]]; save(next);
        };
        row.append(button);
      }
      root.append(row);
    });
  }
  function refresh() { render(selected); }
  function save(value) { void commitSettingValue('gamepadQuickActions', value); }
  global.GSMQuickActionsSettings = { render, refresh };
}(window));
