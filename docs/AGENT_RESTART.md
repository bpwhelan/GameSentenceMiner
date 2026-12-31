# Restarting GSM after agent changes

Agents can request a full desktop restart, including GSM's backend and managed
helpers, through the running app's authenticated local message bus.

Start GSM once from the checkout with `npm start` or `npm run start:optimized`.
Subsequent agent changes can use the command below from the repository root:

```powershell
npm run agent:restart -- --build --reason "The OCR fix is ready to try"
```

For agent handoff, add `--handoff`. The command returns after GSM accepts the
request and shows the warning, so the agent does not wait for the replacement
app or backend to start:

```powershell
npm run agent:restart -- --build --handoff --reason "The OCR fix is ready to try"
```

`--build` builds the desktop services, renderer and Tauri executable before asking GSM to
restart. If the build fails, the running app is left alone. Omit `--build` for
Python-only changes or when the necessary assets have already been built:

```powershell
npm run agent:restart -- --reason "The backend fix is ready to try"
```

The command:

1. Checks the running GSM instance and refuses to interrupt an update or installation.
2. Shows a desktop notification explaining the reason and waits 30 seconds by default.
   On Windows and macOS, choose **Restart Now** to restart early or **Cancel Restart**
   to keep the current app running. If neither action is chosen, the countdown restarts GSM.
3. If the restart is not cancelled, runs the normal shutdown cleanup, waiting for
   the backend, OCR, overlay, input service, and other managed processes. A cleanup
   failure prevents relaunch.
4. Relaunches the same app with its original arguments and normal startup settings.
5. By default, waits for the matching new app instance and its backend to be ready, then
   prints confirmation. GSM also shows a ready notification. With `--handoff`, the
   command returns after the warning is displayed and leaves the countdown and restart
   to GSM.

Without `--handoff`, the exit code is zero after readiness is confirmed or the
user cancels the restart. With `--handoff`, zero means GSM accepted the request
and displayed the warning. Failures and timeouts return a nonzero code; check the
message and GSM logs before retrying. A timeout does not kill the replacement
app. Concurrent requests share one warning and restart. If desktop notifications
cannot be delivered, GSM stays running.

```powershell
npm run agent:status
npm run agent:restart -- --delay 10 --timeout 180 --reason "New overlay behavior"
npm run agent:restart -- --help
```

`--delay` accepts 5–300 seconds (30 by default). `--timeout` includes the countdown and startup
(120 seconds by default). `--data-dir "C:\path\to\GSM-data"` overrides discovery;
normally the command resolves GSM's relocated data directory automatically.
For a launch using `-profile`, pass that profile folder with `--data-dir`.
See [Portable profiles](PORTABLE_PROFILES.md) for isolated development and language data.

Use `npm start` or `npm run start:optimized` for this workflow. `npm run dev` owns a watcher-driven restart loop
and is deliberately rejected, since rebuilding watched files could otherwise
restart the desktop before the warning. Manually started tools follow their normal
startup settings; this command does not promise to restore an unsaved UI session.
An independently launched overlay or other tool is outside the main app's managed
processes and must be restarted separately when its code changes.

## Local build space

Run `npm run check:space` to check the checkout and the target directory that
Cargo actually uses. Local desktop builds, checks, tests and development
preparation run this check automatically. CI skips it.

Below 8 GiB of free space on the checkout drive, GSM first removes obsolete
desktop launch snapshots. It preserves the current launch record, the Windows
launcher's source and one recent fallback. The check warns if either drive
still has less than 8 GiB free and stops the build below 2 GiB.

GSM also warns when Git reports at least 1 GiB of unrecognized object files,
even if the drive still has space. After any active Git commands finish,
run `git count-objects -vH` to check for leftover temporary files. Use
`npm run clean:rust -- --dry-run` to preview Rust cache cleanup.
The space check leaves Git objects and shared Cargo build files alone.

## Optimized local builds

Use `npm run start:optimized` to build and run the Windows, macOS, or Linux desktop
from this checkout with Cargo's release profile. The desktop, input server, and
Agent helper use release builds. The app uses your existing GSM profile and the
checkout's Python backend.

If GSM is already running from the checkout, stage the optimized build and use
the normal restart warning to switch over:

```powershell
npm run build:tauri:optimized
npm run agent:restart -- --handoff --reason "Optimized GSM build is ready"
```

`npm start` and `agent:restart -- --build` reuse the last successfully built
profile. To switch back, run `npm run build:tauri -- --debug` and restart GSM.
`npm run dev` always uses the debug profile and Vite hot reload.

## How restarts work

Development builds run the native Tauri executable; Node is used by the build and
development launcher scripts, not by the running desktop services. Each completed
native build is copied to an immutable directory under
`src-tauri/target/desktop-runs`, so a running Windows executable cannot block the
next build. The build also compiles the shared input/Sudachi helper and copies it
alongside the desktop executable. Development launches use that matching helper,
not older packaged copies left under `GSM_Overlay/input_server/bin`. The launcher
and development restart resolve the latest successful
build through its platform-specific pointer. On Windows, that immutable build
bootstraps a stable `desktop-runs/win32-<arch>-current` launch copy after the old
desktop process exits. Only the desktop executable is replaced there, preserving
the path Windows uses for tray visibility preferences. Its helpers run from the
matching immutable build recorded in `build-source.txt`. Detached game hooks may
outlive the desktop; their executables are never overwritten during relaunch.
Older helper copies left in the stable folder are ignored. You may need to pin
the tray icon once after first switching to this path; subsequent builds reuse
it. Building while GSM runs still only writes to the immutable build directory.
The Agent/Frida helper is prepared as a separate local ZIP during development.
Immutable desktop builds contain its pinned `agent-runtime.json`; first use
verifies and installs it into the shared `texthook/frida` cache. Detached sessions
keep their cached executable when a later desktop build selects a new runtime.
If another desktop instance is using the stable copy, close that desktop before
launching a different build; a detached game-hook helper no longer blocks it.

Installed apps restart their own
installed executable. Neither launch path starts Electron.

The backend stops first so its replay-buffer manager cannot restart OBS outputs.
GSM then stops active recording and replay buffering through OBS WebSocket and
waits for both outputs to become inactive. Recording has up to 30 seconds to
finalize, followed by up to 15 seconds for output status to settle. An active
stream or an unavailable WebSocket connection prevents automatic OBS shutdown.
Managed OBS then receives a normal close request and has up to 10 seconds to save and
exit. A confirmation dialog or failed shutdown cancels the restart; GSM leaves
OBS running instead of force-killing it. Scene collections, recording profiles,
and their related GSM settings are snapshotted under `<GSM data directory>/backup/obs`
before startup changes and shutdown, and again after OBS exits. The newest 20
snapshots are retained. Each includes a `snapshot.json` file listing its contents.

The command does not sync or build Yomitan or regenerate Hachidori. Follow those
repository workflows first when applicable. `--build` only targets a
development app running from this checkout; it will not claim local changes were
loaded by an installed or different copy of GSM.

## Local protocol

The running desktop publishes `<GSM data directory>/electron/agent-control.json`
with an instance ID, PID, app path, and the current loopback message-bus connection.
This file contains a per-launch credential: do not print it or commit it. Status
output intentionally omits the credential. No public HTTP control endpoint is added.

Authenticated bus requests to `main` use `app.agent.status` and `app.agent.restart`.
Restart accepts `{ "reason": "Changes ready", "delaySeconds": 30 }` and replies with
`requestId`, `restartAt`, and `reason`. Readiness must come from a **different**
instance whose `restartId` matches that request. The provided command handles
discovery, authentication, acknowledgements, and readiness checks.
