//! A native Wayland toplevel cannot position itself above a fullscreen game.
//! Load GTK Layer Shell when installed and supported by the compositor.
use gtk::{gdk, glib::translate::ToGlibPtr, prelude::*};
use libloading::Library;
use std::sync::OnceLock;

type Window = *mut gtk::ffi::GtkWindow;

struct LayerShell {
    _library: Library,
    supported: unsafe extern "C" fn() -> i32,
    is_layer: unsafe extern "C" fn(Window) -> i32,
    init: unsafe extern "C" fn(Window),
    set_layer: unsafe extern "C" fn(Window, i32),
    set_anchor: unsafe extern "C" fn(Window, i32, i32),
    set_exclusive_zone: unsafe extern "C" fn(Window, i32),
    set_monitor: unsafe extern "C" fn(Window, *mut gdk::ffi::GdkMonitor),
    set_keyboard_mode: unsafe extern "C" fn(Window, i32),
}

static API: OnceLock<Result<LayerShell, String>> = OnceLock::new();

impl LayerShell {
    fn load() -> Result<Self, libloading::Error> {
        // These are the GTK3 C ABI signatures. Keep the library loaded while
        // GTK has callbacks installed on a window.
        unsafe {
            let library = Library::new("libgtk-layer-shell.so.0")?;
            Ok(Self {
                supported: *library.get(b"gtk_layer_is_supported\0")?,
                is_layer: *library.get(b"gtk_layer_is_layer_window\0")?,
                init: *library.get(b"gtk_layer_init_for_window\0")?,
                set_layer: *library.get(b"gtk_layer_set_layer\0")?,
                set_anchor: *library.get(b"gtk_layer_set_anchor\0")?,
                set_exclusive_zone: *library.get(b"gtk_layer_set_exclusive_zone\0")?,
                set_monitor: *library.get(b"gtk_layer_set_monitor\0")?,
                set_keyboard_mode: *library.get(b"gtk_layer_set_keyboard_mode\0")?,
                _library: library,
            })
        }
    }
}

pub(super) fn configure(
    widget: &gtk::ApplicationWindow,
    monitor: Option<i32>,
) -> Result<(), String> {
    let api = API
        .get_or_init(|| LayerShell::load().map_err(|err| err.to_string()))
        .as_ref()
        .map_err(Clone::clone)?;
    let window = widget.upcast_ref::<gtk::Window>().to_glib_none().0;
    let display = gtk::prelude::WidgetExt::display(widget);
    let monitor = monitor.and_then(|index| display.monitor(index));
    // The caller runs on the GTK main thread, before the window is first shown.
    unsafe {
        if (api.supported)() == 0 {
            return Err("Compositor does not support GTK Layer Shell".into());
        }
        if (api.is_layer)(window) == 0 {
            if widget.is_mapped() {
                return Err("Overlay already mapped as a toplevel".into());
            }
            (api.init)(window);
            if (api.is_layer)(window) == 0 {
                return Err("Could not create a Wayland overlay layer".into());
            }
            const OVERLAY: i32 = 3;
            (api.set_layer)(window, OVERLAY);
            (api.set_exclusive_zone)(window, -1);
            for edge in 0..4 {
                (api.set_anchor)(window, edge, 1);
            }
            (api.set_keyboard_mode)(window, 0);
        }
        (api.set_monitor)(window, monitor.to_glib_none().0);
    }
    Ok(())
}

pub(super) fn set_keyboard_input(widget: &gtk::ApplicationWindow, interactive: bool) {
    let Some(Ok(api)) = API.get() else { return };
    let window = widget.upcast_ref::<gtk::Window>().to_glib_none().0;
    unsafe {
        if (api.is_layer)(window) != 0 {
            // ON_DEMAND lets a click focus the dictionary. NONE gives keyboard
            // input back to the game when the user dismisses the overlay.
            const ON_DEMAND: i32 = 2;
            (api.set_keyboard_mode)(window, if interactive { ON_DEMAND } else { 0 });
        }
    }
}
