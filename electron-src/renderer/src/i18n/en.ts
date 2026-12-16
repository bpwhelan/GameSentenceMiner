import ankiGrouping from "./locales/en/ankiGrouping.json";
import app from "./locales/en/app.json";
import captureWizard from "./locales/en/captureWizard.json";
import cardReview from "./locales/en/cardReview.json";
import changelog from "./locales/en/changelog.json";
import gameBackground from "./locales/en/gameBackground.json";
import gameLauncher from "./locales/en/gameLauncher.json";
import gamePrivileges from "./locales/en/gamePrivileges.json";
import home from "./locales/en/home.json";
import install from "./locales/en/install.json";
import launcher from "./locales/en/launcher.json";
import lunaAlreadyAttached from "./locales/en/lunaAlreadyAttached.json";
import mining from "./locales/en/mining.json";
import nativeDialogs from "./locales/en/nativeDialogs.json";
import nativeReplay from "./locales/en/nativeReplay.json";
import obsUpdates from "./locales/en/obsUpdates.json";
import ocr from "./locales/en/ocr.json";
import onboarding from "./locales/en/onboarding.json";
import reader from "./locales/en/reader.json";
import remoteCapture from "./locales/en/remoteCapture.json";
import sceneSwitcher from "./locales/en/sceneSwitcher.json";
import sceneSwitcherPicker from "./locales/en/sceneSwitcherPicker.json";
import screenshotSelector from "./locales/en/screenshotSelector.json";
import sentenceExclusions from "./locales/en/sentenceExclusions.json";
import settings from "./locales/en/settings.json";
import speechRecognition from "./locales/en/speechRecognition.json";
import stats from "./locales/en/stats.json";
import textProcessing from "./locales/en/textProcessing.json";
import texthook from "./locales/en/texthook.json";
import wizard from "./locales/en/wizard.json";

export const enMessages = {
  ankiGrouping,
  app,
  captureWizard,
  cardReview,
  changelog,
  gameBackground,
  gameLauncher,
  gamePrivileges,
  home,
  install,
  launcher,
  lunaAlreadyAttached,
  mining,
  nativeDialogs,
  nativeReplay,
  obsUpdates,
  ocr,
  onboarding,
  reader,
  remoteCapture,
  sceneSwitcher,
  sceneSwitcherPicker,
  screenshotSelector,
  sentenceExclusions,
  settings,
  speechRecognition,
  stats,
  textProcessing,
  texthook,
  wizard,
} as const;

export type TranslationCatalog = typeof enMessages;
export type TranslationNamespace = keyof TranslationCatalog;

type LeafPaths<T, Prefix extends string = ""> = {
  [K in keyof T & string]: T[K] extends string
    ? `${Prefix}${K}`
    : T[K] extends Record<string, unknown>
      ? LeafPaths<T[K], `${Prefix}${K}.`>
      : never;
}[keyof T & string];

export type TranslationKey = LeafPaths<TranslationCatalog>;
export type NamespaceKey<N extends TranslationNamespace> = LeafPaths<TranslationCatalog[N]>;
export type TranslationKeyInput = TranslationKey | (string & {});
export type TranslationVars = Record<string, string | number>;
export type TranslateFn = (key: TranslationKeyInput, vars?: TranslationVars) => string;
export type NamespaceTranslateFn<N extends TranslationNamespace> = (
  key: NamespaceKey<N>,
  vars?: TranslationVars,
) => string;
