//! The registry key on Windows: an RSA-2048 key that Windows Hello makes and keeps, in the computer's TPM where there is one. Every
//! signature takes the owner's face, finger or PIN, asked for by Windows itself. The key never comes to this process.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use windows::Security::Credentials::{KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialRetrievalResult, KeyCredentialStatus};
use windows::Security::Cryptography::Core::CryptographicPublicKeyBlobType;
use windows::Storage::Streams::{DataReader, DataWriter, IBuffer};
use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, SetForegroundWindow};
use windows::core::{HSTRING, w};

use crate::error::{HelperError, Result, store_error};
use crate::keys::{Presence, Registry, RegistryPub};

const NAME: &str = "Agetor phone pairing";
/// The core asks for the key's public half with every request of a phone, and Windows takes its time to answer. Another process can replace
/// the key only with Revoke all, which also puts every phone on the revoked list, so a short memory is safe.
const REMEMBER: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct HelloRegistry {
    known: Mutex<Option<(Instant, RegistryPub)>>,
}

fn failed(what: &'static str) -> impl Fn(windows::core::Error) -> HelperError {
    move |e| store_error(format!("{what}: {:#x}", e.code().0))
}

fn status_error(status: KeyCredentialStatus) -> HelperError {
    match status {
        KeyCredentialStatus::UserCanceled | KeyCredentialStatus::UserPrefersPassword => {
            HelperError::new("auth-failed", "Windows Hello was not completed")
        }
        KeyCredentialStatus::SecurityDeviceLocked => HelperError::new("auth-failed", "Windows Hello is locked after too many tries"),
        s => store_error(format!("Windows Hello answered with status {}", s.0)),
    }
}

fn bytes(buffer: &IBuffer) -> windows::core::Result<Vec<u8>> {
    let mut out = vec![0; buffer.Length()? as usize];
    DataReader::FromBuffer(buffer)?.ReadBytes(&mut out)?;
    Ok(out)
}

fn buffer(data: &[u8]) -> windows::core::Result<IBuffer> {
    let writer = DataWriter::new()?;
    writer.WriteBytes(data)?;
    writer.DetachBuffer()
}

/// Windows draws its prompt behind the window of a desktop program, so bring it to the front while `f` waits for it.
fn with_prompt_in_front<T>(f: impl FnOnce() -> T) -> T {
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let end = Instant::now() + Duration::from_secs(10);
            while !done.load(Ordering::Relaxed) && Instant::now() < end {
                // SAFETY: a window is looked up by its class and raised; neither touches memory of ours.
                unsafe {
                    if let Ok(prompt) = FindWindowW(w!("Credential Dialog Xaml Host"), None) {
                        let _ = SetForegroundWindow(prompt);
                        return;
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
        let out = f();
        done.store(true, Ordering::Relaxed);
        out
    })
}

fn find() -> Result<Option<KeyCredentialRetrievalResult>> {
    let what = failed("Windows Hello could not be asked");
    let found = KeyCredentialManager::OpenAsync(&HSTRING::from(NAME)).and_then(|o| o.join()).map_err(&what)?;
    match found.Status().map_err(&what)? {
        KeyCredentialStatus::Success => Ok(Some(found)),
        KeyCredentialStatus::NotFound => Ok(None),
        status => Err(status_error(status)),
    }
}

impl HelloRegistry {
    fn remember(&self, key: Option<RegistryPub>) {
        *self.known.lock().unwrap_or_else(|e| e.into_inner()) = key.map(|k| (Instant::now(), k));
    }
}

fn set_up() -> Result<bool> {
    KeyCredentialManager::IsSupportedAsync().and_then(|o| o.join()).map_err(failed("Windows Hello could not be asked"))
}

impl Registry for HelloRegistry {
    fn check(&self) -> Result<()> {
        if set_up()? { Ok(()) } else { Err(HelperError::new("no-user-verification", "Windows Hello is not set up for this account")) }
    }

    fn public_key(&self) -> Result<Option<RegistryPub>> {
        if let Some((at, key)) = &*self.known.lock().unwrap_or_else(|e| e.into_inner())
            && at.elapsed() < REMEMBER
        {
            return Ok(Some(key.clone()));
        }
        // Without Windows Hello there is no key, and nothing to trust. `check` says why when a phone is to be paired.
        if !set_up()? {
            return Ok(None);
        }
        let Some(found) = find()? else { return Ok(None) };
        let spki = found
            .Credential()
            .and_then(|c| c.RetrievePublicKeyWithBlobType(CryptographicPublicKeyBlobType::X509SubjectPublicKeyInfo))
            .and_then(|b| bytes(&b))
            .map_err(failed("the registry key could not be read"))?;
        let key = RegistryPub { alg: "RS256", key: spki };
        self.remember(Some(key.clone()));
        Ok(Some(key))
    }

    fn sign(&self, message: &[u8], _presence: &Presence) -> Result<Vec<u8>> {
        self.check()?;
        let what = failed("Windows Hello could not sign");
        let found = match find()? {
            Some(found) => found,
            None => {
                self.remember(None);
                let made = with_prompt_in_front(|| {
                    KeyCredentialManager::RequestCreateAsync(&HSTRING::from(NAME), KeyCredentialCreationOption::FailIfExists)?.join()
                })
                .map_err(&what)?;
                match made.Status().map_err(&what)? {
                    KeyCredentialStatus::Success => made,
                    status => return Err(status_error(status)),
                }
            }
        };
        let credential = found.Credential().map_err(&what)?;
        let data = buffer(message).map_err(&what)?;
        let signed = with_prompt_in_front(|| credential.RequestSignAsync(&data)?.join()).map_err(&what)?;
        match signed.Status().map_err(&what)? {
            KeyCredentialStatus::Success => signed.Result().and_then(|b| bytes(&b)).map_err(&what),
            status => Err(status_error(status)),
        }
    }

    fn forget(&self) -> Result<()> {
        self.remember(None);
        if find()?.is_some() {
            KeyCredentialManager::DeleteAsync(&HSTRING::from(NAME)).and_then(|o| o.join()).map_err(failed("the registry key could not be deleted"))?;
        }
        Ok(())
    }
}
