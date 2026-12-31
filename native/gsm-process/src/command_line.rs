use windows::{
    core::{Owned, PCWSTR},
    Wdk::System::Threading::{NtQueryInformationProcess, ProcessCommandLineInformation},
    Win32::{
        Foundation::{HANDLE, HLOCAL, UNICODE_STRING},
        UI::Shell::CommandLineToArgvW,
    },
};

/// Read launch flags from a known process without spawning a shell. Keep the
/// command line local to the caller, since it may contain private arguments.
pub fn process_args(process: HANDLE) -> Option<Vec<String>> {
    let mut required = 0;
    unsafe {
        let _ = NtQueryInformationProcess(
            process,
            ProcessCommandLineInformation,
            std::ptr::null_mut(),
            0,
            &mut required,
        );
    }
    if !(size_of::<UNICODE_STRING>() as u32..=128 * 1024).contains(&required) {
        return None;
    }
    // The returned UNICODE_STRING points inside the same, pointer-aligned buffer.
    let mut bytes = vec![0_usize; (required as usize).div_ceil(size_of::<usize>())];
    unsafe {
        if NtQueryInformationProcess(
            process,
            ProcessCommandLineInformation,
            bytes.as_mut_ptr().cast(),
            required,
            &mut required,
        )
        .is_err()
        {
            return None;
        }
        let line = &*bytes.as_ptr().cast::<UNICODE_STRING>();
        let offset = (line.Buffer.0 as usize).checked_sub(bytes.as_ptr() as usize)?;
        let len = usize::from(line.Length);
        if len == 0
            || offset % 2 != 0
            || len % 2 != 0
            || offset.checked_add(len)? > size_of_val(bytes.as_slice())
        {
            return None;
        }
        let mut wide = std::slice::from_raw_parts(
            bytes.as_ptr().cast::<u8>().add(offset).cast::<u16>(),
            len / 2,
        )
        .to_vec();
        wide.push(0);
        let mut count = 0;
        let argv = CommandLineToArgvW(PCWSTR(wide.as_ptr()), &mut count);
        if argv.is_null() {
            return None;
        }
        let _allocation = Owned::new(HLOCAL(argv.cast()));
        std::slice::from_raw_parts(argv, count as usize)
            .iter()
            .map(|arg| arg.to_string().ok())
            .collect()
    }
}
