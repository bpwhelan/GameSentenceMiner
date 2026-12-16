// Home is another view of the existing bindings, not a second settings store.
// Clone only the input/select; the detailed control keeps its ID and behavior.
(function (global) {
  "use strict";

  const _t = (key, vars, fallback) => {
    const i18n = global.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== "string") return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  };

  const checked = (id) => document.getElementById(id)?.checked === true;
  const value = (id) => document.getElementById(id)?.value;
  const field = (id, enLabel, enHelp = "", options = {}) => ({
    id,
    labelKey: `home.fields.${id}.label`,
    enLabel,
    helpKey: enHelp ? options.helpKey || `home.fields.${id}.help` : "",
    enHelp,
    ...options,
  });
  const isLinux = window.gsmEnv?.platform === "linux";
  const sections = [
    {
      id: "activation",
      titleKey: "home.sections.activation.title",
      enTitle: "Interaction",
      page: "interaction-mouse",
      fields: [
        field(
          "textHoverClickThrough",
          "Click through overlay text",
          isLinux
            ? "Send clicks over game text directly to the game. Turn this off for hover lookups on Linux."
            : "Overlay text accepts clicks by default. Turn this on to send clicks to the game while keeping hover lookups.",
          {
            inlineHelp: true,
            helpKey: isLinux ? "home.fields.textHoverClickThrough.helpLinux" : "home.fields.textHoverClickThrough.help",
          },
        ),
        field("manualMode", "Push to show", "Keep the overlay out of the way until you activate it."),
        field("manualModeType", "Activation", "", {
          when: () => checked("manualMode"),
          optionLabelSpecs: {
            hold: ["home.fields.manualModeType.options.hold", "Hold to show"],
            hybrid: ["home.fields.manualModeType.options.hybrid", "Hybrid · keep open during lookups"],
            toggle: ["home.fields.manualModeType.options.toggle", "Toggle to show"],
          },
        }),
        field(
          "showHotkey",
          "Show / hide shortcut",
          "Click the field, then press your keys. Avoid Ctrl if your game uses it to skip text.",
        ),
        field("manualModeInactiveBehavior", "When inactive", "", {
          when: () => checked("manualMode"),
          optionLabelSpecs: {
            "hide-overlay": ["home.fields.manualModeInactiveBehavior.options.hide-overlay", "Hide overlay"],
            "disable-interaction": [
              "home.fields.manualModeInactiveBehavior.options.disable-interaction",
              "Keep text visible",
            ],
          },
        }),
      ],
      links: [
        ["interaction-mouse", "home.links.mouseAndText", "Mouse & text settings →"],
        ["interaction-reveal", "home.links.pushToShow", "Push to show settings →"],
      ],
      warning: "manual",
    },
    {
      id: "capture",
      titleKey: "home.sections.capture.title",
      enTitle: "Capture source",
      page: "capture-source",
      fields: [
        field(
          "reuse_ocr_positions",
          "Use GSM OCR text and positions",
          "Skip the overlay scan when GSM OCR supplies text positions. Turn off to scan for additional text.",
          { inlineHelp: true },
        ),
        field("engine_v2", "Overlay scan engine"),
        field(
          "use_overlay_area_config",
          "Use saved overlay areas",
          "Limit overlay text to the areas saved for this game. The OCR tab has separate areas for sentence capture.",
          { inlineHelp: true },
        ),
        field("monitor_to_capture", "Capture monitor"),
      ],
      actions: [["selectOcrAreaButton", "home.actions.editOcrAreas", "Edit overlay OCR areas…"]],
    },
    {
      id: "readings",
      titleKey: "home.sections.readings.title",
      enTitle: "Readings & display",
      page: "reading-readings",
      fields: [
        field("showFurigana", "Show furigana / pinyin"),
        field("furiganaWordFilter", "Show furigana for", "", {
          when: () => checked("showFurigana") && value("readingLanguage") !== "chinese",
        }),
        field("readingLanguage", "Reading language"),
        field("showTextIndicators", "Subtle borders around captured text"),
      ],
      links: [
        ["reading-readings", "home.links.readingSettings", "Reading settings →"],
        ["reading-indicators", "home.links.displaySettings", "Display settings →"],
      ],
    },
    {
      id: "dictionary",
      titleKey: "home.sections.dictionary.title",
      enTitle: "Dictionary",
      page: "system-dictionary",
      fields: [
        field("dictionaryReaderSelection", "Lookup dictionary", "Changing readers restarts the overlay.", {
          inlineHelp: true,
        }),
      ],
      actions: [["openDictionarySettings", "home.actions.openDictionarySettings", "Yomitan Settings"]],
      links: [["reading-jiten", "home.links.jitenSettings", "Jiten settings →"]],
    },
  ].filter((section) => window.gsmEnv?.shell !== "tauri" || section.id !== "dictionary");

  const getFieldLabel = (config) => _t(config.labelKey, null, config.enLabel);
  const getFieldHelp = (config) => (config.helpKey ? _t(config.helpKey, null, config.enHelp) : "");

  const shortcuts = [];
  const fieldConfigById = new Map(sections.flatMap((section) => section.fields.map((config) => [config.id, config])));
  const localizedNodes = [];
  let rendered = false;
  let refreshPending = false;

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function trackLocalized(el, key, fallback) {
    el.textContent = _t(key, null, fallback);
    localizedNodes.push({ el, key, fallback });
    return el;
  }

  function labelOptions(control, config) {
    if (!config.optionLabelSpecs) return;
    for (const option of control.options) {
      const spec = config.optionLabelSpecs[option.value];
      if (spec) {
        option.setAttribute("data-i18n", spec[0]);
        option.textContent = _t(spec[0], null, spec[1]);
      }
    }
  }

  function makeField(config) {
    const source = document.getElementById(config.id);
    const definition = SETTING_BINDING_DEFINITIONS.find((binding) => binding.selectors.includes(`#${config.id}`));
    if (!source || !definition || ["gamepad-binding", "keyboard-binding"].includes(definition.kind)) {
      throw new Error(`Home setting has no reusable binding: ${config.id}`);
    }
    const control = source.cloneNode(true);
    control.id = `home-${source.id}`;
    control.dataset.settingAlias = definition.key;
    control.removeAttribute("style");
    control.removeAttribute("onchange");
    control.removeAttribute("aria-describedby");
    labelOptions(control, config);
    const label = element("label", "home-field");
    label.htmlFor = control.id;
    const copy = element("span", "label-text");
    const titleNode = document.createTextNode(getFieldLabel(config));
    copy.append(titleNode);
    let helpEl = null;
    if (config.helpKey) {
      helpEl = element("span", "home-field-help", getFieldHelp(config));
      if (config.inlineHelp) helpEl.dataset.helpInline = "";
      helpEl.id = `${control.id}-help`;
      control.setAttribute("aria-describedby", helpEl.id);
      copy.append(helpEl);
    }
    label.append(copy, control);
    shortcuts.push({
      config,
      source,
      control,
      label,
      titleNode,
      helpEl,
      key: definition.key,
      options: source.innerHTML,
    });
    return label;
  }

  function link(page, key, fallback) {
    const button = element("button", "home-detail-link");
    button.type = "button";
    button.dataset.openPage = page;
    return trackLocalized(button, key, fallback);
  }

  function makeSection(section) {
    const card = element("section", "setting-group home-card");
    card.dataset.tab = "overview";
    card.id = `home-section-${section.id}`;
    const header = element("div", "home-card-header");
    const heading = trackLocalized(element("h4"), section.titleKey, section.enTitle);
    heading.id = `home-heading-${section.id}`;
    card.setAttribute("aria-labelledby", heading.id);
    header.append(heading);
    card.append(header);
    const fields = element("div", "home-card-fields");
    section.fields.forEach((config) => fields.append(makeField(config)));
    card.append(fields);
    if (section.warning) {
      const warning = element("p", "home-warning");
      warning.id = "homeManualWarning";
      warning.setAttribute("role", "status");
      card.append(warning);
    }
    const footer = element("div", "home-card-actions");
    for (const [id, key, fallback] of section.actions || []) {
      const button = element("button", "home-action");
      button.type = "button";
      button.dataset.homeAction = id;
      if (id === "openDictionarySettings") {
        button.dataset.dictionarySettingsLabel = "";
        button.textContent = _t(key, null, fallback);
      } else {
        trackLocalized(button, key, fallback);
      }
      button.addEventListener("click", () => document.getElementById(id)?.click());
      footer.append(button);
    }
    for (const [page, key, fallback] of section.links || []) footer.append(link(page, key, fallback));
    if (!section.links) footer.append(link(section.page, "home.links.allSettings", "All settings →"));
    card.append(footer);
    return card;
  }

  function render() {
    const mount = document.getElementById("settingsHome");
    if (!mount || rendered) return;
    rendered = true;
    const context = element("div", "home-context");
    const profile = element("span", "home-profile");
    profile.append(trackLocalized(element("span"), "home.activeProfile", "Active Profile"));
    const name = element("strong", "", "Default");
    name.id = "homeProfileName";
    profile.append(name);
    context.append(profile);
    const status = element("span", "home-current-setup");
    status.id = "homeCurrentSetup";
    const actions = element("div", "home-primary-actions");
    actions.append(link("system-profiles", "home.links.manageProfiles", "Manage Profiles →"));
    context.append(status, actions);
    const presets = element("section", "setting-group home-presets");
    presets.dataset.tab = "overview";
    presets.id = "overlayPresetsGroup";
    const header = element("div", "home-presets-heading");
    header.append(trackLocalized(element("h4"), "home.quickSetup", "Quick Setup"));
    const modes = element("div", "preset-cards home-mode-cards");
    modes.id = "overlayPresetCards";
    const recipesRow = element("div", "home-recipes-row");
    const recipesLabel = trackLocalized(element("span", "home-recipes-heading"), "home.presets", "Presets");
    const recipes = element("div", "home-recipe-cards");
    recipes.id = "overlayRecipeCards";
    recipesRow.append(recipesLabel, recipes);
    const presetStatus = element("p", "home-preset-status");
    presetStatus.id = "homePresetStatus";
    presetStatus.setAttribute("role", "status");
    presets.append(header, modes, recipesRow, presetStatus);
    const grid = element("div", "home-settings-grid");
    grid.append(...sections.map(makeSection));
    mount.append(context, presets, grid);
    const observer = new MutationObserver(refresh);
    for (const { source } of shortcuts)
      observer.observe(source, {
        attributes: true,
        attributeFilter: ["disabled", "readonly"],
        childList: source.tagName === "SELECT",
        subtree: source.tagName === "SELECT",
      });
    window.addEventListener("beforeunload", () => observer.disconnect(), { once: true });
    refresh();
  }

  function refresh() {
    if (!rendered || refreshPending) return;
    refreshPending = true;
    // A profile applies many bindings in one batch. Update the dashboard once,
    // after all values and their dependent controls have settled.
    queueMicrotask(() => {
      refreshPending = false;
      if (global.document?.getElementById("settingsHome")) refreshPresentation();
    });
  }

  function refreshLocale() {
    if (!rendered) return;
    for (const { el, key, fallback } of localizedNodes) {
      el.textContent = _t(key, null, fallback);
    }
    for (const entry of shortcuts) {
      entry.titleNode.textContent = getFieldLabel(entry.config);
      if (entry.helpEl) entry.helpEl.textContent = getFieldHelp(entry.config);
      if (entry.source.tagName === "SELECT") {
        if (entry.source.innerHTML !== entry.options) {
          entry.options = entry.source.innerHTML;
          entry.control.replaceChildren(...Array.from(entry.source.options, (option) => option.cloneNode(true)));
          entry.control.value = String(settingBindingState.get(entry.key) ?? entry.source.value);
        }
        labelOptions(entry.control, entry.config);
      }
    }
    if (global.document?.getElementById("settingsHome")) refreshPresentation();
  }

  function refreshPresentation() {
    for (const entry of shortcuts) {
      const { source, control, label, config } = entry;
      control.disabled = source.disabled;
      label.hidden = config.when ? !config.when() : false;
      if (source.tagName === "SELECT" && source.innerHTML !== entry.options) {
        entry.options = source.innerHTML;
        control.replaceChildren(...Array.from(source.options, (option) => option.cloneNode(true)));
        labelOptions(control, config);
        control.value = String(settingBindingState.get(entry.key) ?? source.value);
      }
    }
    document.querySelectorAll("[data-home-action]").forEach((button) => {
      button.disabled = document.getElementById(button.dataset.homeAction)?.disabled === true;
    });
    document.getElementById("homeProfileName").textContent = overlayProfileState.currentGSMProfileName;
    const activation = checked("manualMode")
      ? _t(
          "home.manualSetupSummary",
          {
            mode:
              document.getElementById("home-manualModeType").selectedOptions[0]?.textContent ||
              _t("home.fields.manualModeType.options.hold", null, "Hold to show"),
            hotkey: value("showHotkey") || _t("home.setShortcut", null, "Set a shortcut"),
          },
          "{mode} · {hotkey}",
        )
      : _t("home.overlayAlwaysAvailable", null, "Overlay always available");
    document.getElementById("homeCurrentSetup").textContent = activation;
    const warning = document.getElementById("homeManualWarning");
    const messages = [
      "manual-hotkey-platform-warning",
      "manual-hotkey-runtime-warning",
      "manual-hotkey-mouse-hold-warning",
    ]
      .map((id) => document.getElementById(id))
      .filter((el) => el && el.style.display !== "none" && el.textContent);
    warning.textContent = messages
      .map((el) =>
        el.dataset.warningKind === "electron-hold" || el.textContent.startsWith("Electron hold mode")
          ? _t(
              "home.electronHoldWarning",
              null,
              "If holding the shortcut is unreliable in your game, choose Toggle instead.",
            )
          : el.textContent,
      )
      .join(" ");
    warning.hidden = !checked("manualMode") || !warning.textContent;
  }

  function searchTermsFor(id) {
    const config = fieldConfigById.get(id);
    if (!config) return "";
    const enTerms = `${config.enLabel} ${config.enHelp}`;
    const locTerms = `${getFieldLabel(config)} ${getFieldHelp(config)}`;
    return enTerms === locTerms ? enTerms : `${enTerms} ${locTerms}`;
  }

  global.GSMSettingsHome = { render, refresh, refreshLocale, searchTermsFor };
})(window);
