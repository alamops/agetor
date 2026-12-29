//! The system's libraries, loaded when they are needed: the helper starts, and says what is missing, on a computer without them, and building
//! it needs no development packages.

use std::ffi::{CStr, c_char, c_int, c_void};

use crate::error::{HelperError, Result};

pub struct Library(*mut c_void, &'static CStr);

// SAFETY: a handle of dlopen may be used from any thread.
unsafe impl Send for Library {}
unsafe impl Sync for Library {}

impl Library {
    pub fn open(name: &'static CStr, code: &'static str) -> Result<Self> {
        // SAFETY: a constant, NUL-terminated name of a system library.
        let handle = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
        if handle.is_null() {
            return Err(HelperError::new(code, format!("{} is not installed", name.to_string_lossy())));
        }
        Ok(Self(handle, name))
    }

    /// The address of a function.
    ///
    /// # Safety
    /// `F` must be the function's own type, an `extern "C" fn`.
    pub unsafe fn get<F: Copy>(&self, name: &CStr) -> F {
        assert_eq!(size_of::<F>(), size_of::<*mut c_void>());
        // SAFETY: the handle is open, and the caller vouches for the type.
        unsafe {
            let address = libc::dlsym(self.0, name.as_ptr());
            assert!(!address.is_null(), "{} is not in {}", name.to_string_lossy(), self.1.to_string_lossy());
            std::mem::transmute_copy(&address)
        }
    }
}

/// `GError`
#[repr(C)]
pub struct GError {
    pub domain: u32,
    pub code: c_int,
    pub message: *const c_char,
}
