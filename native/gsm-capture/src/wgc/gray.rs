use super::GrayRequest;
use image::GrayImage;
use std::ffi::c_void;
use windows::{
    core::{Interface, HRESULT},
    Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D},
};

extern "C" {
    fn gsm_wgc_gray_read(
        state: *mut *mut c_void,
        device: *mut c_void,
        context: *mut c_void,
        source: *mut c_void,
        rect: *const u32,
        mode: u32,
        straight: u32,
        pixels: *mut u8,
    ) -> HRESULT;
    fn gsm_wgc_gray_drop(state: *mut c_void);
}

#[derive(Default)]
pub(super) struct Reader {
    state: *mut c_void,
    failed: bool,
}

impl Reader {
    pub(super) fn read(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        source: &ID3D11Texture2D,
        rect: [u32; 4],
        request: GrayRequest,
        image: &mut GrayImage,
    ) -> bool {
        if self.failed {
            return false;
        }
        assert_eq!(image.dimensions(), (rect[2], rect[3]));
        // Session::grab holds the context and frame locks until the synchronous
        // read returns. The destination has exactly width * height bytes.
        let result = unsafe {
            gsm_wgc_gray_read(
                &mut self.state,
                device.as_raw(),
                context.as_raw(),
                source.as_raw(),
                rect.as_ptr(),
                request.mode.shader_id(),
                request.straight.into(),
                image.as_mut().as_mut_ptr(),
            )
        };
        if let Err(error) = result.ok() {
            eprintln!("WGC Gray8 unavailable, using CPU conversion: {error}");
            self.failed = true;
            return false;
        }
        true
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        // The reader exclusively owns this opaque allocation, which may be null.
        unsafe { gsm_wgc_gray_drop(self.state) }
    }
}
