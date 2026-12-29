//! The pairing window in GTK 3.

use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_int, c_uint, c_void};
use std::ptr::{null, null_mut};
use std::sync::mpsc::Receiver;

use qrcodegen::QrCode;
use zeroize::Zeroizing;

use super::dl::Library;
use crate::error::{HelperError, Result};
use crate::pairing::{After, Command, Form, LEVELS, PresenceKind, Session, View};
use crate::protocol::{Ended, pump};

type Widget = *mut c_void;
type Cairo = *mut c_void;

/// Declares the functions this window uses and loads them from their library.
macro_rules! functions {
    ($name:ident: $($lib:literal { $($f:ident($($arg:ty),*) $(-> $ret:ty)?;)* })*) => {
        struct $name { $($($f: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)*)* }
        impl $name {
            fn load() -> Result<Self> {
                $($(let $f;)* {
                    let lib = Library::open($lib, "no-display")?;
                    // SAFETY: the types are those of the headers.
                    unsafe { $($f = lib.get(CStr::from_bytes_with_nul_unchecked(concat!(stringify!($f), "\0").as_bytes()));)* }
                })*
                Ok(Self { $($($f,)*)* })
            }
        }
    };
}

functions!(Gtk:
    c"libgtk-3.so.0" {
        gtk_init_check(*mut c_int, *mut c_void) -> c_int;
        gtk_window_new(c_int) -> Widget;
        gtk_window_set_title(Widget, *const c_char);
        gtk_window_set_resizable(Widget, c_int);
        gtk_window_set_position(Widget, c_int);
        gtk_window_set_keep_above(Widget, c_int);
        gtk_window_present(Widget);
        gtk_window_set_default(Widget, Widget);
        gtk_container_set_border_width(Widget, c_uint);
        gtk_container_add(Widget, Widget);
        gtk_box_new(c_int, c_int) -> Widget;
        gtk_box_pack_start(Widget, Widget, c_int, c_int, c_uint);
        gtk_label_new(*const c_char) -> Widget;
        gtk_label_set_text(Widget, *const c_char);
        gtk_label_set_line_wrap(Widget, c_int);
        gtk_label_set_max_width_chars(Widget, c_int);
        gtk_label_set_width_chars(Widget, c_int);
        gtk_label_set_xalign(Widget, f32);
        gtk_label_set_mnemonic_widget(Widget, Widget);
        gtk_label_set_attributes(Widget, *mut c_void);
        gtk_entry_new() -> Widget;
        gtk_entry_set_visibility(Widget, c_int);
        gtk_entry_set_max_length(Widget, c_int);
        gtk_entry_set_activates_default(Widget, c_int);
        gtk_entry_get_text(Widget) -> *const c_char;
        gtk_entry_set_text(Widget, *const c_char);
        gtk_combo_box_text_new() -> Widget;
        gtk_combo_box_text_append_text(Widget, *const c_char);
        gtk_combo_box_get_active(Widget) -> c_int;
        gtk_combo_box_set_active(Widget, c_int);
        gtk_button_new_with_label(*const c_char) -> Widget;
        gtk_button_set_label(Widget, *const c_char);
        gtk_drawing_area_new() -> Widget;
        gtk_widget_set_size_request(Widget, c_int, c_int);
        gtk_widget_set_halign(Widget, c_int);
        gtk_widget_set_can_default(Widget, c_int);
        gtk_widget_set_sensitive(Widget, c_int);
        gtk_widget_set_no_show_all(Widget, c_int);
        gtk_widget_show(Widget);
        gtk_widget_show_all(Widget);
        gtk_widget_hide(Widget);
        gtk_widget_grab_focus(Widget);
        gtk_widget_destroy(Widget);
        gtk_main();
        gtk_main_quit();
        gtk_events_pending() -> c_int;
        gtk_main_iteration() -> c_int;
    }
    c"libgobject-2.0.so.0" {
        g_signal_connect_data(*mut c_void, *const c_char, *const c_void, *mut c_void, *const c_void, c_int) -> u64;
    }
    c"libglib-2.0.so.0" {
        g_timeout_add(c_uint, unsafe extern "C" fn(*mut c_void) -> c_int, *mut c_void) -> c_uint;
        g_source_remove(c_uint) -> c_int;
        g_set_prgname(*const c_char);
    }
    c"libpango-1.0.so.0" {
        pango_attr_list_new() -> *mut c_void;
        pango_attr_list_insert(*mut c_void, *mut c_void);
        pango_attr_list_unref(*mut c_void);
        pango_attr_weight_new(c_int) -> *mut c_void;
        pango_attr_scale_new(f64) -> *mut c_void;
    }
    c"libcairo.so.2" {
        cairo_set_source_rgb(Cairo, f64, f64, f64);
        cairo_set_antialias(Cairo, c_int);
        cairo_paint(Cairo);
        cairo_rectangle(Cairo, f64, f64, f64, f64);
        cairo_fill(Cairo);
    }
);

const VERTICAL: c_int = 1;
const HORIZONTAL: c_int = 0;
const CENTER: c_int = 3;
const END: c_int = 2;
const TICK_MS: c_uint = 60;
/// Modules of white around a QR code, as its standard asks.
const QUIET: i32 = 4;
/// Pixels per module: whole ones, so that the code stays sharp.
const MODULE: i32 = 3;

fn c(text: &str) -> CString {
    CString::new(text.replace('\0', "")).expect("the NULs are gone")
}

struct Widgets {
    gtk: &'static Gtk,
    window: Widget,
    code_area: Widget,
    status: Widget,
    form: Widget,
    phone: Widget,
    code: Widget,
    level: Widget,
    level_detail: Widget,
    password_label: Widget,
    password: Widget,
    again_box: Widget,
    again: Widget,
    add: Widget,
}

impl Widgets {
    fn text(&self, entry: Widget) -> Zeroizing<String> {
        // SAFETY: the entry lives as long as the window, and its text is NUL-terminated.
        unsafe { Zeroizing::new(CStr::from_ptr((self.gtk.gtk_entry_get_text)(entry)).to_string_lossy().into_owned()) }
    }
    fn level(&self) -> usize {
        // SAFETY: the box lives as long as the window.
        unsafe { (self.gtk.gtk_combo_box_get_active)(self.level) }.max(0) as usize
    }
}

impl View for Widgets {
    fn show_form(&mut self, phone: &str, presence: PresenceKind) {
        // SAFETY (this whole impl): calls on widgets of the open window, on the thread that runs GTK.
        unsafe {
            let g = self.gtk;
            (g.gtk_widget_hide)(self.code_area);
            (g.gtk_label_set_text)(self.phone, c(phone).as_ptr());
            if presence == PresenceKind::NewPassword {
                let text = c"Choose a pairing password. Agetor asks for it again when you add another phone. Nobody can look it up for you.";
                (g.gtk_label_set_text)(self.password_label, text.as_ptr());
            } else {
                (g.gtk_widget_hide)(self.again_box);
            }
            (g.gtk_widget_show)(self.form);
            (g.gtk_window_set_default)(self.window, self.add); // for Enter; hiding the form would have undone it
            (g.gtk_widget_grab_focus)(self.code);
            (g.gtk_window_present)(self.window);
        }
    }
    fn set_status(&mut self, text: &str) {
        unsafe { (self.gtk.gtk_label_set_text)(self.status, c(text).as_ptr()) }
    }
    fn set_button(&mut self, text: &str, enabled: bool) {
        unsafe {
            (self.gtk.gtk_button_set_label)(self.add, c(text).as_ptr());
            (self.gtk.gtk_widget_set_sensitive)(self.add, enabled as c_int);
        }
    }
    fn clear_code(&mut self) {
        unsafe {
            (self.gtk.gtk_entry_set_text)(self.code, c"".as_ptr());
            (self.gtk.gtk_widget_grab_focus)(self.code);
        }
    }
    fn clear_passwords(&mut self) {
        unsafe {
            (self.gtk.gtk_entry_set_text)(self.password, c"".as_ptr());
            (self.gtk.gtk_entry_set_text)(self.again, c"".as_ptr());
            (self.gtk.gtk_widget_grab_focus)(self.password);
        }
    }
}

/// What the callbacks of the open window work on. One window at a time, always on the main thread.
struct Open {
    session: Session,
    widgets: Widgets,
    qr: QrCode,
    commands: *const Receiver<Command>,
    ended: Option<Ended>,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
}

/// Runs `f` on the open window, unless a call from GTK is nested in another one: that one is dropped.
fn with_open(f: impl FnOnce(&mut Open)) {
    let quit = OPEN.with(|o| {
        let Ok(mut open) = o.try_borrow_mut() else { return None };
        let open = open.as_mut()?;
        if open.ended.is_none() {
            f(open);
        }
        open.ended.map(|_| open.widgets.gtk.gtk_main_quit)
    });
    if let Some(quit) = quit {
        // SAFETY: called from inside gtk_main.
        unsafe { quit() }
    }
}

unsafe extern "C" fn on_tick(_: *mut c_void) -> c_int {
    // SAFETY: `show_window` keeps the receiver alive while the window is open.
    with_open(|o| o.ended = pump(&mut o.session, &mut o.widgets, unsafe { &*o.commands }));
    1
}

unsafe extern "C" fn on_add(_: Widget, _: *mut c_void) {
    with_open(|o| {
        let w = &o.widgets;
        let form = Form { code: w.text(w.code).to_string(), level: w.level(), password: w.text(w.password), password_again: w.text(w.again) };
        if o.session.submit(form, &mut o.widgets) == After::Close {
            o.ended = Some(Ended::Closed);
        }
    });
}

unsafe extern "C" fn on_cancel(_: Widget, _: *mut c_void) {
    with_open(|o| {
        o.session.cancel("cancelled");
        o.ended = Some(Ended::Closed);
    });
}

unsafe extern "C" fn on_close(_: Widget, _: *mut c_void, _: *mut c_void) -> c_int {
    with_open(|o| {
        o.session.closed();
        o.ended = Some(Ended::Closed);
    });
    1 // `show_window` destroys it
}

unsafe extern "C" fn on_level(_: Widget, _: *mut c_void) {
    with_open(|o| {
        let detail = c(LEVELS[o.widgets.level().min(LEVELS.len() - 1)].detail);
        // SAFETY: a label of the open window.
        unsafe { (o.widgets.gtk.gtk_label_set_text)(o.widgets.level_detail, detail.as_ptr()) };
        o.session.level_changed(&mut o.widgets);
    });
}

/// Black on white whatever the theme: phones don't read an inverted code well.
unsafe extern "C" fn on_draw(_: Widget, cr: Cairo, _: *mut c_void) -> c_int {
    OPEN.with(|o| {
        let Ok(open) = o.try_borrow() else { return };
        let Some(open) = open.as_ref() else { return };
        let (g, qr) = (open.widgets.gtk, &open.qr);
        let module = f64::from(MODULE);
        // SAFETY: the context is valid for this call.
        unsafe {
            (g.cairo_set_source_rgb)(cr, 1.0, 1.0, 1.0);
            (g.cairo_paint)(cr);
            (g.cairo_set_source_rgb)(cr, 0.0, 0.0, 0.0);
            (g.cairo_set_antialias)(cr, 1);
            for y in 0..qr.size() {
                for x in (0..qr.size()).filter(|x| qr.get_module(*x, y)) {
                    let at = |n: i32| f64::from(n + QUIET) * module;
                    (g.cairo_rectangle)(cr, at(x), at(y), module, module);
                }
            }
            (g.cairo_fill)(cr);
        }
    });
    1
}

fn gtk() -> Result<&'static Gtk> {
    static GTK: std::sync::OnceLock<Result<Gtk>> = std::sync::OnceLock::new();
    let g = GTK
        .get_or_init(|| {
            let g = Gtk::load()?;
            // SAFETY: the first calls into GTK, on the main thread.
            unsafe {
                (g.g_set_prgname)(c"agetor".as_ptr());
                if (g.gtk_init_check)(null_mut(), null_mut()) == 0 {
                    return Err(HelperError::new("no-display", "there is no screen to show the pairing window on"));
                }
            }
            Ok(g)
        })
        .as_ref();
    g.map_err(Clone::clone)
}

unsafe fn build(g: &'static Gtk, computer: &str, code_side: c_int) -> Widgets {
    // SAFETY: the caller has started GTK on this thread; every widget is put into the window, which owns it from then on.
    unsafe {
        let label = |text: &CStr, chars: c_int| {
            let l = (g.gtk_label_new)(text.as_ptr());
            (g.gtk_label_set_line_wrap)(l, 1);
            (g.gtk_label_set_width_chars)(l, chars);
            (g.gtk_label_set_max_width_chars)(l, chars);
            (g.gtk_label_set_xalign)(l, 0.0);
            l
        };
        let bold = |l: Widget, scale: f64| {
            let attrs = (g.pango_attr_list_new)();
            (g.pango_attr_list_insert)(attrs, (g.pango_attr_weight_new)(700));
            (g.pango_attr_list_insert)(attrs, (g.pango_attr_scale_new)(scale));
            (g.gtk_label_set_attributes)(l, attrs);
            (g.pango_attr_list_unref)(attrs);
        };
        let column = |spacing: c_int| (g.gtk_box_new)(VERTICAL, spacing);
        let put = |to: Widget, w: Widget| (g.gtk_box_pack_start)(to, w, 0, 1, 0);
        let on = |w: Widget, signal: &CStr, f: *const c_void| {
            (g.g_signal_connect_data)(w, signal.as_ptr(), f, null_mut(), null(), 0);
        };
        let field = |to: Widget, text: &CStr, w: Widget| {
            let name = label(text, 46);
            (g.gtk_label_set_mnemonic_widget)(name, w);
            put(to, name);
            put(to, w);
            name
        };
        let password = || {
            let e = (g.gtk_entry_new)();
            (g.gtk_entry_set_visibility)(e, 0);
            (g.gtk_entry_set_max_length)(e, 256);
            (g.gtk_entry_set_activates_default)(e, 1);
            e
        };

        let window = (g.gtk_window_new)(0);
        (g.gtk_window_set_title)(window, c"Pair a Phone".as_ptr());
        (g.gtk_window_set_resizable)(window, 0);
        (g.gtk_window_set_position)(window, 1);
        (g.gtk_window_set_keep_above)(window, 1);
        (g.gtk_container_set_border_width)(window, 24);
        let root = column(12);
        (g.gtk_container_add)(window, root);

        let heading = label(&c(&format!("Pair a phone with {computer}")), 40);
        bold(heading, 1.2);
        put(root, heading);
        put(root, label(c"Only continue if you chose Pair a Phone from Agetor's menu.", 46));
        let code_area = (g.gtk_drawing_area_new)();
        (g.gtk_widget_set_size_request)(code_area, code_side, code_side);
        (g.gtk_widget_set_halign)(code_area, CENTER);
        put(root, code_area);
        let status = label(c"Scan this code with the Agetor app. It works for 2 minutes.", 46);
        put(root, status);

        let form = column(8);
        put(root, form);
        let phone = label(c"", 40);
        bold(phone, 1.0);
        put(form, phone);
        let code = (g.gtk_entry_new)();
        (g.gtk_entry_set_max_length)(code, 12);
        (g.gtk_entry_set_activates_default)(code, 1);
        field(form, c"6-digit code shown on the phone", code);
        let level = (g.gtk_combo_box_text_new)();
        for l in &LEVELS {
            (g.gtk_combo_box_text_append_text)(level, c(l.title).as_ptr());
        }
        (g.gtk_combo_box_set_active)(level, 0);
        field(form, c"What this phone may do", level);
        let level_detail = label(&c(LEVELS[0].detail), 46);
        put(form, level_detail);
        let (password_box, first) = (column(8), password());
        let password_label = field(password_box, c"Your pairing password", first);
        put(form, password_box);
        let (again_box, again) = (column(8), password());
        field(again_box, c"The same password again", again);
        put(form, again_box);
        let buttons = (g.gtk_box_new)(HORIZONTAL, 12);
        (g.gtk_widget_set_halign)(buttons, END);
        let cancel = (g.gtk_button_new_with_label)(c"Cancel".as_ptr());
        let add = (g.gtk_button_new_with_label)(c"Add phone".as_ptr());
        put(buttons, cancel);
        put(buttons, add);
        put(form, buttons);
        (g.gtk_widget_set_can_default)(add, 1);

        on(window, c"delete-event", on_close as *const c_void);
        on(code_area, c"draw", on_draw as *const c_void);
        on(level, c"changed", on_level as *const c_void);
        on(cancel, c"clicked", on_cancel as *const c_void);
        on(add, c"clicked", on_add as *const c_void);

        (g.gtk_widget_show_all)(form);
        (g.gtk_widget_hide)(form);
        (g.gtk_widget_set_no_show_all)(form, 1);
        (g.gtk_widget_show_all)(window);
        Widgets {
            gtk: g, window, code_area, status, form, phone, code, level, level_detail, password_label, password: first, again_box,
            again, add,
        }
    }
}

pub fn show_window(
    session: Session, qr: &QrCode, computer: &str, commands: &Receiver<Command>, up: Box<dyn FnOnce(Result<()>)>,
) -> Ended {
    let g = match gtk() {
        Ok(g) => g,
        Err(e) => {
            up(Err(e));
            return Ended::Closed;
        }
    };
    // SAFETY: GTK is running on this thread; `commands` outlives `gtk_main`, and the window is destroyed once, after its state is gone.
    unsafe {
        let widgets = build(g, computer, (qr.size() + 2 * QUIET) * MODULE);
        let window = widgets.window;
        OPEN.with(|o| *o.borrow_mut() = Some(Open { session, widgets, qr: qr.clone(), commands, ended: None }));
        (g.gtk_window_present)(window);
        up(Ok(()));
        let timer = (g.g_timeout_add)(TICK_MS, on_tick, null_mut());
        (g.gtk_main)();
        (g.g_source_remove)(timer);
        let ended = OPEN.with(|o| o.borrow_mut().take()).and_then(|o| o.ended).unwrap_or(Ended::Closed);
        (g.gtk_widget_destroy)(window);
        // The window goes from the screen now, not with the next pairing.
        while (g.gtk_events_pending)() != 0 {
            (g.gtk_main_iteration)();
        }
        ended
    }
}
