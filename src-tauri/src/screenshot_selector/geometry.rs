use crate::settings::Settings;
use serde::Deserialize;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewWindow};

#[derive(Clone, Copy, Deserialize)]
pub(super) struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

fn fit(saved: Option<Rect>, screens: &[Rect]) -> Rect {
    let primary = screens.first().copied().unwrap_or(Rect {
        x: 0.,
        y: 0.,
        w: 1280.,
        h: 900.,
    });
    let Some(r) = saved.filter(|r| r.w >= 2. && r.h >= 2.) else {
        return Rect {
            x: primary.x + primary.w * 0.05,
            y: primary.y + primary.h * 0.05,
            w: primary.w * 0.9,
            h: primary.h * 0.9,
        };
    };
    let score = |s: &Rect| {
        let dx = ((r.x + r.w).min(s.x + s.w) - r.x.max(s.x)).max(0.);
        let dy = ((r.y + r.h).min(s.y + s.h) - r.y.max(s.y)).max(0.);
        let cx = r.x + r.w / 2. - s.x - s.w / 2.;
        let cy = r.y + r.h / 2. - s.y - s.h / 2.;
        (dx * dy, -cx.mul_add(cx, cy * cy))
    };
    let s = screens
        .iter()
        .copied()
        .max_by(|a, b| {
            let (ao, ad) = score(a);
            let (bo, bd) = score(b);
            ao.total_cmp(&bo).then(ad.total_cmp(&bd))
        })
        .unwrap_or(primary);
    let w = r.w.max(720.).min(s.w);
    let h = r.h.max(520.).min(s.h);
    Rect {
        x: r.x.clamp(s.x, (s.x + s.w - w).max(s.x)),
        y: r.y.clamp(s.y, (s.y + s.h - h).max(s.y)),
        w,
        h,
    }
}

pub(super) fn restore(app: &AppHandle) -> Rect {
    fit(saved_rect(app, "screenshot_selector"), &screens(app))
}

fn saved_rect(app: &AppHandle, key: &str) -> Option<Rect> {
    let path = app
        .state::<Settings>()
        .paths
        .active
        .join("window_layout.json");
    gsm_settings::read_object(&path)
        .ok()
        .and_then(|v| serde_json::from_value(v[key].clone()).ok())
}

fn screens(app: &AppHandle) -> Vec<Rect> {
    app.primary_monitor()
        .ok()
        .flatten()
        .into_iter()
        .chain(app.available_monitors().unwrap_or_default())
        .map(|m| {
            let area = m.work_area();
            let p = area.position.to_logical::<f64>(m.scale_factor());
            let s = area.size.to_logical::<f64>(m.scale_factor());
            Rect {
                x: p.x,
                y: p.y,
                w: s.width,
                h: s.height,
            }
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct NamedPlacement {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    min_w: f64,
    min_h: f64,
}

fn fit_named(
    saved: Option<Rect>,
    default: (f64, f64),
    min: (f64, f64),
    frame: (f64, f64),
    screens: &[Rect],
) -> NamedPlacement {
    let primary = screens.first().copied().unwrap_or(Rect {
        x: 0.,
        y: 0.,
        w: 1280.,
        h: 900.,
    });
    let usable = |s: Rect| -> (f64, f64) {
        let max_w = (s.w - frame.0).max(200.).min(s.w.max(200.));
        let max_h = (s.h - frame.1).max(200.).min(s.h.max(200.));
        (max_w, max_h)
    };
    let Some(r) = saved.filter(|r| r.w >= 2. && r.h >= 2.) else {
        let (max_w, max_h) = usable(primary);
        let min_w = min.0.min(max_w);
        let min_h = min.1.min(max_h);
        let w = default.0.max(min_w).min(max_w);
        let h = default.1.max(min_h).min(max_h);
        let outer_w = w + frame.0;
        let outer_h = h + frame.1;
        let x = (primary.x + (primary.w - outer_w) / 2.)
            .clamp(primary.x, (primary.x + primary.w - outer_w).max(primary.x));
        let y = (primary.y + (primary.h - outer_h) / 2.)
            .clamp(primary.y, (primary.y + primary.h - outer_h).max(primary.y));
        return NamedPlacement {
            x,
            y,
            w,
            h,
            min_w,
            min_h,
        };
    };
    let score = |s: &Rect| {
        let outer_w = r.w + frame.0;
        let outer_h = r.h + frame.1;
        let dx = ((r.x + outer_w).min(s.x + s.w) - r.x.max(s.x)).max(0.);
        let dy = ((r.y + outer_h).min(s.y + s.h) - r.y.max(s.y)).max(0.);
        let cx = r.x + outer_w / 2. - s.x - s.w / 2.;
        let cy = r.y + outer_h / 2. - s.y - s.h / 2.;
        (dx * dy, -cx.mul_add(cx, cy * cy))
    };
    let s = screens
        .iter()
        .copied()
        .max_by(|a, b| {
            let (ao, ad) = score(a);
            let (bo, bd) = score(b);
            ao.total_cmp(&bo).then(ad.total_cmp(&bd))
        })
        .unwrap_or(primary);
    let (max_w, max_h) = usable(s);
    let min_w = min.0.min(max_w);
    let min_h = min.1.min(max_h);
    let w = r.w.max(min_w).min(max_w);
    let h = r.h.max(min_h).min(max_h);
    let outer_w = w + frame.0;
    let outer_h = h + frame.1;
    let x = r.x.clamp(s.x, (s.x + s.w - outer_w).max(s.x));
    let y = r.y.clamp(s.y, (s.y + s.h - outer_h).max(s.y));
    NamedPlacement {
        x,
        y,
        w,
        h,
        min_w,
        min_h,
    }
}

fn frame_overhead(window: &WebviewWindow) -> (f64, f64) {
    let fallback = (16., 40.);
    let (Ok(outer), Ok(inner), Ok(scale)) = (
        window.outer_size(),
        window.inner_size(),
        window.scale_factor(),
    ) else {
        return fallback;
    };
    let outer = outer.to_logical::<f64>(scale);
    let inner = inner.to_logical::<f64>(scale);
    let dw = (outer.width - inner.width).max(0.);
    let dh = (outer.height - inner.height).max(0.);
    if dw == 0. && dh == 0. {
        fallback
    } else {
        (dw, dh)
    }
}

pub(crate) fn restore_named(
    app: &AppHandle,
    key: &str,
    default: (f64, f64),
    min: (f64, f64),
    window: &WebviewWindow,
) {
    let screen_rects = screens(app);
    let frame = frame_overhead(window);
    let placement = fit_named(saved_rect(app, key), default, min, frame, &screen_rects);
    if placement.min_w < min.0 || placement.min_h < min.1 {
        let _ = window.set_min_size(Some(LogicalSize::new(placement.min_w, placement.min_h)));
    }
    let _ = window.set_position(LogicalPosition::new(placement.x, placement.y));
    let _ = window.set_size(LogicalSize::new(placement.w, placement.h));
}

pub(super) fn save(window: &WebviewWindow) {
    save_named(window, "screenshot_selector");
}

pub(crate) fn save_named(window: &WebviewWindow, key: &str) {
    if window.is_minimized().unwrap_or(true)
        || window.is_maximized().unwrap_or(true)
        || window.is_fullscreen().unwrap_or(true)
    {
        return;
    }
    let (Ok(p), Ok(s), Ok(scale)) = (
        window.outer_position(),
        window.inner_size(),
        window.scale_factor(),
    ) else {
        return;
    };
    let p = p.to_logical::<i32>(scale);
    let s = s.to_logical::<u32>(scale);
    if s.width < 2 || s.height < 2 {
        return;
    }
    let path = window
        .state::<Settings>()
        .paths
        .active
        .join("window_layout.json");
    if let Err(error) = gsm_settings::with_lock(&path, || {
        let mut current = gsm_settings::read_object(&path)?;
        current[key] = serde_json::json!({"x":p.x,"y":p.y,"w":s.width,"h":s.height});
        gsm_settings::write_atomic(&path, &current)
    }) {
        crate::desktop_log::warn(window.app_handle(), "screenshot selector", &error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn moves_a_disconnected_display_inside_the_nearest_work_area() {
        let left = Rect {
            x: -1920.,
            y: 0.,
            w: 1920.,
            h: 1080.,
        };
        let main = Rect {
            x: 0.,
            y: 0.,
            w: 1200.,
            h: 900.,
        };
        let saved = Rect {
            x: 3000.,
            y: -800.,
            w: 900.,
            h: 650.,
        };
        let r = fit(Some(saved), &[main, left]);
        assert_eq!((r.x, r.y, r.w, r.h), (300., 0., 900., 650.));
    }

    #[test]
    fn clamps_default_card_dialog_size_to_high_dpi_work_area() {
        let laptop_150 = Rect {
            x: 0.,
            y: 0.,
            w: 1280.,
            h: 680.,
        };
        let p = fit_named(None, (1180., 790.), (460., 380.), (16., 39.), &[laptop_150]);
        assert_eq!((p.w, p.h), (1180., 641.));
        assert_eq!((p.min_w, p.min_h), (460., 380.));
        assert!(p.x >= laptop_150.x && p.x + p.w + 16. <= laptop_150.x + laptop_150.w);
        assert!(p.y >= laptop_150.y && p.y + p.h + 39. <= laptop_150.y + laptop_150.h);

        let laptop_200 = Rect {
            x: 0.,
            y: 0.,
            w: 960.,
            h: 500.,
        };
        let p2 = fit_named(None, (1180., 790.), (460., 380.), (16., 39.), &[laptop_200]);
        assert_eq!((p2.w, p2.h), (944., 461.));
        assert_eq!((p2.x, p2.y), (0., 0.));
    }

    #[test]
    fn shrinks_minimum_size_when_monitor_is_smaller_than_default_min() {
        let tiny = Rect {
            x: 0.,
            y: 0.,
            w: 420.,
            h: 350.,
        };
        let p = fit_named(None, (1180., 790.), (460., 380.), (16., 39.), &[tiny]);
        assert_eq!((p.w, p.h), (404., 311.));
        assert_eq!((p.min_w, p.min_h), (404., 311.));
        assert_eq!((p.x, p.y), (0., 0.));
    }

    #[test]
    fn preserves_compact_saved_size_and_clamps_oversized_saved_rect() {
        let desktop = Rect {
            x: 0.,
            y: 0.,
            w: 1920.,
            h: 1040.,
        };
        let compact = Rect {
            x: 1380.,
            y: 120.,
            w: 520.,
            h: 440.,
        };
        let p = fit_named(Some(compact), (820., 600.), (380., 340.), (16., 39.), &[desktop]);
        assert_eq!((p.w, p.h), (520., 440.));
        assert_eq!((p.x, p.y), (1380., 120.));

        let small = Rect {
            x: 0.,
            y: 0.,
            w: 1097.,
            h: 577.,
        };
        let oversized = Rect {
            x: 400.,
            y: 200.,
            w: 1400.,
            h: 900.,
        };
        let clamped = fit_named(Some(oversized), (1180., 790.), (460., 380.), (16., 39.), &[small]);
        assert_eq!((clamped.w, clamped.h), (1081., 538.));
        assert_eq!((clamped.x, clamped.y), (0., 0.));
    }
}
