(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GSMQuickActions = api;
}(typeof window !== 'undefined' ? window : globalThis, function () {
  function _t(key, vars, fallback) {
    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    if (!vars) return fallback;
    return String(fallback).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  }

  const DEFAULT_ACTIONS = ['pause-input', 'replay-audio', 'furigana', 'translate-menu'];
  const STUDY_ACTIONS = [
    { id: 'translation', get label() { return _t('quickActions.actionTranslation', null, 'Translate / show translation'); } },
    { id: 'sentence', get label() { return _t('quickActions.actionSentence', null, 'Sentence breakdown'); } },
    { id: 'grammar', get label() { return _t('quickActions.actionGrammar', null, 'Grammar'); } },
    { id: 'vocabulary', get label() { return _t('quickActions.actionVocabulary', null, 'Vocabulary'); } },
    { id: 'nuance', get label() { return _t('quickActions.actionNuance', null, 'Nuance and tone'); } },
    { id: 'context', get label() { return _t('quickActions.actionContext', null, 'Scene summary'); } },
    { id: 'custom', get label() { return _t('quickActions.actionCustom', null, 'Ask a custom question'); } },
  ];
  const ACTIONS = [
    { id: 'pause-input', get label() { return _t('quickActions.actionPauseInput', null, 'Pause / resume text input'); } },
    { id: 'replay-audio', get label() { return _t('quickActions.actionReplayAudio', null, 'Replay last line’s audio'); } },
    { id: 'furigana', get label() { return _t('quickActions.actionFurigana', null, 'Show / hide furigana'); } },
    { id: 'translate-menu', get label() { return _t('quickActions.actionTranslateMenu', null, 'Translate & explain…'); } },
    ...STUDY_ACTIONS,
  ];
  const known = new Set(ACTIONS.map(action => action.id));
  const QUICK_ACTIONS_SCALE_REF_WIDTH = 2560;
  const QUICK_ACTIONS_SCALE_REF_HEIGHT = 1440;
  const QUICK_ACTIONS_MIN_SCALE = 0.60;
  const QUICK_ACTIONS_MAX_SCALE = 1.00;
  function normalizeActions(actions) {
    return Array.isArray(actions) ? [...new Set(actions.filter(id => known.has(id)))] : [...DEFAULT_ACTIONS];
  }
  function computeQuickActionsScale(width, height) {
    const w = Number(width);
    const h = Number(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return QUICK_ACTIONS_MAX_SCALE;
    }
    const raw = Math.min(w / QUICK_ACTIONS_SCALE_REF_WIDTH, h / QUICK_ACTIONS_SCALE_REF_HEIGHT);
    const clamped = Math.min(QUICK_ACTIONS_MAX_SCALE, Math.max(QUICK_ACTIONS_MIN_SCALE, raw));
    return Math.round(clamped * 100) / 100;
  }

  class QuickActions {
    constructor({ document, runAction, explain, translate, toggleFurigana, getFuriganaVisible = () => false,
      onOpenChange = () => {}, onDismissAnalysis = () => {} } = {}) {
      Object.assign(this, { document, runAction, explain, translate, toggleFurigana, getFuriganaVisible,
        onOpenChange, onDismissAnalysis });
      this.actions = [...DEFAULT_ACTIONS];
      this.question = _t('quickActions.defaultQuestion', null, 'Explain this sentence in simpler terms.');
      this.isOpen = false;
      this.view = 'actions';
      this.selected = 0;
      this.paused = false;
      this.canReplay = false;
      this.busy = false;
      this.generation = 0;
      this.status = '';
      this.statusKey = null;
      this.statusFallback = '';
      this.resultActionId = null;
      this.resultIsLoading = false;
      this.viewportBounds = null;
      this.scale = QUICK_ACTIONS_MAX_SCALE;
      this._unsubscribeLocale = null;
      this.preventNativeKeyAction = event => { if (this.isOpen) event.preventDefault(); };
    }

    _setStatusKey(key, fallback) {
      this.statusKey = key;
      this.statusFallback = fallback;
      this.status = _t(key, null, fallback);
    }

    _setRawStatus(text) {
      this.statusKey = null;
      this.statusFallback = '';
      this.status = text;
    }

    setViewportBounds(bounds) {
      const w = Number(bounds?.width);
      const h = Number(bounds?.height);
      this.viewportBounds = (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)
        ? { width: w, height: h }
        : null;
      this.applyScale();
    }

    applyScale() {
      const view = this.document?.defaultView;
      const width = this.viewportBounds?.width || view?.innerWidth;
      const height = this.viewportBounds?.height || view?.innerHeight;
      this.scale = computeQuickActionsScale(width, height);
      this.root?.style?.setProperty('--gsm-quick-actions-scale', String(this.scale));
      return this.scale;
    }

    configure({ actions, question, hints } = {}) {
      if (actions !== undefined) this.actions = normalizeActions(actions);
      if (typeof question === 'string') this.question = question.trim().slice(0, 4000);
      if (hints) this.hints = hints;
      this.selected = Math.max(0, Math.min(this.selected, this.items().length - 1));
      this.render();
    }

    items() {
      const ids = this.view === 'translate' ? STUDY_ACTIONS.map(action => action.id) : this.actions;
      return ids.map(id => {
        const item = { ...ACTIONS.find(action => action.id === id) };
        if (id === 'pause-input') {
          item.label = this.paused
            ? _t('quickActions.resumeTextInput', null, 'Resume text input')
            : _t('quickActions.pauseTextInput', null, 'Pause text input');
        }
        if (id === 'furigana') {
          item.label = this.getFuriganaVisible()
            ? _t('quickActions.hideFurigana', null, 'Hide furigana')
            : _t('quickActions.showFurigana', null, 'Show furigana');
        }
        return item;
      });
    }

    async open() {
      if (this.isOpen) return;
      this.isOpen = true;
      this.view = 'actions'; this.selected = 0; this._setRawStatus(''); this.result = '';
      this.resultActionId = null; this.resultIsLoading = false;
      const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
      if (i18n && typeof i18n.onChange === "function" && !this._unsubscribeLocale) {
        this._unsubscribeLocale = i18n.onChange(() => {
          if (this.isOpen) this.render();
        });
      }
      const generation = ++this.generation;
      this.busy = true;
      this.onOpenChange(true);
      this.document?.addEventListener('keydown', this.preventNativeKeyAction, true);
      this.render();
      try {
        const state = await this.runAction('state');
        if (generation !== this.generation) return;
        this.applyState(state);
      } catch (error) {
        if (generation === this.generation) this._setRawStatus(error.message);
      } finally {
        if (generation === this.generation) { this.busy = false; this.render(); }
      }
    }

    close() {
      if (!this.isOpen) return;
      this.isOpen = false; this.busy = false; ++this.generation;
      if (this._unsubscribeLocale) {
        this._unsubscribeLocale();
        this._unsubscribeLocale = null;
      }
      this.onDismissAnalysis();
      this.document?.removeEventListener('keydown', this.preventNativeKeyAction, true);
      this.root?.remove(); this.root = null;
      this.onOpenChange(false);
    }

    back() {
      if (this.view === 'result') {
        this.onDismissAnalysis();
        this.view = this.resultParent || 'actions'; this.busy = false;
        this.resultActionId = null; this.resultIsLoading = false;
      } else if (this.view === 'translate') {
        this.view = 'actions'; this.selected = Math.max(0, this.actions.indexOf('translate-menu'));
      } else { this.close(); return; }
      this._setRawStatus(''); this.render();
    }

    navigate(direction) {
      if (!this.isOpen) return;
      if (this.view === 'result') {
        this.content?.scrollBy({ top: ['Up', 'Left'].includes(direction) ? -130 : 130, behavior: 'smooth' });
        return;
      }
      const count = this.items().length;
      if (!count) return;
      const row = Math.floor(this.selected / 2);
      const column = this.selected % 2;
      if (direction === 'Left' || direction === 'Right') {
        this.selected = row * 2 + (row * 2 + 1 < count ? 1 - column : 0);
      } else {
        const rows = Math.ceil(count / 2);
        const nextRow = (row + (direction === 'Up' ? -1 : 1) + rows) % rows;
        this.selected = Math.min(nextRow * 2 + column, count - 1);
      }
      this.render();
    }

    applyState(state) {
      if (typeof state?.paused === 'boolean') this.paused = state.paused;
      if (typeof state?.canReplay === 'boolean') this.canReplay = state.canReplay;
    }

    async confirm() {
      if (!this.isOpen || this.busy || this.view === 'result') return;
      const item = this.items()[this.selected];
      if (!item) return;
      this._setRawStatus('');
      if (item.id === 'translate-menu') { this.view = 'translate'; this.selected = 0; this.render(); return; }
      if (item.id === 'furigana') { this.toggleFurigana(); this.render(); return; }
      if (item.id === 'translation') {
        this.busy = true; this.render();
        try { await this.translate(); this._setStatusKey('quickActions.statusTranslationToggled', 'Translation requested / visibility toggled'); }
        catch (error) { this._setRawStatus(error.message); }
        finally { this.busy = false; this.render(); }
        return;
      }
      if (STUDY_ACTIONS.some(action => action.id === item.id)) {
        if (item.id === 'custom' && !this.question) {
          this._setStatusKey('quickActions.statusSetCustomQuestion', 'Set a custom question in Controller → Quick actions first.'); this.render(); return;
        }
        this.resultParent = this.view; this.view = 'result';
        this.resultActionId = item.id; this.resultTitle = item.label;
        this.resultIsLoading = true; this.result = _t('quickActions.explaining', null, 'Explaining…'); this.busy = true; this.render();
        this.explain({ mode: item.id, ...(item.id === 'custom' ? { question: this.question } : {}) });
        return;
      }
      this.busy = true; this.render();
      const generation = this.generation;
      try {
        const state = await this.runAction(item.id === 'pause-input' ? 'toggle-intake' : 'replay-audio');
        this.applyState(state);
        if (generation === this.generation) {
          if (item.id === 'pause-input') {
            this._setStatusKey(
              this.paused ? 'quickActions.statusInputPaused' : 'quickActions.statusInputResumed',
              this.paused ? 'Text input paused' : 'Text input resumed'
            );
          } else {
            this._setStatusKey('quickActions.statusReplayingAudio', 'Replaying latest audio');
          }
        }
      } catch (error) {
        if (generation === this.generation) this._setRawStatus(error.message);
      } finally {
        if (generation === this.generation) { this.busy = false; this.render(); }
      }
    }

    showResult(text) {
      if (!this.isOpen || this.view !== 'result') return false;
      this.resultIsLoading = false;
      this.result = String(text); this.busy = false; this.render(); return true;
    }

    render() {
      if (!this.document || !this.isOpen) return;
      if (!this.root) {
        this.root = this.document.createElement('section');
        this.root.id = 'gsm-quick-actions'; this.root.className = 'interactive';
        this.root.setAttribute('role', 'dialog');
        this.document.body.appendChild(this.root);
      }
      this.root.setAttribute('aria-label', _t('quickActions.title', null, 'Quick actions'));
      this.applyScale();
      this.root.replaceChildren();
      const make = (tag, className, text) => {
        const element = this.document.createElement(tag); element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
      };
      const header = make('header', 'quick-actions-header');
      const resultHeading = this.resultActionId
        ? (ACTIONS.find(action => action.id === this.resultActionId)?.label || this.resultTitle)
        : this.resultTitle;
      header.append(make('strong', '', this.view === 'result'
        ? resultHeading
        : this.view === 'translate'
          ? _t('quickActions.translateTitle', null, 'Translate & explain')
          : _t('quickActions.title', null, 'Quick actions')));
      const back = make('button', 'quick-actions-back', this.view === 'actions'
        ? _t('quickActions.close', null, 'Close')
        : _t('quickActions.back', null, 'Back'));
      back.type = 'button'; back.onclick = () => this.back(); header.append(back); this.root.append(header);
      if (this.view === 'result') {
        const resultText = this.resultIsLoading ? _t('quickActions.explaining', null, 'Explaining…') : this.result;
        this.content = make('div', 'quick-actions-result', resultText);
        this.content.setAttribute('aria-live', 'polite'); this.root.append(this.content);
      } else {
        const grid = make('div', 'quick-actions-grid');
        const items = this.items();
        items.forEach((item, index) => {
          const button = make('button', 'quick-actions-button', item.label);
          button.type = 'button'; button.dataset.action = item.id;
          button.classList.toggle('selected', index === this.selected);
          button.setAttribute('aria-current', index === this.selected ? 'true' : 'false');
          button.disabled = this.busy;
          button.onclick = () => { this.selected = index; void this.confirm(); };
          grid.append(button);
        });
        this.root.append(grid);
        if (!items.length) this.root.append(make('p', '', _t('quickActions.emptyHint', null, 'Choose your shortcuts in Controller → Quick actions.')));
        if (this.view === 'translate' && items[this.selected]?.id === 'custom') {
          this.root.append(make('p', 'quick-actions-question', this.question || _t('quickActions.noCustomQuestion', null, 'No custom question configured.')));
        }
        grid.children[this.selected]?.scrollIntoView?.({ block: 'nearest' });
      }
      const statusText = this.statusKey ? _t(this.statusKey, null, this.statusFallback) : this.status;
      const status = make('p', 'quick-actions-status', this.busy && this.view !== 'result'
        ? _t('quickActions.working', null, 'Working…')
        : statusText);
      status.setAttribute('role', 'status'); this.root.append(status);
      this.root.append(make('footer', '', this.hints || _t('quickActions.footerHints', null, 'D-pad / stick: move · Confirm: select · Back: return')));
    }
  }
  return {
    QuickActions,
    ACTIONS,
    STUDY_ACTIONS,
    DEFAULT_ACTIONS,
    normalizeActions,
    computeQuickActionsScale,
    QUICK_ACTIONS_SCALE_REF_WIDTH,
    QUICK_ACTIONS_SCALE_REF_HEIGHT,
    QUICK_ACTIONS_MIN_SCALE,
    QUICK_ACTIONS_MAX_SCALE,
  };
}));
