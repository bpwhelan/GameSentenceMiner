//! Physical window geometry shared by the desktop OCR and replay processes.
#![cfg(windows)]

use windows::Win32::{
    Foundation::{GetLastError, SetLastError, ERROR_SUCCESS, HWND, POINT, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
        Gdi::MapWindowPoints,
    },
    UI::{
        HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
        WindowsAndMessaging::{GetClientRect, GetWindow, GetWindowRect, IsWindowVisible, GW_OWNER},
    },
};

/// Some game engines put their main surface in a window owned by a hidden or
/// zero-size application window. Only a visible owner with area represents
/// another window the user could actually select.
pub fn has_visible_owner(hwnd: HWND) -> bool {
    unsafe {
        let Ok(owner) = GetWindow(hwnd, GW_OWNER) else {
            return false;
        };
        let mut rect = RECT::default();
        IsWindowVisible(owner).as_bool()
            && GetWindowRect(owner, &mut rect).is_ok()
            && rect.right > rect.left
            && rect.bottom > rect.top
    }
}

pub struct WindowGeometry {
    outer: RECT,
    visible: Option<RECT>,
    pub client: RECT,
}

impl WindowGeometry {
    pub fn read(hwnd: HWND) -> windows::core::Result<Self> {
        // The standalone replay worker does not inherit Tauri's DPI awareness.
        unsafe {
            let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if previous.0.is_null() {
                return Err(windows::core::Error::from_thread());
            }
            let result = Self::read_physical(hwnd);
            SetThreadDpiAwarenessContext(previous);
            result
        }
    }

    unsafe fn read_physical(hwnd: HWND) -> windows::core::Result<Self> {
        let mut outer = RECT::default();
        GetWindowRect(hwnd, &mut outer)?;
        let mut visible = RECT::default();
        let visible = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut visible as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
        .ok()
        .map(|_| visible);
        let mut client = RECT::default();
        GetClientRect(hwnd, &mut client)?;
        // Map both corners together. Win32 handles mirrored windows when
        // given a rectangle, and zero is a valid translation at screen origin.
        let mut corners = [
            POINT {
                x: client.left,
                y: client.top,
            },
            POINT {
                x: client.right,
                y: client.bottom,
            },
        ];
        SetLastError(ERROR_SUCCESS);
        if MapWindowPoints(Some(hwnd), None, &mut corners) == 0 {
            GetLastError().ok()?;
        }
        let [first, last] = corners;
        let client = RECT {
            left: first.x,
            top: first.y,
            right: last.x,
            bottom: last.y,
        };
        Ok(Self::from_rects(outer, visible, client))
    }

    fn from_rects(outer: RECT, visible: Option<RECT>, client: RECT) -> Self {
        // Some maximized custom frames extend their client into invisible resize borders.
        let frame = visible.unwrap_or(outer);
        Self {
            outer,
            visible,
            client: RECT {
                left: client.left.max(frame.left),
                top: client.top.max(frame.top),
                right: client.right.min(frame.right),
                bottom: client.bottom.min(frame.bottom),
            },
        }
    }

    pub fn client_bounds(&self) -> [f64; 4] {
        let r = self.client;
        [
            r.left.into(),
            r.top.into(),
            (r.right - r.left).into(),
            (r.bottom - r.top).into(),
        ]
    }

    /// Locate the client in a WGC frame. Depending on the window, the surface
    /// includes the outer resize borders or starts at the visible DWM bounds.
    /// A frame from before a resize cannot safely identify the game's pixels.
    pub fn client_region(&self, width: u32, height: u32) -> Option<[u32; 4]> {
        let client = self.client;
        let w = u32::try_from(client.right - client.left).ok()?;
        let h = u32::try_from(client.bottom - client.top).ok()?;
        if w == 0 || h == 0 {
            return None;
        }
        // Windows occasionally rounds a frame edge by one physical pixel.
        let (error, bounds) = [self.visible, Some(self.outer)]
            .into_iter()
            .flatten()
            .map(|r| {
                let dx = width.abs_diff((r.right - r.left) as u32);
                let dy = height.abs_diff((r.bottom - r.top) as u32);
                (dx.max(dy), r)
            })
            .min_by_key(|(error, _)| *error)?;
        if error > 1 {
            return None;
        }
        let x = u32::try_from(client.left - bounds.left).ok()?;
        let y = u32::try_from(client.top - bounds.top).ok()?;
        (x.checked_add(w)? <= width && y.checked_add(h)? <= height).then_some([x, y, w, h])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_game_can_be_owned_by_a_zero_size_or_hidden_helper() {
        use windows::{
            core::w,
            Win32::UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, SetWindowPos, ShowWindow, SWP_NOACTIVATE,
                SWP_NOMOVE, SWP_NOZORDER, SW_HIDE, WS_EX_NOACTIVATE, WS_POPUP, WS_VISIBLE,
            },
        };

        unsafe {
            let owner = CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("STATIC"),
                None,
                WS_POPUP | WS_VISIBLE,
                -32000,
                -32000,
                0,
                0,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let game = CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("STATIC"),
                None,
                WS_POPUP,
                0,
                0,
                640,
                480,
                Some(owner),
                None,
                None,
                None,
            )
            .unwrap();
            assert!(!has_visible_owner(game));
            SetWindowPos(
                owner,
                None,
                0,
                0,
                640,
                480,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOZORDER,
            )
            .unwrap();
            assert!(has_visible_owner(game));
            let _ = ShowWindow(owner, SW_HIDE);
            assert!(!has_visible_owner(game));
            DestroyWindow(owner).unwrap(); // also destroys its owned window
        }
    }

    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT {
            left,
            top,
            right,
            bottom,
        }
    }

    #[test]
    fn captioned_window_on_a_secondary_display() {
        let g = WindowGeometry {
            outer: rect(-1300, -30, -14, 719),
            visible: Some(rect(-1298, -30, -16, 717)),
            client: rect(-1297, -4, -17, 716),
        };
        assert_eq!(g.client_region(1286, 749), Some([3, 26, 1280, 720]));
        assert_eq!(g.client_region(1282, 747), Some([1, 26, 1280, 720]));
        assert_eq!(g.client_region(1283, 747), Some([1, 26, 1280, 720]));
        assert_eq!(g.client_region(1600, 900), None);
    }

    #[test]
    fn borderless_window_keeps_every_pixel() {
        let client = rect(-1920, 0, 0, 1080);
        let g = WindowGeometry {
            outer: client,
            visible: None,
            client,
        };
        assert_eq!(g.client_region(1920, 1080), Some([0, 0, 1920, 1080]));
        assert_eq!(g.client_region(1919, 1080), None);
    }

    #[test]
    fn maximized_client_extending_into_invisible_borders() {
        let outer = rect(-8, -8, 1928, 1088);
        let visible = rect(0, 0, 1920, 1080);
        let g = WindowGeometry::from_rects(outer, Some(visible), outer);
        assert_eq!(g.client_region(1920, 1080), Some([0, 0, 1920, 1080]));
        assert_eq!(g.client_region(1936, 1096), Some([8, 8, 1920, 1080]));
        assert_eq!(g.client_bounds(), [0., 0., 1920., 1080.]);
    }
}
