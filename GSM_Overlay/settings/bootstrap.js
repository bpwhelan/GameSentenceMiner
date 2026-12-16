// All classic scripts share the existing settings bindings. Initialize only
// after their definitions and the complete control markup have loaded.
(function captureEnglishSearchText() {
  const enMap = window.__gsmEnSearchText || (window.__gsmEnSearchText = new WeakMap());
  document
    .querySelectorAll(".setting-group h4, .setting-group h5, .setting-group summary, .setting-group label, .setting-group .label-row")
    .forEach((node) => {
      if (!enMap.has(node)) enMap.set(node, node.textContent || "");
    });
})();
window.GSMOverlayI18n?.apply?.(document);
GSMSettingsHome.render();
initializeSettingBindings();
syncDisableInteractionSubOptionsUi();
updateControllerActivationFieldState();
updateTokenizerBackendFieldState();
initializeSettingsTabs();
renderOverlayPresetCards();
void applyPlatformSpecifics();
initializeSettingsInputs();

function refreshOverlaySettingsLocale() {
  window.GSMOverlayI18n?.apply?.(document);
  window.GSMSettingsNavigation?.refreshLocale?.();
  if (typeof refreshSettingsWindowLocale === "function") refreshSettingsWindowLocale();
  if (typeof refreshSettingsBindingsLocale === "function") refreshSettingsBindingsLocale();
  if (typeof renderOverlayPresetCards === "function") renderOverlayPresetCards();
  if (typeof refreshOverlayPresetStatusLocale === "function") refreshOverlayPresetStatusLocale();
  window.GSMSettingsHome?.refreshLocale?.();
  window.GSMQuickActionsSettings?.refresh?.();
  if (typeof refreshSettingsFeaturesLocale === "function") refreshSettingsFeaturesLocale();
  if (typeof refreshSettingsInputsLocale === "function") refreshSettingsInputsLocale();
  window.GSMVitaModelSettings?.refreshLocale?.();
  window.GSMMeikiModelSettings?.refreshLocale?.();
  window.GSMVnGuideSettings?.refreshLocale?.();
  window.GSMSettingsEnhancer?.refreshLocale?.();
}
window.refreshOverlaySettingsLocale = refreshOverlaySettingsLocale;
if (window.GSMOverlayI18n && typeof window.GSMOverlayI18n.onChange === "function") {
  window.GSMOverlayI18n.onChange(refreshOverlaySettingsLocale);
}

ipcRenderer.send("overlay-settings-ready");
