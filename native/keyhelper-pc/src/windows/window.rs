//! The pairing window in plain Win32. It asks for the code and the level; Windows Hello draws its own prompt.

use std::cell::RefCell;
use std::sync::atomic::Ordering;
use std::sync::mpsc::Receiver;

use qrcodegen::QrCode;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BLACK_BRUSH, BeginPaint, COLOR_WINDOW, CreateFontIndirectW, DEFAULT_GUI_FONT, DT_CALCRECT, DT_NOPREFIX, DT_WORDBREAK, DeleteObject, DrawTextW, EndPaint, FW_BOLD,
    FillRect, GetDC, GetStockObject, GetSysColorBrush, HBRUSH, HDC, HFONT, HGDIOBJ, InvalidateRect, LOGFONTW, PAINTSTRUCT, ReleaseDC, SelectObject, SetBkMode, SetTextColor,
    TRANSPARENT, WHITE_BRUSH,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Controls::{EM_SETCUEBANNER, EM_SETLIMITTEXT};
use windows::Win32::UI::HiDpi::{
    AdjustWindowRectExForDpi, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForSystem, SetProcessDpiAwarenessContext, SystemParametersInfoForDpi,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, PCWSTR, w};
use zeroize::Zeroizing;

use crate::error::{HelperError, Result};
use crate::pairing::{After, Command, Form, LEVELS, PresenceKind, Session, View};
use crate::platform::PREVIEW;
use crate::protocol::{Ended, pump};

const ID_ADD: usize = 1; // IDOK: Enter
const ID_CANCEL: usize = 2; // IDCANCEL: Escape
const ID_LEVEL: usize = 10;
const TIMER: usize = 1;
const TICK_MS: u32 = 60;
/// Widths and margins at 100 %.
const WIDTH: i32 = 440;
const MARGIN: i32 = 24;
const GAP: i32 = 10;
/// Modules of white around a QR code, as its standard asks.
const QUIET: i32 = 4;

struct Widgets {
    window: HWND,
    dpi: i32,
    font: HFONT,
    bold: HFONT,
    heading: HWND,
    warning: HWND,
    status: HWND,
    phone: HWND,
    code_label: HWND,
    code: HWND,
    level_label: HWND,
    level: HWND,
    level_detail: HWND,
    cancel: HWND,
    add: HWND,
    /// The QR code, until a phone connects, and where it is.
    qr: Option<QrCode>,
    qr_at: RECT,
}

struct Open {
    session: Session,
    widgets: Widgets,
    commands: *const Receiver<Command>,
    ended: Option<Ended>,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
}

fn text_of(control: HWND) -> String {
    // SAFETY: a control of the open window; the buffer has room for the text and its NUL.
    unsafe {
        let mut buffer = vec![0u16; GetWindowTextLengthW(control).max(0) as usize + 1];
        let n = GetWindowTextW(control, &mut buffer).max(0) as usize;
        String::from_utf16_lossy(&buffer[..n])
    }
}

fn set_text(control: HWND, text: &str) {
    // SAFETY: a control of the open window. The text is copied, and shown as it is (SS_NOPREFIX).
    unsafe {
        let _ = SetWindowTextW(control, &HSTRING::from(text));
    }
}

impl Widgets {
    fn px(&self, n: i32) -> i32 {
        n * self.dpi / 96
    }

    /// The height a text needs at a width.
    fn height(&self, control: HWND, font: HFONT, width: i32) -> i32 {
        let mut text: Vec<u16> = text_of(control).encode_utf16().collect();
        if text.is_empty() {
            text.push(b' '.into());
        }
        // SAFETY: the device context is given back, and its old font with it.
        unsafe {
            let dc = GetDC(Some(self.window));
            let old = SelectObject(dc, HGDIOBJ(font.0));
            let mut r = RECT { right: width, ..Default::default() };
            DrawTextW(dc, &mut text, &mut r, DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX);
            SelectObject(dc, old);
            ReleaseDC(Some(self.window), dc);
            r.bottom
        }
    }

    fn level(&self) -> usize {
        // SAFETY: a control of the open window.
        unsafe { SendMessageW(self.level, CB_GETCURSEL, None, None).0.max(0) as usize }
    }

    /// Puts everything below each other and makes the window as high as that.
    fn arrange(&mut self) {
        let (left, width, gap) = (self.px(MARGIN), self.px(WIDTH - 2 * MARGIN), self.px(GAP));
        let mut y = self.px(MARGIN);
        let place = |w: HWND, x: i32, y: i32, cx: i32, cy: i32| {
            // SAFETY: a control of the open window.
            unsafe {
                let _ = SetWindowPos(w, None, x, y, cx, cy, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
        };
        let line = |me: &Self, control: HWND, font: HFONT, y: &mut i32| {
            let h = me.height(control, font, width);
            place(control, left, *y, width, h);
            *y += h + gap;
        };
        line(self, self.heading, self.bold, &mut y);
        line(self, self.warning, self.font, &mut y);
        if let Some(qr) = &self.qr {
            // Whole pixels per module, so that the code stays sharp.
            let modules = qr.size() + 2 * QUIET;
            let side = modules * (self.px(300) / modules).max(2);
            let x = left + (width - side) / 2;
            self.qr_at = RECT { left: x, top: y, right: x + side, bottom: y + side };
            y += side + gap;
        }
        line(self, self.status, self.font, &mut y);
        if self.qr.is_none() {
            line(self, self.phone, self.bold, &mut y);
            line(self, self.code_label, self.font, &mut y);
            place(self.code, left, y, width, self.px(28));
            y += self.px(28) + gap;
            line(self, self.level_label, self.font, &mut y);
            // A drop-down's height includes its open list.
            place(self.level, left, y, width, self.px(200));
            y += self.px(28) + gap;
            line(self, self.level_detail, self.font, &mut y);
            let (bw, bh) = (self.px(110), self.px(32));
            place(self.cancel, left + width - 2 * bw - gap, y, bw, bh);
            place(self.add, left + width - bw, y, bw, bh);
            y += bh + gap;
        }
        let mut frame = RECT { right: self.px(WIDTH), bottom: y + self.px(MARGIN - GAP), ..Default::default() };
        // SAFETY: the open window.
        unsafe {
            let _ = AdjustWindowRectExForDpi(&mut frame, STYLE, false, WS_EX_TOPMOST, self.dpi as u32);
            let _ = SetWindowPos(self.window, None, 0, 0, frame.right - frame.left, frame.bottom - frame.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
            let _ = InvalidateRect(Some(self.window), None, true);
        }
    }

    fn paint(&self, dc: HDC) {
        let Some(qr) = &self.qr else { return };
        let modules = qr.size() + 2 * QUIET;
        let size = (self.qr_at.right - self.qr_at.left) / modules;
        // SAFETY: the device context of this paint, and brushes that Windows owns.
        unsafe {
            FillRect(dc, &self.qr_at, HBRUSH(GetStockObject(WHITE_BRUSH).0));
            for y in 0..qr.size() {
                for x in (0..qr.size()).filter(|x| qr.get_module(*x, y)) {
                    let (left, top) = (self.qr_at.left + (x + QUIET) * size, self.qr_at.top + (y + QUIET) * size);
                    FillRect(dc, &RECT { left, top, right: left + size, bottom: top + size }, HBRUSH(GetStockObject(BLACK_BRUSH).0));
                }
            }
        }
    }
}

impl View for Widgets {
    fn show_form(&mut self, phone: &str, _presence: PresenceKind) {
        self.qr = None;
        set_text(self.phone, phone);
        self.arrange();
        // SAFETY: the open window and its field.
        unsafe {
            let _ = SetForegroundWindow(self.window);
            let _ = SetFocus(Some(self.code));
        }
    }
    fn set_status(&mut self, text: &str) {
        set_text(self.status, text);
        self.arrange();
    }
    fn set_button(&mut self, text: &str, enabled: bool) {
        set_text(self.add, text);
        // SAFETY: a control of the open window.
        unsafe {
            let _ = EnableWindow(self.add, enabled);
        }
    }
    fn clear_code(&mut self) {
        set_text(self.code, "");
        // SAFETY: a control of the open window.
        unsafe {
            let _ = SetFocus(Some(self.code));
        }
    }
    fn clear_passwords(&mut self) {}
    /// Windows Hello's prompt must not be under our window, which is otherwise always on top.
    fn before_prompt(&mut self) {
        // SAFETY: the open window.
        unsafe {
            let _ = SetWindowPos(self.window, Some(HWND_NOTOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
}

/// Runs `f` on the open window. A message that Windows sends while another one is being handled is dropped.
fn with_open(f: impl FnOnce(&mut Open)) {
    let ended = OPEN.with(|o| {
        let Ok(mut open) = o.try_borrow_mut() else { return false };
        let Some(open) = open.as_mut() else { return false };
        if open.ended.is_none() {
            f(open);
        }
        open.ended.is_some()
    });
    if ended {
        // SAFETY: ends the message loop of `show_window`, on its own thread.
        unsafe { PostQuitMessage(0) }
    }
}

unsafe extern "system" fn on_message(window: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match message {
        WM_TIMER => {
            // SAFETY: `show_window` keeps the receiver alive while the window is open.
            with_open(|o| o.ended = pump(&mut o.session, &mut o.widgets, unsafe { &*o.commands }));
            LRESULT(0)
        }
        WM_COMMAND => {
            match (w.0 & 0xffff, (w.0 >> 16) as u32) {
                // Enter and Escape come here too, also while the form is hidden.
                (ID_ADD, _) => with_open(|o| {
                    let form = Form {
                        code: text_of(o.widgets.code),
                        level: o.widgets.level(),
                        password: Zeroizing::default(),
                        password_again: Zeroizing::default(),
                    };
                    if o.session.submit(form, &mut o.widgets) == After::Close {
                        o.ended = Some(Ended::Closed);
                    }
                }),
                (ID_CANCEL, _) => with_open(|o| {
                    o.session.cancel("cancelled");
                    o.ended = Some(Ended::Closed);
                }),
                (ID_LEVEL, CBN_SELCHANGE) => with_open(|o| {
                    set_text(o.widgets.level_detail, LEVELS[o.widgets.level().min(LEVELS.len() - 1)].detail);
                    o.session.level_changed(&mut o.widgets);
                    o.widgets.arrange();
                }),
                _ => {}
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            with_open(|o| {
                o.session.closed();
                o.ended = Some(Ended::Closed);
            });
            LRESULT(0) // `show_window` destroys it
        }
        // SAFETY: the calls of a paint, in their order.
        WM_PAINT => unsafe {
            let mut paint = PAINTSTRUCT::default();
            let dc = BeginPaint(window, &mut paint);
            OPEN.with(|o| {
                if let Ok(open) = o.try_borrow()
                    && let Some(open) = open.as_ref()
                {
                    open.widgets.paint(dc);
                }
            });
            let _ = EndPaint(window, &paint);
            LRESULT(0)
        },
        // SAFETY: the labels take the window's own colours.
        WM_CTLCOLORSTATIC => unsafe {
            let dc = HDC(w.0 as *mut _);
            SetBkMode(dc, TRANSPARENT);
            SetTextColor(dc, COLORREF(0));
            LRESULT(GetSysColorBrush(COLOR_WINDOW).0 as isize)
        },
        // SAFETY: the default handling of the message as it came.
        _ => unsafe { DefWindowProcW(window, message, w, l) },
    }
}

const STYLE: WINDOW_STYLE = WINDOW_STYLE(WS_CAPTION.0 | WS_SYSMENU.0);

fn start(qr: &QrCode, computer: &str) -> windows::core::Result<Widgets> {
    // SAFETY: windows and fonts are made on the thread that runs their messages, and freed in `show_window`.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let instance = GetModuleHandleW(None)?.into();
        let class = WNDCLASSW {
            lpfnWndProc: Some(on_message),
            hInstance: instance,
            lpszClassName: w!("AgetorPairing"),
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            hbrBackground: GetSysColorBrush(COLOR_WINDOW),
            ..Default::default()
        };
        RegisterClassW(&class); // fails when an earlier window registered it, which is fine
        let window = CreateWindowExW(WS_EX_TOPMOST, w!("AgetorPairing"), w!("Pair a Phone"), STYLE, 0, 0, 10, 10, None, None, Some(instance), None)?;
        if !PREVIEW.load(Ordering::Relaxed) {
            // The code on the screen is a secret: other programs that take pictures of the screen get an empty window.
            let _ = SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE);
        }
        let dpi = GetDpiForSystem() as i32;

        let mut metrics = NONCLIENTMETRICSW { cbSize: size_of::<NONCLIENTMETRICSW>() as u32, ..Default::default() };
        let mut face = LOGFONTW::default();
        if SystemParametersInfoForDpi(SPI_GETNONCLIENTMETRICS.0, metrics.cbSize, Some((&raw mut metrics).cast()), 0, dpi as u32).is_ok() {
            face = metrics.lfMessageFont;
        }
        let font = CreateFontIndirectW(&face);
        let bold = CreateFontIndirectW(&LOGFONTW { lfWeight: FW_BOLD.0 as i32, lfHeight: face.lfHeight * 6 / 5, ..face });
        let or_stock = |f: HFONT| if f.is_invalid() { HFONT(GetStockObject(DEFAULT_GUI_FONT).0) } else { f };
        let (font, bold) = (or_stock(font), or_stock(bold));

        let child = |class: PCWSTR, text: &str, style: u32, id: usize, font: HFONT| -> windows::core::Result<HWND> {
            let menu = HMENU(id as *mut _);
            let control =
                CreateWindowExW(WINDOW_EX_STYLE(0), class, &HSTRING::from(text), WS_CHILD | WINDOW_STYLE(style), 0, 0, 0, 0, Some(window), Some(menu), Some(instance), None)?;
            SendMessageW(control, WM_SETFONT, Some(WPARAM(font.0 as usize)), Some(LPARAM(1)));
            Ok(control)
        };
        const SS_NOPREFIX: u32 = 0x80;
        let label = |text: &str, font: HFONT| child(w!("STATIC"), text, SS_NOPREFIX, 0, font);
        let tab = WS_TABSTOP.0;
        let edit = tab | WS_BORDER.0 | (ES_AUTOHSCROLL | ES_CENTER | ES_NUMBER) as u32;
        let mut widgets = Widgets {
            window,
            dpi,
            font,
            bold,
            heading: label(&format!("Pair a phone with {computer}"), bold)?,
            warning: label("Only continue if you chose Pair a Phone from Agetor's menu.", font)?,
            status: label("Scan this code with the Agetor app. It works for 2 minutes.", font)?,
            phone: label("", bold)?,
            code_label: label("6-digit code shown on the phone", font)?,
            code: child(w!("EDIT"), "", edit, 0, font)?,
            level_label: label("What this phone may do", font)?,
            level: child(w!("COMBOBOX"), "", tab | CBS_DROPDOWNLIST as u32, ID_LEVEL, font)?,
            level_detail: label(LEVELS[0].detail, font)?,
            cancel: child(w!("BUTTON"), "Cancel", tab, ID_CANCEL, font)?,
            add: child(w!("BUTTON"), "Add phone", tab | BS_DEFPUSHBUTTON as u32, ID_ADD, font)?,
            qr: Some(qr.clone()),
            qr_at: RECT::default(),
        };
        SendMessageW(widgets.code, EM_SETLIMITTEXT, Some(WPARAM(6)), None);
        SendMessageW(widgets.code, EM_SETCUEBANNER, Some(WPARAM(1)), Some(LPARAM(w!("000000").as_ptr() as isize)));
        for level in &LEVELS {
            SendMessageW(widgets.level, CB_ADDSTRING, None, Some(LPARAM(HSTRING::from(level.title).as_ptr() as isize)));
        }
        SendMessageW(widgets.level, CB_SETCURSEL, Some(WPARAM(0)), None);
        widgets.arrange();

        let mut frame = RECT::default();
        GetWindowRect(window, &mut frame)?;
        let (w, h) = (frame.right - frame.left, frame.bottom - frame.top);
        let (x, y) = ((GetSystemMetrics(SM_CXSCREEN) - w) / 2, (GetSystemMetrics(SM_CYSCREEN) - h) / 3);
        let _ = SetWindowPos(window, None, x.max(0), y.max(0), 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_SHOWWINDOW);
        let _ = SetForegroundWindow(window);
        Ok(widgets)
    }
}

pub fn show_window(
    session: Session, qr: &QrCode, computer: &str, commands: &Receiver<Command>, up: Box<dyn FnOnce(Result<()>)>,
) -> Ended {
    let widgets = match start(qr, computer) {
        Ok(w) => w,
        Err(e) => {
            up(Err(HelperError::new("no-display", format!("the pairing window could not be shown: {:#x}", e.code().0))));
            return Ended::Closed;
        }
    };
    let (window, font, bold) = (widgets.window, widgets.font, widgets.bold);
    OPEN.with(|o| *o.borrow_mut() = Some(Open { session, widgets, commands, ended: None }));
    up(Ok(()));
    // SAFETY: the message loop of the thread that made the window; `commands` outlives it, and everything is freed once, after it.
    unsafe {
        SetTimer(Some(window), TIMER, TICK_MS, None);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            if !IsDialogMessageW(window, &message).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        let _ = KillTimer(Some(window), TIMER);
        let ended = OPEN.with(|o| o.borrow_mut().take()).and_then(|o| o.ended).unwrap_or(Ended::Closed);
        let _ = DestroyWindow(window);
        let _ = DeleteObject(HGDIOBJ(font.0));
        let _ = DeleteObject(HGDIOBJ(bold.0));
        // What is left for the closed window, a second WM_QUIT included, must not end the next one.
        while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {}
        ended
    }
}
