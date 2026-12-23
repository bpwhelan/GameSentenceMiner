import test from "node:test";
import assert from "node:assert/strict";

import {
  renderPrereleaseBody,
  renderStableReleaseBody,
} from "./render-release-body.mjs";

test("renderStableReleaseBody includes only user-facing downloads", () => {
  const body = renderStableReleaseBody({
    repo: "bpwhelan/GameSentenceMiner",
    version: "2026.4.2",
  });

  assert.match(body, /\| Windows \| \[GameSentenceMiner-Setup-2026\.4\.2\.exe\]/);
  assert.match(
    body,
    /\| Windows \(unpacked\) \| \[GameSentenceMiner-2026\.4\.2-win-unpacked\.zip\]/
  );
  assert.match(body, /\| Linux \| \[GameSentenceMiner-2026\.4\.2\.AppImage\]/);
  assert.match(body, /\| macOS \(Apple Silicon\) \| \[GameSentenceMiner-2026\.4\.2-arm64\.dmg\]/);
  assert.doesNotMatch(body, /macOS \(Intel\)|-x64\.dmg/);
});

test("renderPrereleaseBody warns users away from prereleases", () => {
  const body = renderPrereleaseBody({
    repo: "bpwhelan/GameSentenceMiner",
    version: "2026.4.3-beta.1",
  });

  assert.match(body, /\*\*Development prerelease\*\*/);
  assert.match(body, /not the latest stable release/);
  assert.match(body, /should only be downloaded if you know what you are doing/);
  assert.match(
    body,
    /https:\/\/github\.com\/bpwhelan\/GameSentenceMiner\/releases\/latest/
  );
  assert.match(body, /\| Windows \| \[GameSentenceMiner-Setup-2026\.4\.3-beta\.1\.exe\]/);
  assert.match(
    body,
    /\| Windows \(unpacked\) \| \[GameSentenceMiner-2026\.4\.3-beta\.1-win-unpacked\.zip\]/
  );
});

test("renderStableReleaseBody appends bundled changelog with release image URLs", () => {
  const body = renderStableReleaseBody({
    repo: "bpwhelan/GameSentenceMiner",
    version: "2026.6.15",
  });

  assert.match(body, /## What's Changed/);
  assert.match(body, /Desktop Update Notes/);
  assert.match(
    body,
    /https:\/\/github\.com\/bpwhelan\/GameSentenceMiner\/releases\/download\/v2026\.6\.15\/changelog-assets-2026\.6\.15-2026\.6\.15-gsm-ready\.png/
  );
});

test("published preview notes explain the first install and link to the matching installer", () => {
  const version = "2026.11.1-preview.2";
  const notes = renderPrereleaseBody({ version });
  assert.match(notes, /receive future previews through GSM’s beta update setting/);
  assert.match(notes, /portable preview ZIPs require this manual step/);
  assert.match(notes, /GSM now uses Tauri/);
  assert.match(notes, /installing the new desktop, removing Electron/);
  assert.doesNotMatch(notes, /alongside Electron/i);
  assert.ok(notes.includes(`/releases/download/v${version}/GameSentenceMiner-Setup-${version}.exe`));
});

test("beta and preview downloads list only Apple silicon for macOS", () => {
  for (const version of ["2026.11.2-beta.13", "2026.11.2-preview.1"]) {
    const body = renderPrereleaseBody({version});
    assert.ok(body.includes(`GameSentenceMiner-${version}-arm64.dmg`));
    assert.doesNotMatch(body, /macOS \(Intel\)|-x64\.dmg|Building asynchronously/);
  }
});
