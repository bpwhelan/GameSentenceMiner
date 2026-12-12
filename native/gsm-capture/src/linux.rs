//! On-demand capture of X11 client windows, including Wine games under XWayland.
use image::RgbaImage;
use std::{error::Error, fs::File, os::unix::fs::FileExt};
use x11rb::{
    connection::{Connection, RequestConnection},
    protocol::{
        composite::{ConnectionExt as _, Redirect},
        shm::ConnectionExt as _,
        xproto::{
            AtomEnum, ConnectionExt as _, ImageFormat, ImageOrder, MapState, PixmapWrapper, Window,
        },
    },
    rust_connection::RustConnection,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// A portal source has no XID. Only substitute a game window when the attached
/// process has exactly one visible, titled client window.
pub fn game_window(pid: u32) -> Option<u32> {
    let windows = xcap::Window::all().ok()?;
    let mut matches = windows.iter().filter(|w| {
        w.pid().ok() == Some(pid)
            && w.is_minimized().ok() == Some(false)
            && w.title().is_ok_and(|title| !title.trim().is_empty())
    });
    let id = matches.next()?.id().ok()?;
    matches.next().is_none().then_some(id)
}

/// X11 and XWayland publish the active client on the root window. Native
/// Wayland capture sources without a client XID keep using OBS visibility.
#[derive(Default)]
pub struct WindowFocus {
    connection: Option<(RustConnection, Window, u32)>,
}

impl WindowFocus {
    pub fn sample(&mut self, window: u32) -> Option<bool> {
        if self.connection.is_none() {
            let (connection, screen) = x11rb::connect(None).ok()?;
            let root = connection.setup().roots.get(screen)?.root;
            let atom = connection
                .intern_atom(true, b"_NET_ACTIVE_WINDOW").ok()?
                .reply().ok()?.atom;
            if atom == 0 {
                return None;
            }
            self.connection = Some((connection, root, atom));
        }
        let (connection, root, atom) = self.connection.as_ref()?;
        let result = (|| -> Result<Option<bool>> {
            let attrs = connection.get_window_attributes(window)?;
            let active = connection.get_property(false, *root, *atom, AtomEnum::WINDOW, 0, 1)?;
            let Ok(attrs) = attrs.reply() else { return Ok(None) };
            Ok(active.reply()?.value32().and_then(|mut ids| ids.next())
                .map(|id| id == window && attrs.map_state == MapState::VIEWABLE))
        })();
        if result.is_err() {
            self.connection = None;
        }
        result.ok().flatten()
    }
}

#[derive(Default)]
pub struct Capture {
    session: Option<Session>,
}

impl Capture {
    pub fn clear(&mut self) {
        self.session = None;
    }

    pub(crate) fn window(
        &mut self,
        id: u64,
        pid: Option<u64>,
    ) -> std::result::Result<(RgbaImage, [f64; 4]), String> {
        let window = u32::try_from(id).map_err(|_| "Invalid X11 window ID")?;
        if self.session.as_ref().is_none_or(|s| s.window != window) {
            self.clear();
            self.session =
                Some(Session::new(window).map_err(|e| format!("Opening X11 capture: {e}"))?);
        }
        let result = self.session.as_mut().unwrap().frame(pid);
        if result.is_err() {
            self.clear();
        }
        result.map_err(|e| format!("Reading X11 window: {e}"))
    }
}

struct Session {
    connection: RustConnection,
    window: Window,
    pid_atom: u32,
    composite: bool,
    try_shm: bool,
    segment: Option<Segment>,
}

impl Session {
    fn new(window: Window) -> Result<Self> {
        let (connection, _) = x11rb::connect(None)?;
        let composite = connection
            .extension_information(x11rb::protocol::composite::X11_EXTENSION_NAME)?
            .is_some();
        if composite {
            connection.composite_query_version(0, 4)?.reply()?;
            // The server releases this client's redirection when the connection drops.
            connection
                .composite_redirect_window(window, Redirect::AUTOMATIC)?
                .check()?;
        }
        let pid_atom = connection.intern_atom(false, b"_NET_WM_PID")?.reply()?.atom;
        Ok(Self {
            connection,
            window,
            pid_atom,
            composite,
            try_shm: true,
            segment: None,
        })
    }

    fn frame(&mut self, pid: Option<u64>) -> Result<(RgbaImage, [f64; 4])> {
        let c = &self.connection;
        let window = self.window;
        let attributes = c.get_window_attributes(window)?;
        let geometry = c.get_geometry(window)?.reply()?;
        let origin = c.translate_coordinates(window, geometry.root, 0, 0)?;
        let attributes = attributes.reply()?;
        if attributes.map_state != MapState::VIEWABLE {
            return Err("Window is hidden or minimized".into());
        }
        if let Some(pid) = pid {
            let owner = c
                .get_property(false, window, self.pid_atom, AtomEnum::CARDINAL, 0, 1)?
                .reply()?;
            if owner
                .value32()
                .and_then(|mut values| values.next())
                .map(u64::from)
                != Some(pid)
            {
                return Err("Capture window owner changed".into());
            }
        }
        let origin = origin.reply()?;
        let (width, height) = (geometry.width, geometry.height);
        if width == 0 || height == 0 || u32::from(width) * u32::from(height) > 64_000_000 {
            return Err("Invalid X11 window dimensions".into());
        }
        let setup = c.setup();
        let screen = setup
            .roots
            .iter()
            .find(|s| s.root == geometry.root)
            .ok_or("Unknown X11 screen")?;
        let visual = screen
            .allowed_depths
            .iter()
            .flat_map(|d| &d.visuals)
            .find(|v| v.visual_id == attributes.visual)
            .ok_or("Unknown X11 visual")?;
        let format = setup
            .pixmap_formats
            .iter()
            .find(|f| f.depth == geometry.depth)
            .ok_or("Unknown X11 pixmap format")?;
        let bounds = [
            origin.dst_x.into(),
            origin.dst_y.into(),
            width.into(),
            height.into(),
        ];
        if format.bits_per_pixel != 32
            || (visual.red_mask, visual.green_mask, visual.blue_mask) != (0xff0000, 0xff00, 0xff)
        {
            // Keep xcap's converter for older X servers with packed pixels.
            let window = xcap::Window::all()?
                .into_iter()
                .find(|w| w.id().ok() == Some(window))
                .ok_or("Capture window closed")?;
            return Ok((window.capture_image()?, bounds));
        }

        // A resize or remap gives the window new backing storage. Name its
        // current pixmap each time so even a covered window yields fresh pixels.
        let pixmap = if self.composite {
            let id = c.generate_id()?;
            c.composite_name_window_pixmap(window, id)?.check()?;
            Some(PixmapWrapper::for_pixmap(c, id))
        } else {
            None
        };
        let drawable = pixmap.as_ref().map_or(window, PixmapWrapper::pixmap);
        let offset = if pixmap.is_some() {
            i16::try_from(geometry.border_width)?
        } else {
            0
        };
        let size = u32::from(width) * u32::from(height) * 4;
        if self.try_shm && self.segment.as_ref().is_none_or(|s| s.size != size) {
            if let Some(old) = self.segment.take() {
                c.shm_detach(old.id)?.check()?;
            }
            // MIT-SHM 1.2 can pass a file descriptor on local connections.
            // Older and remote servers use the ordinary X11 image request.
            self.segment = Segment::new(c, size).ok();
            self.try_shm = self.segment.is_some();
        }
        let mut bytes = if let Some(segment) = &self.segment {
            let reply = c
                .shm_get_image(
                    drawable,
                    offset,
                    offset,
                    width,
                    height,
                    u32::MAX,
                    ImageFormat::Z_PIXMAP.into(),
                    segment.id,
                    0,
                )?
                .reply()?;
            if reply.size != size {
                return Err("Incomplete X11 shared-memory frame".into());
            }
            let mut data = vec![0; size as usize];
            segment.file.read_exact_at(&mut data, 0)?;
            data
        } else {
            c.get_image(
                ImageFormat::Z_PIXMAP,
                drawable,
                offset,
                offset,
                width,
                height,
                u32::MAX,
            )?
            .reply()?
            .data
        };
        if setup.image_byte_order == ImageOrder::LSB_FIRST {
            for p in bytes.chunks_exact_mut(4) {
                p.swap(0, 2);
                p[3] = 255;
            }
        } else {
            for p in bytes.chunks_exact_mut(4) {
                p.rotate_left(1);
                p[3] = 255;
            }
        }
        let image = RgbaImage::from_raw(width.into(), height.into(), bytes)
            .ok_or("Incomplete X11 frame")?;
        Ok((image, bounds))
    }
}

struct Segment {
    id: u32,
    size: u32,
    file: File,
}

impl Segment {
    fn new(connection: &RustConnection, size: u32) -> Result<Self> {
        let version = connection.shm_query_version()?.reply()?;
        if (version.major_version, version.minor_version) < (1, 2) {
            return Err("MIT-SHM cannot pass file descriptors".into());
        }
        let id = connection.generate_id()?;
        let reply = connection.shm_create_segment(id, size, false)?.reply()?;
        Ok(Self {
            id,
            size,
            file: File::from(reply.shm_fd),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use x11rb::protocol::xproto::{ConfigureWindowAux, CreateWindowAux, WindowClass};
    use x11rb::wrapper::ConnectionExt as _;

    #[test]
    #[ignore = "requires an X11 or XWayland display"]
    fn window_capture_tracks_client_pixels_size_and_owner() -> Result<()> {
        let (c, index) = x11rb::connect(None)?;
        let screen = &c.setup().roots[index];
        let window = c.generate_id()?;
        c.create_window(
            screen.root_depth,
            window,
            screen.root,
            -64,
            -64,
            8,
            8,
            0,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &CreateWindowAux::new()
                .override_redirect(1)
                .background_pixel(0x123456),
        )?
        .check()?;
        let atom = c.intern_atom(false, b"_NET_WM_PID")?.reply()?.atom;
        let pid = std::process::id();
        c.change_property32(
            x11rb::protocol::xproto::PropMode::REPLACE,
            window,
            atom,
            AtomEnum::CARDINAL,
            &[pid],
        )?
        .check()?;
        c.map_window(window)?.check()?;
        let mut capture = Capture::default();
        for size in [8, 16] {
            c.configure_window(window, &ConfigureWindowAux::new().width(size).height(size))?
                .check()?;
            c.clear_area(false, window, 0, 0, 0, 0)?.check()?;
            let (image, bounds) = capture.window(window.into(), Some(pid.into()))?;
            assert_eq!(image.dimensions(), (size, size));
            assert_eq!(bounds[2..], [f64::from(size); 2]);
            assert_eq!(image[(1, 1)].0, [0x12, 0x34, 0x56, 255]);
        }
        assert!(capture
            .window(window.into(), Some(u64::from(pid) + 1))
            .is_err());
        c.destroy_window(window)?.check()?;
        assert!(capture.window(window.into(), Some(pid.into())).is_err());
        Ok(())
    }
}
