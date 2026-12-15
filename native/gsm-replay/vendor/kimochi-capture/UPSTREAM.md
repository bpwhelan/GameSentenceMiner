# Kimochi capture adapters

Source: https://github.com/hamstu/kimochi/tree/d9356175d3c4011f8f261cac0c7dacc183d8e8a8/capture-core

Copyright belongs to the Kimochi contributors. Distributed under GPL-3.0-only;
the complete upstream license is in LICENSE. GSM's separate capture executable
is also GPL-3.0-only. The other GSM components retain their existing licenses.

This directory is a pinned source dependency, not the old GSM capture branch.
GSM's protocol, recorder, replay export, configuration and integration are new.

Local changes:
- Use GSM's physical window client bounds for WGC frames, crops and previews.
- Copy a saved crop into a region-sized staging texture before CPU readback. Full-source OCR and preview requests keep their own bounded capture session.
- Share the recorder's immutable RGBA frame across reads of the same WGC surface and window geometry.
- Expose the validated Windows recording handle to the direct D3D11 recorder so both capture paths apply the same ownership, visibility, and source-loss checks.
- Include Win32 and X11 window classes in the source catalog for window matching.
- List Windows game surfaces owned by a hidden or zero-size helper window.
- Identify Wine and Proton windows by the guest executable when the loader exposes it.
- Omit Kimochi's text observer (GSM owns OCR).
- Report a known off-screen window separately from capture failures. Release
  the Windows graphics capture session while the window is minimized or cloaked.
- Request Windows borderless access for recording and previews; retain the system
  border when Windows does not support or permit removing it.
- Windows audio requires an explicit target process, uses INCLUDE_TARGET_PROCESS_TREE,
  and has no endpoint/desktop fallback, including environment-variable overrides.

Review upstream changes before updating this snapshot. Preserve these restrictions.
