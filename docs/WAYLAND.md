# Wayland overlay

GSM routes overlay keyboard shortcuts through the XDG Desktop Portal on Wayland. The compositor owns the bindings and sends both `Activated` and `Deactivated` events, so Push-to-Show can follow the real key press and release without a global keyboard hook.

On KDE Plasma, the shortcut chooser may appear as a System Settings page rather than a conventional permission dialog. GSM's entries are listed under the application's desktop-file name. Overlay Settings shows the active desktop binding under **Push to Show**. To assign or change it, open **System Settings → Keyboard → Shortcuts → GameSentenceMiner**, select **Show the GameSentenceMiner overlay**, and apply the change.

On compositors that support layer shell, GSM uses the GTK 3 library `libgtk-layer-shell.so.0` to place the reading overlay above the game on the selected monitor. If the library or protocol is unavailable, GSM uses a regular window.

## Automatic mouse lookups on Linux

Push to Show is the Linux default. To look up words on hover, open Overlay Settings and select **Always available** on the overview, or turn off **Push to show**. Keep **Click through overlay text** off for hover lookups. The dictionary’s own scan modifier still applies.

GSM gives GTK input regions for the visible OCR boxes and overlay controls. The game receives pointer input anywhere else. Opening a dictionary card expands the input region to the whole overlay so you can move into the card, scroll it, and open nested lookups. Closing the last card restores the text regions. A click outside an open card goes to the overlay first. For an identifiable X11 or XWayland game, GSM also checks the active window and hides the overlay when you switch away. A Wayland capture source without a game window ID follows OBS capture availability. Games that lock the pointer may still need Push to Show.

Thanks to @andrew-verde for proposing text-box regions that expand while a dictionary card is open, and to @pairofpenguins for documenting fullscreen game tests and the importance of preserving keyboard focus and popup painting. [Expansion proposal in PR #546](https://github.com/bpwhelan/GameSentenceMiner/pull/546#issuecomment-6017775431) · [Linux hover-through report in issue #601](https://github.com/bpwhelan/GameSentenceMiner/issues/601)

## Shortcut registration

The portal requires a normal key in every shortcut. Modifier-only shortcuts such as `Shift` and mouse shortcuts such as `Mouse4` are not supported. Use a combination such as `Shift+Space` for the Wayland portal path.

GSM resolves the actual installed `.desktop` filename before creating the portal session. Packaged builds use the stable ID `com.beangate.gamesentenceminer`; when an AppImage is launched from a fresh profile, GSM installs a hidden stable identity entry under the user's XDG applications directory so the portal can validate it. Existing AppImage launcher entries remain a compatibility fallback.

For diagnosing old X11 behavior only, `GSM_INPUT_SERVER_BACKEND=rdev` opts back into the raw input listener. It is not the default on Wayland.

References:

- [XDG Desktop Portal GlobalShortcuts interface](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.GlobalShortcuts.html)
- [Electron globalShortcut API](https://www.electronjs.org/docs/latest/api/global-shortcut)
