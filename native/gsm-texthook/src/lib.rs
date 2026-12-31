//! Native LunaHook and Textractor sessions. No JavaScript runtime is involved in
//! launching the engines, decoding output, choosing hooks or delivering text.
mod protocol;
mod revision_window;
mod runtime;
mod target;
pub use revision_window::RevisionWindow;
pub use runtime::Controller;
pub use target::{list_processes, loaded_hook_modules, preloaded_luna_modules, process_info};

#[cfg(test)]
mod tests;
