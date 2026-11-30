# Kimochi capture adapters

Source: https://github.com/hamstu/kimochi/tree/d9356175d3c4011f8f261cac0c7dacc183d8e8a8/capture-core

Copyright belongs to the Kimochi contributors. Distributed under GPL-3.0-only;
the complete upstream license is in LICENSE. GSM's separate capture executable
is also GPL-3.0-only. The other GSM components retain their existing licenses.

This directory is a pinned source dependency, not the old GSM capture branch.
GSM's protocol, recorder, replay export, configuration and integration are new.

Local changes:
- Include Win32 and X11 window classes in the source catalog for window matching.
- Identify Wine and Proton windows by the guest executable when the loader exposes it.
- Omit Kimochi's text observer (GSM owns OCR).
- Report a known off-screen window separately from capture failures. Release
  the Windows graphics capture session while the window is minimized or cloaked.
- Request Windows borderless access for recording and previews; retain the system
  border when Windows does not support or permit removing it.
- Windows audio requires an explicit target process, uses INCLUDE_TARGET_PROCESS_TREE,
  and has no endpoint/desktop fallback, including environment-variable overrides.

Review upstream changes before updating this snapshot. Preserve these restrictions.
