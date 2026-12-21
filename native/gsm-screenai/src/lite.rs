use anyhow::{Context, Result, anyhow, bail, ensure};
use libloading::Library;
use memmap2::Mmap;
use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_void};
#[cfg(any(windows, target_os = "linux"))]
use std::ffi::c_int;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[cfg(any(windows, target_os = "linux"))]
#[repr(C)]
struct XnnOptionsChrome {
    num_threads: i32,
    runtime_flags: u32,
    flags: u32,
    weights_cache: *mut c_void,
    handle_variable_ops: bool,
    weight_cache_file_path: *const c_char,
    weight_cache_file_descriptor: c_int,
    weight_cache_provider: *mut c_void,
    weight_cache_lock_memory: bool,
}

#[cfg(target_os = "macos")]
#[repr(C)]
struct XnnOptionsMac {
    num_threads: i32,
    flags: u32,
    weights_cache: *mut c_void,
}

#[allow(non_snake_case)]
struct TfLiteApi {
    _library: Library,
    TfLiteModelCreate: unsafe extern "C" fn(*const c_void, usize) -> *mut c_void,
    TfLiteModelDelete: unsafe extern "C" fn(*mut c_void),
    TfLiteInterpreterOptionsCreate: unsafe extern "C" fn() -> *mut c_void,
    TfLiteInterpreterOptionsDelete: unsafe extern "C" fn(*mut c_void),
    TfLiteInterpreterOptionsSetNumThreads: unsafe extern "C" fn(*mut c_void, i32),
    TfLiteInterpreterOptionsAddDelegate: unsafe extern "C" fn(*mut c_void, *mut c_void),
    TfLiteXNNPackDelegateCreate: unsafe extern "C" fn(*const c_void) -> *mut c_void,
    TfLiteXNNPackDelegateDelete: unsafe extern "C" fn(*mut c_void),
    TfLiteInterpreterCreate: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void,
    TfLiteInterpreterDelete: unsafe extern "C" fn(*mut c_void),
    TfLiteInterpreterResizeInputTensor:
        unsafe extern "C" fn(*mut c_void, i32, *const i32, i32) -> i32,
    TfLiteInterpreterAllocateTensors: unsafe extern "C" fn(*mut c_void) -> i32,
    TfLiteInterpreterInvoke: unsafe extern "C" fn(*mut c_void) -> i32,
    TfLiteInterpreterGetInputTensorCount: unsafe extern "C" fn(*mut c_void) -> i32,
    TfLiteInterpreterGetOutputTensorCount: unsafe extern "C" fn(*mut c_void) -> i32,
    TfLiteInterpreterGetInputTensor: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void,
    TfLiteInterpreterGetOutputTensor: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void,
    TfLiteTensorData: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    TfLiteTensorByteSize: unsafe extern "C" fn(*mut c_void) -> usize,
    TfLiteTensorType: unsafe extern "C" fn(*mut c_void) -> i32,
    TfLiteTensorNumDims: unsafe extern "C" fn(*mut c_void) -> i32,
    TfLiteTensorDim: unsafe extern "C" fn(*mut c_void, i32) -> i32,
    TfLiteVersion: Option<unsafe extern "C" fn() -> *const c_char>,
    #[cfg(any(windows, target_os = "linux"))]
    TfLiteXNNPackDelegateOptionsDefault: Option<unsafe extern "C" fn() -> XnnOptionsChrome>,
    #[cfg(target_os = "macos")]
    TfLiteXNNPackDelegateOptionsDefault: Option<unsafe extern "C" fn() -> XnnOptionsMac>,
}

unsafe impl Send for TfLiteApi {}
unsafe impl Sync for TfLiteApi {}

static API: OnceLock<TfLiteApi> = OnceLock::new();

unsafe fn load_sym<T: Copy>(lib: &Library, name: &[u8]) -> Result<T> {
    let sym = unsafe { lib.get::<T>(name) }
        .with_context(|| format!("Missing ScreenAI symbol {}", String::from_utf8_lossy(name)))?;
    Ok(*sym)
}

unsafe fn load_opt_sym<T: Copy>(lib: &Library, name: &[u8]) -> Option<T> {
    unsafe { lib.get::<T>(name) }.ok().map(|s| *s)
}

fn open_library(models_dir: &Path, metadata_dir: &Path) -> Result<Library> {
    #[cfg(windows)]
    {
        let _ = metadata_dir;
        let path = models_dir.join("chrome_screen_ai.dll");
        unsafe { Library::new(&path) }.with_context(|| format!("Load {}", path.display()))
    }

    #[cfg(target_os = "linux")]
    {
        let _ = metadata_dir;
        #[cfg(target_arch = "x86_64")]
        unsafe {
            // Chrome's TensorFlow Lite can select AMX on capable CPUs. Linux requires
            // each new process to request access to the AMX tile data state first.
            const ARCH_REQ_XCOMP_PERM: libc::c_long = 0x1023;
            const XFEATURE_XTILEDATA: libc::c_ulong = 18;
            let _ = libc::syscall(
                libc::SYS_arch_prctl,
                ARCH_REQ_XCOMP_PERM,
                XFEATURE_XTILEDATA,
            );
        }
        let path = models_dir.join("libchromescreenai.so");
        // Chrome's build leaves optional, unused function imports unresolved, so RTLD_LAZY is required.
        let lib = unsafe {
            libloading::os::unix::Library::open(
                Some(&path),
                libloading::os::unix::RTLD_LAZY | libloading::os::unix::RTLD_LOCAL,
            )
        }
        .with_context(|| format!("Load {}", path.display()))?;
        Ok(lib.into())
    }

    #[cfg(target_os = "macos")]
    {
        let _ = models_dir;
        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe()
            && let Some(exe_dir) = exe.parent()
        {
            if let Some(contents) = exe_dir.parent() {
                candidates.push(contents.join("Frameworks/libtensorflowlite_c.dylib"));
            }
            candidates.push(exe_dir.join("libtensorflowlite_c.dylib"));
        }
        if let Some(parent) = metadata_dir.parent() {
            candidates.push(parent.join("libtensorflowlite_c.dylib"));
        }
        candidates.push(PathBuf::from("libtensorflowlite_c.dylib"));

        let mut last_err = None;
        for candidate in &candidates {
            if candidate.is_file() {
                match unsafe {
                    libloading::os::unix::Library::open(
                        Some(candidate),
                        libloading::os::unix::RTLD_LAZY | libloading::os::unix::RTLD_LOCAL,
                    )
                } {
                    Ok(lib) => return Ok(lib.into()),
                    Err(e) => last_err = Some(e),
                }
            }
        }
        if let Some(err) = last_err {
            return Err(err).context("Load libtensorflowlite_c.dylib");
        }
        bail!(
            "Could not locate libtensorflowlite_c.dylib in {:?}",
            candidates
        );
    }
}

pub fn init_tflite(models_dir: &Path, metadata_dir: &Path) -> Result<()> {
    if API.get().is_some() {
        return Ok(());
    }
    let lib = open_library(models_dir, metadata_dir)?;
    let api = unsafe {
        TfLiteApi {
            TfLiteModelCreate: load_sym(&lib, b"TfLiteModelCreate\0")?,
            TfLiteModelDelete: load_sym(&lib, b"TfLiteModelDelete\0")?,
            TfLiteInterpreterOptionsCreate: load_sym(&lib, b"TfLiteInterpreterOptionsCreate\0")?,
            TfLiteInterpreterOptionsDelete: load_sym(&lib, b"TfLiteInterpreterOptionsDelete\0")?,
            TfLiteInterpreterOptionsSetNumThreads: load_sym(
                &lib,
                b"TfLiteInterpreterOptionsSetNumThreads\0",
            )?,
            TfLiteInterpreterOptionsAddDelegate: load_sym(
                &lib,
                b"TfLiteInterpreterOptionsAddDelegate\0",
            )?,
            TfLiteXNNPackDelegateCreate: load_sym(&lib, b"TfLiteXNNPackDelegateCreate\0")?,
            TfLiteXNNPackDelegateDelete: load_sym(&lib, b"TfLiteXNNPackDelegateDelete\0")?,
            TfLiteInterpreterCreate: load_sym(&lib, b"TfLiteInterpreterCreate\0")?,
            TfLiteInterpreterDelete: load_sym(&lib, b"TfLiteInterpreterDelete\0")?,
            TfLiteInterpreterResizeInputTensor: load_sym(
                &lib,
                b"TfLiteInterpreterResizeInputTensor\0",
            )?,
            TfLiteInterpreterAllocateTensors: load_sym(
                &lib,
                b"TfLiteInterpreterAllocateTensors\0",
            )?,
            TfLiteInterpreterInvoke: load_sym(&lib, b"TfLiteInterpreterInvoke\0")?,
            TfLiteInterpreterGetInputTensorCount: load_sym(
                &lib,
                b"TfLiteInterpreterGetInputTensorCount\0",
            )?,
            TfLiteInterpreterGetOutputTensorCount: load_sym(
                &lib,
                b"TfLiteInterpreterGetOutputTensorCount\0",
            )?,
            TfLiteInterpreterGetInputTensor: load_sym(&lib, b"TfLiteInterpreterGetInputTensor\0")?,
            TfLiteInterpreterGetOutputTensor: load_sym(
                &lib,
                b"TfLiteInterpreterGetOutputTensor\0",
            )?,
            TfLiteTensorData: load_sym(&lib, b"TfLiteTensorData\0")?,
            TfLiteTensorByteSize: load_sym(&lib, b"TfLiteTensorByteSize\0")?,
            TfLiteTensorType: load_sym(&lib, b"TfLiteTensorType\0")?,
            TfLiteTensorNumDims: load_sym(&lib, b"TfLiteTensorNumDims\0")?,
            TfLiteTensorDim: load_sym(&lib, b"TfLiteTensorDim\0")?,
            TfLiteVersion: load_opt_sym(&lib, b"TfLiteVersion\0"),
            TfLiteXNNPackDelegateOptionsDefault: load_opt_sym(
                &lib,
                b"TfLiteXNNPackDelegateOptionsDefault\0",
            ),
            _library: lib,
        }
    };
    let _ = API.set(api);
    Ok(())
}

fn api() -> &'static TfLiteApi {
    API.get().expect("init_tflite must be called first")
}

/// Borrowed until the next call on this interpreter.
pub struct Tensor<'a> {
    pub shape: Vec<usize>,
    pub bytes: &'a [u8],
}

impl<'a> Tensor<'a> {
    fn from_raw(tensor: *mut c_void, is_float: bool) -> Result<Self> {
        let a = api();
        let dims = unsafe { (a.TfLiteTensorNumDims)(tensor) };
        let expected_type = if is_float { 1 } else { 3 };
        let tensor_type = unsafe { (a.TfLiteTensorType)(tensor) };
        let data = unsafe { (a.TfLiteTensorData)(tensor) };
        ensure!(
            (1..=4).contains(&dims) && tensor_type == expected_type && !data.is_null(),
            "Unsupported output tensor"
        );
        let mut shape = Vec::with_capacity(dims as usize);
        let mut elements: usize = 1;
        for i in 0..dims {
            let d = unsafe { (a.TfLiteTensorDim)(tensor, i) };
            ensure!(d >= 0, "Negative tensor dimension");
            shape.push(d as usize);
            elements = elements
                .checked_mul(d as usize)
                .ok_or_else(|| anyhow!("Tensor shape overflow"))?;
        }
        let n = unsafe { (a.TfLiteTensorByteSize)(tensor) };
        let elem_size = if is_float { 4 } else { 1 };
        ensure!(n == elements * elem_size, "Bad tensor shape");
        let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, n) };
        Ok(Self { shape, bytes })
    }

    #[inline]
    pub fn as_f32(&self) -> &[f32] {
        // TFLite aligns float32 tensor buffers to at least 4 bytes (typically 64 bytes).
        assert!(self.bytes.len() % 4 == 0);
        assert!((self.bytes.as_ptr() as usize) % std::mem::align_of::<f32>() == 0);
        unsafe {
            std::slice::from_raw_parts(self.bytes.as_ptr() as *const f32, self.bytes.len() / 4)
        }
    }
}

pub struct Interpreter {
    _mmap: Mmap,
    model: *mut c_void,
    delegate: *mut c_void,
    interpreter: *mut c_void,
    last_shapes: Vec<Vec<i32>>,
    outputs: Vec<String>,
    is_detector: bool,
}

unsafe impl Send for Interpreter {}

impl Drop for Interpreter {
    fn drop(&mut self) {
        let a = api();
        unsafe {
            (a.TfLiteInterpreterDelete)(self.interpreter);
            (a.TfLiteXNNPackDelegateDelete)(self.delegate);
            (a.TfLiteModelDelete)(self.model);
        }
        // `_mmap` drops last after `TfLiteModelDelete` finishes using its backing bytes.
    }
}

fn configured_xnn_threads() -> i32 {
    static THREADS: OnceLock<i32> = OnceLock::new();
    *THREADS.get_or_init(|| {
        if let Ok(raw) = std::env::var("GSM_SCREENAI_THREADS") {
            if let Ok(n) = raw.trim().parse::<usize>() {
                if n > 0 {
                    return n.clamp(1, 16) as i32;
                }
            }
        }
        let cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        cpus.clamp(1, 4) as i32
    })
}

pub fn configured_max_workers(default_pool: usize) -> usize {
    let default_pool = default_pool.max(1);
    let xnn = configured_xnn_threads().max(1) as usize;
    let total_budget = std::env::var("GSM_SCREENAI_THREADS")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1)
        });
    default_pool.min((total_budget / xnn).max(1))
}

fn make_delegate() -> *mut c_void {
    let a = api();
    let num_threads = configured_xnn_threads();
    #[cfg(any(windows, target_os = "linux"))]
    if let (Some(ver_fn), Some(default_fn)) = (a.TfLiteVersion, a.TfLiteXNNPackDelegateOptionsDefault)
    {
        let ptr = unsafe { ver_fn() };
        if !ptr.is_null()
            && matches!(unsafe { CStr::from_ptr(ptr) }.to_bytes(), b"2.22.0" | b"2.23.0")
        {
            let mut options = unsafe { default_fn() };
            options.num_threads = num_threads;
            return unsafe {
                (a.TfLiteXNNPackDelegateCreate)(&options as *const XnnOptionsChrome as *const c_void)
            };
        }
    }
    #[cfg(target_os = "macos")]
    if let (Some(ver_fn), Some(default_fn)) = (a.TfLiteVersion, a.TfLiteXNNPackDelegateOptionsDefault)
    {
        let ptr = unsafe { ver_fn() };
        if !ptr.is_null() && unsafe { CStr::from_ptr(ptr) }.to_bytes() == b"2.11.0" {
            let mut options = unsafe { default_fn() };
            options.num_threads = num_threads;
            return unsafe {
                (a.TfLiteXNNPackDelegateCreate)(&options as *const XnnOptionsMac as *const c_void)
            };
        }
    }
    unsafe { (a.TfLiteXNNPackDelegateCreate)(std::ptr::null()) }
}

impl Interpreter {
    pub fn new(path: &Path, output_names: Vec<String>, detector: bool) -> Result<Self> {
        let a = api();
        let file = File::open(path).with_context(|| format!("Open {}", path.display()))?;
        let mmap = unsafe { Mmap::map(&file) }
            .with_context(|| format!("Mmap {}", path.display()))?;
        let options = unsafe { (a.TfLiteInterpreterOptionsCreate)() };
        ensure!(!options.is_null(), "No TFLite options");
        let model = unsafe { (a.TfLiteModelCreate)(mmap.as_ptr() as *const c_void, mmap.len()) };
        if model.is_null() {
            unsafe { (a.TfLiteInterpreterOptionsDelete)(options) };
            bail!("Cannot open {}", path.display());
        }
        let delegate = make_delegate();
        if delegate.is_null() {
            unsafe {
                (a.TfLiteModelDelete)(model);
                (a.TfLiteInterpreterOptionsDelete)(options);
            }
            bail!("No XNNPACK");
        }
        unsafe {
            // Keep operations outside the explicit XNNPACK delegate single-threaded.
            (a.TfLiteInterpreterOptionsSetNumThreads)(options, 1);
            (a.TfLiteInterpreterOptionsAddDelegate)(options, delegate);
        }
        let interpreter = unsafe { (a.TfLiteInterpreterCreate)(model, options) };
        unsafe { (a.TfLiteInterpreterOptionsDelete)(options) };
        if interpreter.is_null() {
            unsafe {
                (a.TfLiteXNNPackDelegateDelete)(delegate);
                (a.TfLiteModelDelete)(model);
            }
            bail!("Cannot load {}", path.display());
        }
        Ok(Self {
            _mmap: mmap,
            model,
            delegate,
            interpreter,
            last_shapes: Vec::new(),
            outputs: output_names,
            is_detector: detector,
        })
    }

    pub fn run<'a>(
        &'a mut self,
        shapes: &[Vec<i32>],
        mut fill: impl FnMut(usize, &mut [u8]),
    ) -> Result<HashMap<String, Tensor<'a>>> {
        let a = api();
        let it = self.interpreter;
        ensure!(
            unsafe { (a.TfLiteInterpreterGetInputTensorCount)(it) } == shapes.len() as i32
                && unsafe { (a.TfLiteInterpreterGetOutputTensorCount)(it) }
                    == self.outputs.len() as i32,
            "Unexpected model tensor count"
        );
        if self.last_shapes.as_slice() != shapes {
            for (k, dims) in shapes.iter().enumerate() {
                let status = unsafe {
                    (a.TfLiteInterpreterResizeInputTensor)(
                        it,
                        k as i32,
                        dims.as_ptr(),
                        dims.len() as i32,
                    )
                };
                ensure!(status == 0, "Resize failed");
            }
            ensure!(
                unsafe { (a.TfLiteInterpreterAllocateTensors)(it) } == 0,
                "Allocation failed"
            );
            self.last_shapes = shapes.to_vec();
        }
        for (k, dims) in shapes.iter().enumerate() {
            let input = unsafe { (a.TfLiteInterpreterGetInputTensor)(it, k as i32) };
            ensure!(!input.is_null(), "Missing input tensor");
            let expected_bytes: usize = dims.iter().map(|&d| d as usize).product();
            let byte_size = unsafe { (a.TfLiteTensorByteSize)(input) };
            let ttype = unsafe { (a.TfLiteTensorType)(input) };
            let ptr = unsafe { (a.TfLiteTensorData)(input) };
            ensure!(
                ttype == 3 && byte_size == expected_bytes && !ptr.is_null(),
                "Bad input tensor"
            );
            let slice = unsafe { std::slice::from_raw_parts_mut(ptr as *mut u8, byte_size) };
            slice.fill(0);
            fill(k, slice);
        }
        ensure!(
            unsafe { (a.TfLiteInterpreterInvoke)(it) } == 0,
            "Inference failed"
        );
        let mut result = HashMap::with_capacity(self.outputs.len());
        for (k, name) in self.outputs.iter().enumerate() {
            let output = unsafe { (a.TfLiteInterpreterGetOutputTensor)(it, k as i32) };
            ensure!(!output.is_null(), "No output tensor {}", name);
            result.insert(name.clone(), Tensor::from_raw(output, self.is_detector)?);
        }
        Ok(result)
    }
}

pub struct BatchPool {
    path: PathBuf,
    output_names: Vec<String>,
    pool: Mutex<HashMap<usize, Vec<Interpreter>>>,
}

impl BatchPool {
    pub fn new(path: PathBuf, output_names: Vec<String>) -> Self {
        Self {
            path,
            output_names,
            pool: Mutex::new(HashMap::new()),
        }
    }

    pub fn take(&self, batch_size: usize) -> Result<Interpreter> {
        if let Some(it) = self
            .pool
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(&batch_size)
            .and_then(Vec::pop)
        {
            return Ok(it);
        }
        Interpreter::new(&self.path, self.output_names.clone(), false)
    }

    pub fn give(&self, batch_size: usize, it: Interpreter) {
        self.pool
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(batch_size)
            .or_default()
            .push(it);
    }
}
