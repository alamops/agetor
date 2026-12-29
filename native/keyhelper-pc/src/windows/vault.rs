//! Items as files in the helper's own folder, encrypted for this Windows account with data protection (DPAPI).

use std::path::PathBuf;

use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData};
use windows::core::w;
use zeroize::{Zeroize, Zeroizing};

use crate::error::{Result, store_error};
use crate::store::{Vault, create_private_dir, write_private};

pub struct Protected {
    dir: PathBuf,
}

impl Protected {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self, item: &str) -> PathBuf {
        self.dir.join(format!("{item}.bin"))
    }
}

/// The item's name goes into the encryption, so that one file can't stand in for another.
fn entropy(item: &str) -> Vec<u8> {
    format!("dev.agetor.keyhelper/{item}").into_bytes()
}

fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr().cast_mut() }
}

/// Copies what Windows allocated, wipes it and gives it back.
///
/// # Safety
/// `out` was filled by CryptProtectData or CryptUnprotectData.
unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Zeroizing<Vec<u8>> {
    // SAFETY: the blob is valid until it is freed here.
    unsafe {
        let bytes = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let copy = Zeroizing::new(bytes.to_vec());
        bytes.zeroize();
        let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
        copy
    }
}

impl Vault for Protected {
    fn get(&self, item: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let data = match std::fs::read(self.path(item)) {
            Ok(d) => d,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(store_error(format!("the {item} item could not be read: {}", e.kind()))),
        };
        let mut out = CRYPT_INTEGER_BLOB::default();
        // SAFETY: the blobs point at buffers that outlive the call.
        unsafe {
            CryptUnprotectData(&blob(&data), None, Some(&blob(&entropy(item))), None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
                .map_err(|e| store_error(format!("Windows could not open the {item} item: {:#x}", e.code().0)))?;
            Ok(Some(take(out)))
        }
    }

    fn put(&self, item: &str, data: &[u8]) -> Result<()> {
        let mut out = CRYPT_INTEGER_BLOB::default();
        // SAFETY: as above.
        let sealed = unsafe {
            CryptProtectData(&blob(data), w!("Agetor phone pairing"), Some(&blob(&entropy(item))), None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
                .map_err(|e| store_error(format!("Windows could not protect the {item} item: {:#x}", e.code().0)))?;
            take(out)
        };
        create_private_dir(&self.dir)
            .and_then(|()| write_private(&self.path(item), &sealed))
            .map_err(|e| store_error(format!("the {item} item could not be written: {}", e.kind())))
    }

    fn remove(&self, item: &str) -> Result<()> {
        match std::fs::remove_file(self.path(item)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(store_error(format!("the {item} item could not be deleted: {}", e.kind()))),
            _ => Ok(()),
        }
    }
}
