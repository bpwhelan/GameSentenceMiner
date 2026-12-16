import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');

const LOCALES = ['en', 'ja', 'ukr', 'zh', 'ko', 'es'];
const RESOURCE_LOCALES = {
  en: 'en_us',
  ja: 'ja_jp',
  ukr: 'ukr_ua',
  zh: 'zh_cn',
  ko: 'ko_kr',
  es: 'es_es',
};

function flatten(obj, prefix = '') {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flatten(v, key));
    }
  }
  return out;
}

function getVars(str) {
  if (typeof str !== 'string') return [];
  return [...new Set([...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

function walk(dir, filter) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p, filter));
    else if (filter(p, entry.name)) out.push(p);
  }
  return out;
}

const errors = [];

function checkParity(suiteName, enFlat, localeMaps) {
  const enKeys = Object.keys(enFlat);
  for (const [key, val] of Object.entries(enFlat)) {
    if (typeof val !== 'string' || !val.trim()) {
      errors.push(`[${suiteName}] en has empty value for key "${key}"`);
    }
  }
  for (const [code, flat] of Object.entries(localeMaps)) {
    if (code === 'en') continue;
    const missing = enKeys.filter((k) => !(k in flat));
    const extra = Object.keys(flat).filter((k) => !(k in enFlat));
    if (missing.length) {
      errors.push(
        `[${suiteName}] ${code} is missing ${missing.length} key(s): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' ...' : ''}`,
      );
    }
    if (extra.length) {
      errors.push(
        `[${suiteName}] ${code} has ${extra.length} extra key(s): ${extra.slice(0, 8).join(', ')}${extra.length > 8 ? ' ...' : ''}`,
      );
    }
    for (const key of enKeys) {
      if (!(key in flat)) continue;
      if (typeof flat[key] !== 'string' || !flat[key].trim()) {
        errors.push(`[${suiteName}] ${code} has empty value for "${key}"`);
        continue;
      }
      const enVars = getVars(enFlat[key]);
      const locVars = getVars(flat[key]);
      if (enVars.join(',') !== locVars.join(',')) {
        errors.push(
          `[${suiteName}] ${code} placeholder mismatch on "${key}": expected {${enVars.join(',')}}, got {${locVars.join(',')}}`,
        );
      }
    }
  }
}

// 1. Renderer split-namespace locales
const rendererLocalesDir = path.join(root, 'electron-src/renderer/src/i18n/locales');
const enNamespaces = fs
  .readdirSync(path.join(rendererLocalesDir, 'en'))
  .filter((f) => f.endsWith('.json'))
  .sort();

const rendererMaps = {};
for (const code of LOCALES) {
  const dir = path.join(rendererLocalesDir, code);
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  if (files.join(',') !== enNamespaces.join(',')) {
    errors.push(`[renderer] ${code} namespace files differ from en`);
  }
  const flat = {};
  for (const file of files) {
    const ns = file.replace(/\.json$/, '');
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    Object.assign(flat, flatten(parsed, ns));
  }
  rendererMaps[code] = flat;
}
checkParity('renderer', rendererMaps.en, rendererMaps);

// Check static t("...") calls in renderer source against en keys
const rendererSrc = path.join(root, 'electron-src/renderer/src');
const rendererFiles = walk(
  rendererSrc,
  (p, name) =>
    /\.(ts|tsx)$/.test(name) &&
    !/\.test\.(ts|tsx)$/.test(name) &&
    !name.endsWith('.d.ts') &&
    !p.includes(`${path.sep}i18n${path.sep}`),
);
let checkedStaticCalls = 0;
for (const file of rendererFiles) {
  const code = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const rel = path.relative(root, file).replace(/\\/g, '/');
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 't' &&
      node.arguments.length >= 1
    ) {
      const arg = node.arguments[0];
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        checkedStaticCalls++;
        if (!(arg.text in rendererMaps.en)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          errors.push(`[renderer-ref] ${rel}:${line} references unknown key "${arg.text}"`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

// 2. Resources mining field locales
const resourcesDir = path.join(root, 'resources/locales');
const resourceMaps = {};
for (const [code, fileBase] of Object.entries(RESOURCE_LOCALES)) {
  const parsed = JSON.parse(fs.readFileSync(path.join(resourcesDir, `${fileBase}.json`), 'utf8'));
  resourceMaps[code] = flatten(parsed);
}
checkParity('resources', resourceMaps.en, resourceMaps);

// 3. Tauri desktop tray/menu locales
const tauriLocalesDir = path.join(root, 'src-tauri/locales');
const tauriMaps = {};
for (const code of LOCALES) {
  const parsed = JSON.parse(fs.readFileSync(path.join(tauriLocalesDir, `${code}.json`), 'utf8'));
  tauriMaps[code] = flatten(parsed);
}
checkParity('tauri', tauriMaps.en, tauriMaps);

// 4. GSM Overlay locales + HTML attribute references + bundle freshness
const overlayLocalesDir = path.join(root, 'GSM_Overlay/locales');
if (fs.existsSync(path.join(overlayLocalesDir, 'en.json'))) {
  const overlayMaps = {};
  const overlayRaw = {};
  for (const code of LOCALES) {
    const filePath = path.join(overlayLocalesDir, `${code}.json`);
    if (!fs.existsSync(filePath)) {
      errors.push(`[overlay] Missing locale file GSM_Overlay/locales/${code}.json`);
      continue;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    overlayRaw[code] = parsed;
    overlayMaps[code] = flatten(parsed);
  }
  checkParity('overlay', overlayMaps.en, overlayMaps);

  // Verify bundle.js is in sync with GSM_Overlay/locales/*.json
  const bundlePath = path.join(overlayLocalesDir, 'bundle.js');
  if (!fs.existsSync(bundlePath)) {
    errors.push('[overlay] Missing GSM_Overlay/locales/bundle.js (run `npm run sync:overlay-i18n`)');
  } else {
    const expectedLine = `globalThis.__GSM_OVERLAY_LOCALES__ = ${JSON.stringify(overlayRaw)};`;
    const bundleContent = fs.readFileSync(bundlePath, 'utf8');
    if (!bundleContent.includes(expectedLine)) {
      errors.push('[overlay] GSM_Overlay/locales/bundle.js is out of sync (run `npm run sync:overlay-i18n`)');
    }
  }

  // Verify all data-i18n* attributes in GSM_Overlay/*.html exist in overlay en.json
  const overlayHtmlFiles = fs
    .readdirSync(path.join(root, 'GSM_Overlay'))
    .filter((f) => f.endsWith('.html'));
  for (const htmlName of overlayHtmlFiles) {
    const content = fs.readFileSync(path.join(root, 'GSM_Overlay', htmlName), 'utf8');
    for (const m of content.matchAll(/data-i18n(?:-(?:lead|html|placeholder|title|aria-label))?="([^"]+)"/g)) {
      if (!(m[1] in overlayMaps.en)) {
        errors.push(`[overlay-html] GSM_Overlay/${htmlName} references unknown key "${m[1]}"`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`i18n check failed with ${errors.length} error(s):`);
  for (const err of errors) console.error('  -', err);
  process.exit(1);
}

console.log(
  `i18n check passed: renderer (${Object.keys(rendererMaps.en).length} keys x ${LOCALES.length}, ${checkedStaticCalls} static refs), ` +
    `resources (${Object.keys(resourceMaps.en).length} keys x ${LOCALES.length}), ` +
    `tauri (${Object.keys(tauriMaps.en).length} keys x ${LOCALES.length})` +
    (fs.existsSync(path.join(overlayLocalesDir, 'en.json'))
      ? `, overlay (${Object.keys(flatten(JSON.parse(fs.readFileSync(path.join(overlayLocalesDir, 'en.json'), 'utf8')))).length} keys x ${LOCALES.length})`
      : ''),
);
