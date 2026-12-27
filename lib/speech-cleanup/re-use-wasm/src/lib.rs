//! C-ABI wrapper so a page can call offline RE-USE without wasm-bindgen.
//! The model code comes from altunenes/re-use-rs (MIT OR Apache-2.0); see CHANGES.md.
pub mod audio;
mod gemm;
mod layers;
mod offline;
mod ops;
mod weights;
pub use offline::Offline;

use std::cell::RefCell;

thread_local! {
    static MODEL: RefCell<Option<Offline>> = const { RefCell::new(None) };
    static ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn progress(fraction: f32);
}

pub(crate) fn report(_fraction: f32) {
    #[cfg(target_arch = "wasm32")]
    unsafe {
        progress(_fraction)
    }
}

fn guard(r: eyre::Result<()>) -> i32 {
    match r {
        Ok(()) => 0,
        Err(e) => {
            ERROR.with_borrow_mut(|s| *s = format!("{e:#}"));
            1
        }
    }
}

/// A zeroed buffer of `floats` f32 values.
#[unsafe(no_mangle)]
pub extern "C" fn alloc_f32(floats: usize) -> *mut f32 {
    Box::into_raw(vec![0f32; floats].into_boxed_slice()) as *mut f32
}

/// # Safety
/// `ptr` must come from `alloc_f32(floats)`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn free_f32(ptr: *mut f32, floats: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, floats)) });
}

/// Loads `model.safetensors` bytes. Returns 0, or 1 with a message in `error_ptr`/`error_len`.
/// # Safety
/// `ptr` must point to `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn load_model(ptr: *const u8, len: usize) -> i32 {
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    guard(Offline::from_bytes(bytes).map(|m| MODEL.with_borrow_mut(|slot| *slot = Some(m))))
}

/// Enhances `len` mono samples in place (one chunk, no overlap-add).
/// # Safety
/// `ptr` must point to `len` samples.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn enhance(ptr: *mut f32, len: usize, sample_rate: u32) -> i32 {
    let samples = unsafe { std::slice::from_raw_parts_mut(ptr, len) };
    guard(MODEL.with_borrow(|m| {
        let model = m.as_ref().ok_or_else(|| eyre::eyre!("model not loaded"))?;
        let out = model.enhance(samples, sample_rate)?;
        samples.copy_from_slice(&out);
        Ok(())
    }))
}

#[unsafe(no_mangle)]
pub extern "C" fn error_ptr() -> *const u8 {
    ERROR.with_borrow(|s| s.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn error_len() -> usize {
    ERROR.with_borrow(|s| s.len())
}
