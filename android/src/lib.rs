// SPDX-License-Identifier: GPL-3.0-or-later
//! The JNI layer: the engine's C functions (engine/include/inkleaf_engine.h)
//! for the Kotlin app, as `io.github.priyanshdas.inkleaf.engine.Native`
//! (android/kotlin). Each function here is one `external fun` there.
//!
//! The rules, the same everywhere:
//!   - documents and other open things are `Long` handles, freed with their `…Free`;
//!   - text and JSON are `String`, file data is `ByteArray`;
//!   - a failure throws `EngineException(code, message)`, with the engine's
//!     own error code (IK_ERR_*) and message;
//!   - calls that give back more than one thing return an `Output`.

#![allow(clippy::missing_safety_doc, clippy::too_many_arguments)]

use inkleaf_engine::capi::*;
use jni::objects::{GlobalRef, JByteArray, JClass, JObject, JObjectArray, JString, JValue};
use jni::sys::{jboolean, jbyteArray, jdouble, jdoubleArray, jint, jintArray, jlong, jobject, jstring, JNI_FALSE, JNI_TRUE};
use jni::{JNIEnv, JavaVM};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr::{null, null_mut};

const EXCEPTION: &str = "io/github/priyanshdas/inkleaf/engine/EngineException";
const OUTPUT: &str = "io/github/priyanshdas/inkleaf/engine/Output";
/// Android's bitmaps want RGBA (IK_RGBA in the header).
const IK_RGBA: c_int = 1;

// --- going in -------------------------------------------------------------------------------

/// A Kotlin string as C text; None for null.
fn text(env: &mut JNIEnv, s: &JString) -> Option<CString> {
    if s.is_null() {
        return None;
    }
    let value: String = env.get_string(s).ok()?.into();
    // a NUL inside would cut the text short; none belong in what the app sends
    CString::new(value.replace('\0', "")).ok()
}

fn ptr(s: &Option<CString>) -> *const c_char {
    s.as_ref().map_or(null(), |c| c.as_ptr())
}

fn bytes(env: &mut JNIEnv, array: &JByteArray) -> Vec<u8> {
    if array.is_null() {
        return Vec::new();
    }
    env.convert_byte_array(array).unwrap_or_default()
}

fn flag(b: jboolean) -> c_int {
    (b != JNI_FALSE) as c_int
}

fn boolean(b: bool) -> jboolean {
    if b { JNI_TRUE } else { JNI_FALSE }
}

// --- coming out -----------------------------------------------------------------------------

/// Throws EngineException with the engine's last error (unless Kotlin already threw).
fn throw(env: &mut JNIEnv, code: c_int) {
    if env.exception_check().unwrap_or(false) {
        return;
    }
    // SAFETY: ik_last_error always gives a valid string for this thread
    let message = unsafe { CStr::from_ptr(ik_last_error()) }.to_string_lossy().into_owned();
    let message = if message.is_empty() { "Something went wrong inside InkLeaf's PDF engine.".to_string() } else { message };
    let Ok(jmessage) = env.new_string(&message) else { return };
    match env.new_object(EXCEPTION, "(ILjava/lang/String;)V", &[JValue::Int(code), JValue::Object(&jmessage)]) {
        Ok(e) => {
            let _ = env.throw(jni::objects::JThrowable::from(e));
        }
        Err(_) => {
            let _ = env.throw_new("java/lang/RuntimeException", message);
        }
    }
}

/// A status: Some(value) when it worked, None (and thrown) when it didn't.
fn check(env: &mut JNIEnv, status: c_int) -> Option<c_int> {
    if status < 0 {
        throw(env, status);
        None
    } else {
        Some(status)
    }
}

/// Takes an engine string; None if there wasn't one.
fn take(text: *mut c_char) -> Option<String> {
    if text.is_null() {
        return None;
    }
    // SAFETY: the engine's string, read then freed once
    let value = unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned();
    unsafe { ik_string_free(text) };
    Some(value)
}

fn jtext(env: &mut JNIEnv, value: Option<String>) -> jstring {
    value.and_then(|v| env.new_string(v).ok()).map_or(null_mut(), |s| s.into_raw())
}

/// The code of the last failure, for calls that give back NULL.
fn last_code() -> c_int {
    let code = ik_last_error_code();
    if code < 0 { code } else { IK_ERR_FAILED }
}

/// An engine string, or a throw when there's none (its call failed).
fn string_or_throw(env: &mut JNIEnv, text: *mut c_char) -> jstring {
    match take(text) {
        Some(v) => jtext(env, Some(v)),
        None => {
            throw(env, last_code());
            null_mut()
        }
    }
}

fn take_bytes(out: IkBytes) -> Vec<u8> {
    if out.data.is_null() {
        return Vec::new();
    }
    // SAFETY: the engine's bytes, copied then freed once
    let value = unsafe { std::slice::from_raw_parts(out.data, out.len) }.to_vec();
    unsafe { ik_bytes_free(out) };
    value
}

fn jbytes(env: &mut JNIEnv, value: Vec<u8>) -> jbyteArray {
    env.byte_array_from_slice(&value).map_or(null_mut(), |a| a.into_raw())
}

fn empty() -> IkBytes {
    IkBytes { data: null_mut(), len: 0 }
}

/// Bytes from a call with a status, or a throw.
fn bytes_or_throw(env: &mut JNIEnv, status: c_int, out: IkBytes) -> jbyteArray {
    match check(env, status) {
        Some(_) => {
            let value = take_bytes(out);
            jbytes(env, value)
        }
        None => null_mut(),
    }
}

/// An Output(bytes, text, number) for calls that give back more than one thing.
fn output(env: &mut JNIEnv, data: Option<Vec<u8>>, text: Option<String>, number: i64) -> jobject {
    let data = match data {
        Some(d) => env.byte_array_from_slice(&d).map(JObject::from).unwrap_or_else(|_| JObject::null()),
        None => JObject::null(),
    };
    let text = match text {
        Some(t) => env.new_string(t).map(JObject::from).unwrap_or_else(|_| JObject::null()),
        None => JObject::null(),
    };
    env.new_object(OUTPUT, "([BLjava/lang/String;J)V", &[JValue::Object(&data), JValue::Object(&text), JValue::Long(number)])
        .map_or(null_mut(), |o| o.into_raw())
}

fn ints(env: &mut JNIEnv, values: &[i32]) -> jintArray {
    let Ok(array) = env.new_int_array(values.len() as i32) else { return null_mut() };
    let _ = env.set_int_array_region(&array, 0, values);
    array.into_raw()
}

fn doubles(env: &mut JNIEnv, values: &[f64]) -> jdoubleArray {
    let Ok(array) = env.new_double_array(values.len() as i32) else { return null_mut() };
    let _ = env.set_double_array_region(&array, 0, values);
    array.into_raw()
}

// --- callbacks ------------------------------------------------------------------------------

/// A Kotlin `Progress` being told, during the call that was given it.
struct ProgressCall<'a, 'l> {
    env: &'a mut JNIEnv<'l>,
    listener: &'a JObject<'l>,
}

unsafe extern "C" fn progress_told(context: *mut c_void, done: c_int, total: c_int) -> c_int {
    // SAFETY: the context is the ProgressCall made for this very call, on this thread
    let call = unsafe { &mut *(context as *mut ProgressCall) };
    if call.listener.is_null() {
        return 1;
    }
    match call.env.call_method(call.listener, "report", "(II)Z", &[JValue::Int(done), JValue::Int(total)]).and_then(|v| v.z()) {
        Ok(go_on) => go_on as c_int,
        // Kotlin threw: stop, and let its exception through
        Err(_) => 0,
    }
}

/// Runs `f` with a progress callback for `listener` (which may be null).
fn with_progress<'l, T>(env: &mut JNIEnv<'l>, listener: &JObject<'l>, f: impl FnOnce(IkProgress, *mut c_void) -> T) -> T {
    // SAFETY: the clone is only used inside this call, on this thread
    let mut inner = unsafe { env.unsafe_clone() };
    let mut call = ProgressCall { env: &mut inner, listener };
    f(Some(progress_told), &mut call as *mut ProgressCall as *mut c_void)
}

/// A Kotlin `SendEvents`, told from the engine's own threads.
struct SendListener {
    vm: JavaVM,
    listener: GlobalRef,
}

unsafe extern "C" fn send_told(context: *mut c_void, id: *const c_char, state: c_int, percent: c_int, message: *const c_char) {
    // SAFETY: the listener lives as long as the app (it's kept for every send)
    let listener = unsafe { &*(context as *const SendListener) };
    let Ok(mut env) = listener.vm.attach_current_thread_as_daemon() else { return };
    // SAFETY: the engine passes valid strings for the length of this call
    let (id, message) = unsafe { (CStr::from_ptr(id).to_string_lossy().into_owned(), CStr::from_ptr(message).to_string_lossy().into_owned()) };
    let (Ok(jid), Ok(jmessage)) = (env.new_string(id), env.new_string(message)) else { return };
    let _ = env.call_method(
        listener.listener.as_obj(),
        "event",
        "(Ljava/lang/String;IILjava/lang/String;)V",
        &[JValue::Object(&jid), JValue::Int(state), JValue::Int(percent), JValue::Object(&jmessage)],
    );
    // nobody to hand an exception to on this thread
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
}

// --- the functions ---------------------------------------------------------------------------

/// Declares a JNI function for `Native.<name>` without repeating the long prefix.
macro_rules! native {
    ($name:ident ( $env:ident $(, $arg:ident : $ty:ty)* ) -> $ret:ty $body:block) => {
        #[no_mangle]
        pub extern "system" fn $name<'l>(mut $env: JNIEnv<'l>, _class: JClass<'l> $(, $arg: $ty)*) -> $ret {
            #[allow(unused_unsafe)]
            unsafe { $body }
        }
    };
}

// general ------------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_version(env) -> jstring {
    let v = CStr::from_ptr(ik_version()).to_string_lossy().into_owned();
    jtext(&mut env, Some(v))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_start(env, library: JString<'l>) -> () {
    let library = text(&mut env, &library);
    check(&mut env, ik_start(ptr(&library)));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_relaySet(env, url: JString<'l>) -> () {
    let url = text(&mut env, &url);
    check(&mut env, ik_relay_set(ptr(&url)));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_cancelNew(env) -> jlong {
    let _ = &mut env;
    ik_cancel_new() as jlong
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_cancelSet(env, cancel: jlong) -> () {
    let _ = &mut env;
    ik_cancel_set(cancel as *mut IkCancel);
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_cancelFree(env, cancel: jlong) -> () {
    let _ = &mut env;
    ik_cancel_free(cancel as *mut IkCancel);
});

// a PDF, read only -----------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfOpen(env, data: JByteArray<'l>, password: JString<'l>) -> jlong {
    let (data, password) = (bytes(&mut env, &data), text(&mut env, &password));
    let mut code = IK_OK;
    let pdf = ik_pdf_open(data.as_ptr(), data.len(), ptr(&password), &mut code);
    if pdf.is_null() {
        throw(&mut env, if code < 0 { code } else { IK_ERR_FAILED });
    }
    pdf as jlong
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfClose(env, pdf: jlong) -> () {
    let _ = &mut env;
    ik_pdf_close(pdf as *mut IkPdf);
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfPageCount(env, pdf: jlong) -> jint {
    check(&mut env, ik_pdf_page_count(pdf as *const IkPdf)).unwrap_or(0)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfPageGeometry(env, pdf: jlong, page: jint) -> jdoubleArray {
    let mut g = IkPageGeometry { x: 0.0, y: 0.0, width: 0.0, height: 0.0, rotate: 0 };
    match check(&mut env, ik_pdf_page_geometry(pdf as *const IkPdf, page, &mut g)) {
        Some(_) => doubles(&mut env, &[g.x, g.y, g.width, g.height, g.rotate as f64]),
        None => null_mut(),
    }
});

/// A drawn picture's pixels, RGBA, or null when its drawing was cancelled.
fn drawn(env: &mut JNIEnv, status: c_int, bitmap: IkBitmap) -> jobject {
    match check(env, status) {
        Some(_) if !bitmap.pixels.is_null() => {
            let len = bitmap.width as usize * bitmap.height as usize * 4;
            // SAFETY: the engine's pixels, copied then freed once
            let pixels = unsafe { std::slice::from_raw_parts(bitmap.pixels, len) }.to_vec();
            let (w, h) = (bitmap.width, bitmap.height);
            unsafe { ik_bitmap_free(bitmap) };
            output(env, Some(pixels), None, ((w as i64) << 32) | h as i64)
        }
        _ => null_mut(),
    }
}

fn no_bitmap() -> IkBitmap {
    IkBitmap { pixels: null_mut(), width: 0, height: 0 }
}

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfDraw(
    env, pdf: jlong, page: jint, rotation: jint, scale: jdouble, x: jint, y: jint, width: jint, height: jint, flags: jint, cancel: jlong
) -> jobject {
    let mut out = no_bitmap();
    let status = ik_pdf_draw(pdf as *const IkPdf, page, rotation, scale, x, y, width, height, IK_RGBA, flags, cancel as *const IkCancel, &mut out);
    drawn(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfPagePicture(env, pdf: jlong, page: jint, dpi: jdouble, format: jint, quality: jint) -> jbyteArray {
    let mut out = empty();
    let status = ik_pdf_page_picture(pdf as *const IkPdf, page, dpi, format, quality, &mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfExport(env, pdf: jlong, format: jint, title: JString<'l>, progress: JObject<'l>) -> jbyteArray {
    let title = text(&mut env, &title);
    let mut out = empty();
    let status = with_progress(&mut env, &progress, |f, c| ik_pdf_export(pdf as *const IkPdf, format, ptr(&title), f, c, &mut out));
    bytes_or_throw(&mut env, status, out)
});

// whole files ------------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_imagesToPdf(env, images: JObjectArray<'l>, fit: jint) -> jbyteArray {
    let count = env.get_array_length(&images).unwrap_or(0);
    let mut pictures: Vec<Vec<u8>> = Vec::with_capacity(count as usize);
    for i in 0..count {
        let Ok(item) = env.get_object_array_element(&images, i) else { break };
        pictures.push(bytes(&mut env, &JByteArray::from(item)));
    }
    let list: Vec<IkBytes> = pictures.iter_mut().map(|p| IkBytes { data: p.as_mut_ptr(), len: p.len() }).collect();
    let mut out = empty();
    let status = ik_images_to_pdf(list.as_ptr(), list.len(), fit, &mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fileInspect(env, data: JByteArray<'l>) -> jintArray {
    let data = bytes(&mut env, &data);
    let mut out = IkInspection { encrypted: 0, opens_without_password: 0, page_count: 0 };
    match check(&mut env, ik_file_inspect(data.as_ptr(), data.len(), &mut out)) {
        Some(_) => ints(&mut env, &[out.encrypted as i32, out.opens_without_password as i32, out.page_count as i32]),
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fileDecrypt(env, data: JByteArray<'l>, password: JString<'l>) -> jbyteArray {
    let (data, password) = (bytes(&mut env, &data), text(&mut env, &password));
    let mut out = empty();
    let status = ik_file_decrypt(data.as_ptr(), data.len(), ptr(&password), &mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fileRepair(env, data: JByteArray<'l>) -> jbyteArray {
    let data = bytes(&mut env, &data);
    let mut out = empty();
    let status = ik_file_repair(data.as_ptr(), data.len(), &mut out);
    bytes_or_throw(&mut env, status, out)
});

/// A call that makes a file and a JSON report: Output(file, report).
fn file_and_report(env: &mut JNIEnv, status: c_int, out: IkBytes, report: *mut c_char) -> jobject {
    let report = take(report);
    match check(env, status) {
        Some(_) => {
            let data = take_bytes(out);
            output(env, Some(data), report, 0)
        }
        None => null_mut(),
    }
}

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fileCompress(env, data: JByteArray<'l>, level: jint) -> jobject {
    let data = bytes(&mut env, &data);
    let (mut out, mut report) = (empty(), null_mut());
    let status = ik_file_compress(data.as_ptr(), data.len(), level, &mut out, &mut report);
    file_and_report(&mut env, status, out, report)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fileProtect(env, data: JByteArray<'l>, request: JString<'l>) -> jbyteArray {
    let (data, request) = (bytes(&mut env, &data), text(&mut env, &request));
    let mut out = empty();
    let status = ik_file_protect(data.as_ptr(), data.len(), ptr(&request), &mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fileRedact(env, data: JByteArray<'l>, jobs: JString<'l>) -> jobject {
    let (data, jobs) = (bytes(&mut env, &data), text(&mut env, &jobs));
    let (mut out, mut report) = (empty(), null_mut());
    let status = ik_file_redact(data.as_ptr(), data.len(), ptr(&jobs), &mut out, &mut report);
    file_and_report(&mut env, status, out, report)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_filePdfa(env, data: JByteArray<'l>, title: JString<'l>, fonts: JString<'l>) -> jobject {
    let (data, title, fonts) = (bytes(&mut env, &data), text(&mut env, &title), text(&mut env, &fonts));
    let (mut out, mut report) = (empty(), null_mut());
    let status = ik_file_pdfa(data.as_ptr(), data.len(), ptr(&title), ptr(&fonts), &mut out, &mut report);
    file_and_report(&mut env, status, out, report)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_compare(env, first: JByteArray<'l>, second: JByteArray<'l>) -> jstring {
    let (a, b) = (bytes(&mut env, &first), bytes(&mut env, &second));
    let mut changes = null_mut();
    match check(&mut env, ik_compare(a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut changes)) {
        Some(_) => string_or_throw(&mut env, changes),
        None => null_mut(),
    }
});

// fonts and text -----------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fontsAdd(
    env, key: JString<'l>, name: JString<'l>, source: jint, bold: jboolean, italic: jboolean, path: JString<'l>, index: jint
) -> () {
    let (key, name, path) = (text(&mut env, &key), text(&mut env, &name), text(&mut env, &path));
    check(&mut env, ik_fonts_add(ptr(&key), ptr(&name), source, flag(bold), flag(italic), ptr(&path), index));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fontsAddData(
    env, key: JString<'l>, name: JString<'l>, source: jint, bold: jboolean, italic: jboolean, data: JByteArray<'l>, index: jint
) -> () {
    let (key, name, data) = (text(&mut env, &key), text(&mut env, &name), bytes(&mut env, &data));
    check(&mut env, ik_fonts_add_data(ptr(&key), ptr(&name), source, flag(bold), flag(italic), data.as_ptr(), data.len(), index));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fontsAddScript(env, script: JString<'l>, bold: jboolean, italic: jboolean, path: JString<'l>, index: jint) -> () {
    let (script, path) = (text(&mut env, &script), text(&mut env, &path));
    check(&mut env, ik_fonts_add_script(ptr(&script), flag(bold), flag(italic), ptr(&path), index));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fontsSetHan(env, script: JString<'l>) -> () {
    let script = text(&mut env, &script);
    check(&mut env, ik_fonts_set_han(ptr(&script)));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_fontsList(env) -> jstring {
    string_or_throw(&mut env, ik_fonts_list())
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_textMeasure(env, style: JString<'l>) -> jdoubleArray {
    let style = text(&mut env, &style);
    let (mut w, mut h) = (0.0, 0.0);
    match check(&mut env, ik_text_measure(ptr(&style), &mut w, &mut h)) {
        Some(_) => doubles(&mut env, &[w, h]),
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_textMissingScripts(env, style: JString<'l>) -> jstring {
    let style = text(&mut env, &style);
    string_or_throw(&mut env, ik_text_missing_scripts(ptr(&style)))
});

// the editor ---------------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorOpen(env, data: JByteArray<'l>, name: JString<'l>, path: JString<'l>) -> jlong {
    let (data, name, path) = (bytes(&mut env, &data), text(&mut env, &name), text(&mut env, &path));
    let mut code = IK_OK;
    let editor = ik_editor_open(data.as_ptr(), data.len(), ptr(&name), ptr(&path), &mut code);
    if editor.is_null() {
        throw(&mut env, if code < 0 { code } else { IK_ERR_FAILED });
    }
    editor as jlong
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorFree(env, editor: jlong) -> () {
    let _ = &mut env;
    ik_editor_free(editor as *mut IkEditor);
});

/// Editor calls that just give back JSON.
macro_rules! editor_json {
    ($name:ident, $call:ident) => {
        native!($name(env, editor: jlong) -> jstring {
            string_or_throw(&mut env, $call(editor as *const IkEditor))
        });
    };
}
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorPages, ik_editor_pages);
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorForms, ik_editor_forms);
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorDecor, ik_editor_decor);
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorOutline, ik_editor_outline);
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSources, ik_editor_sources);
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorFileBookmarks, ik_editor_file_bookmarks);
editor_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorFormWidgets, ik_editor_form_widgets);

/// Editor calls about one page that give back JSON.
macro_rules! page_json {
    ($name:ident, $call:ident, $cast:ty) => {
        native!($name(env, editor: jlong, page: JString<'l>) -> jstring {
            let page = text(&mut env, &page);
            string_or_throw(&mut env, $call(editor as $cast, ptr(&page)))
        });
    };
}
page_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorMarks, ik_editor_marks, *const IkEditor);
page_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorDecorTexts, ik_editor_decor_texts, *const IkEditor);
page_json!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorTextRuns, ik_editor_text_runs, *mut IkEditor);

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorPagePixels(env, editor: jlong, page: JString<'l>, scale: jdouble) -> jintArray {
    let page = text(&mut env, &page);
    let (mut w, mut h) = (0u32, 0u32);
    match check(&mut env, ik_editor_page_pixels(editor as *const IkEditor, ptr(&page), scale, &mut w, &mut h)) {
        Some(_) => ints(&mut env, &[w as i32, h as i32]),
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorDraw(
    env, editor: jlong, page: JString<'l>, scale: jdouble, x: jint, y: jint, width: jint, height: jint, flags: jint, cancel: jlong
) -> jobject {
    let page = text(&mut env, &page);
    let mut out = no_bitmap();
    let status = ik_editor_draw(editor as *mut IkEditor, ptr(&page), scale, x, y, width, height, IK_RGBA, flags, cancel as *const IkCancel, &mut out);
    drawn(&mut env, status, out)
});

/// Editor calls that change one mark: give back 1 when it was found.
macro_rules! mark_call {
    ($name:ident, $call:ident) => {
        native!($name(env, editor: jlong, page: JString<'l>, mark: JString<'l>) -> jboolean {
            let (page, mark) = (text(&mut env, &page), text(&mut env, &mark));
            boolean(check(&mut env, $call(editor as *mut IkEditor, ptr(&page), ptr(&mark))).unwrap_or(0) == 1)
        });
    };
}
mark_call!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorAddMark, ik_editor_add_mark);
mark_call!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorUpdateMark, ik_editor_update_mark);
mark_call!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorRemoveMark, ik_editor_remove_mark);
mark_call!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorBringToFront, ik_editor_bring_to_front);

/// Editor calls with one text argument and a status back.
macro_rules! editor_set {
    ($name:ident, $call:ident) => {
        native!($name(env, editor: jlong, value: JString<'l>) -> jint {
            let value = text(&mut env, &value);
            check(&mut env, $call(editor as *mut IkEditor, ptr(&value))).unwrap_or(0)
        });
    };
}
editor_set!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSetDecor, ik_editor_set_decor);
editor_set!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSetOutline, ik_editor_set_outline);
editor_set!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorDeletePages, ik_editor_delete_pages);
editor_set!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSetDateText, ik_editor_set_date_text);
editor_set!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSetEnhance, ik_editor_set_enhance);

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSetForm(env, editor: jlong, name: JString<'l>, value: JString<'l>) -> jint {
    let (name, value) = (text(&mut env, &name), text(&mut env, &value));
    check(&mut env, ik_editor_set_form(editor as *mut IkEditor, ptr(&name), ptr(&value))).unwrap_or(0)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSetCrop(env, editor: jlong, pages: JString<'l>, crop: JString<'l>) -> jint {
    let (pages, crop) = (text(&mut env, &pages), text(&mut env, &crop));
    check(&mut env, ik_editor_set_crop(editor as *mut IkEditor, ptr(&pages), ptr(&crop))).unwrap_or(0)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorRotatePages(env, editor: jlong, pages: JString<'l>, degrees: jint) -> jint {
    let pages = text(&mut env, &pages);
    check(&mut env, ik_editor_rotate_pages(editor as *mut IkEditor, ptr(&pages), degrees)).unwrap_or(0)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorMovePages(env, editor: jlong, pages: JString<'l>, to: jint) -> jint {
    let pages = text(&mut env, &pages);
    check(&mut env, ik_editor_move_pages(editor as *mut IkEditor, ptr(&pages), to)).unwrap_or(0)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorAddSource(env, editor: jlong, data: JByteArray<'l>, name: JString<'l>) -> jstring {
    let (data, name) = (bytes(&mut env, &data), text(&mut env, &name));
    string_or_throw(&mut env, ik_editor_add_source(editor as *mut IkEditor, data.as_ptr(), data.len(), ptr(&name)))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorInsertPages(env, editor: jlong, at: jint, pages: JString<'l>) -> jstring {
    let pages = text(&mut env, &pages);
    string_or_throw(&mut env, ik_editor_insert_pages(editor as *mut IkEditor, at, ptr(&pages)))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorInsertBlankPages(env, editor: jlong, at: jint, count: jint, width: jdouble, height: jdouble) -> jstring {
    string_or_throw(&mut env, ik_editor_insert_blank_pages(editor as *mut IkEditor, at, count, width, height))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorAddPicture(env, editor: jlong, data: JByteArray<'l>) -> jstring {
    let data = bytes(&mut env, &data);
    string_or_throw(&mut env, ik_editor_add_picture(editor as *mut IkEditor, data.as_ptr(), data.len()))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorReplacementAt(env, editor: jlong, page: JString<'l>, x: jdouble, y: jdouble) -> jstring {
    let page = text(&mut env, &page);
    string_or_throw(&mut env, ik_editor_replacement_at(editor as *mut IkEditor, ptr(&page), x, y))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorFind(env, editor: jlong, query: JString<'l>, match_case: jboolean) -> jstring {
    let query = text(&mut env, &query);
    string_or_throw(&mut env, ik_editor_find(editor as *mut IkEditor, ptr(&query), flag(match_case)))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorCaretAt(env, editor: jlong, page: JString<'l>, x: jdouble, y: jdouble) -> jint {
    let page = text(&mut env, &page);
    let mut caret = 0;
    match check(&mut env, ik_editor_caret_at(editor as *mut IkEditor, ptr(&page), x, y, &mut caret)) {
        Some(1) => caret,
        _ => -1,
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorWordAt(env, editor: jlong, page: JString<'l>, x: jdouble, y: jdouble) -> jintArray {
    let page = text(&mut env, &page);
    let (mut start, mut end) = (0, 0);
    match check(&mut env, ik_editor_word_at(editor as *mut IkEditor, ptr(&page), x, y, &mut start, &mut end)) {
        Some(1) => ints(&mut env, &[start, end]),
        _ => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSelectedText(env, editor: jlong, page: JString<'l>, from: jint, to: jint) -> jstring {
    let page = text(&mut env, &page);
    string_or_throw(&mut env, ik_editor_selected_text(editor as *mut IkEditor, ptr(&page), from, to))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSelectionQuads(env, editor: jlong, page: JString<'l>, from: jint, to: jint) -> jstring {
    let page = text(&mut env, &page);
    string_or_throw(&mut env, ik_editor_selection_quads(editor as *mut IkEditor, ptr(&page), from, to))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorAdoptNotes(env, editor: jlong) -> jint {
    check(&mut env, ik_editor_adopt_notes(editor as *mut IkEditor)).unwrap_or(0)
});

/// Editor calls that answer yes or no.
macro_rules! editor_yes_no {
    ($name:ident, $call:ident, $cast:ty) => {
        native!($name(env, editor: jlong) -> jboolean {
            boolean(check(&mut env, $call(editor as $cast)).unwrap_or(0) == 1)
        });
    };
}
editor_yes_no!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorCommit, ik_editor_commit, *mut IkEditor);
editor_yes_no!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorUndo, ik_editor_undo, *mut IkEditor);
editor_yes_no!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorRedo, ik_editor_redo, *mut IkEditor);
editor_yes_no!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorCanUndo, ik_editor_can_undo, *const IkEditor);
editor_yes_no!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorCanRedo, ik_editor_can_redo, *const IkEditor);
editor_yes_no!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorIsDirty, ik_editor_is_dirty, *const IkEditor);

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorRevert(env, editor: jlong) -> () {
    let _ = &mut env;
    ik_editor_revert(editor as *mut IkEditor);
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSavePoint(env, editor: jlong) -> jlong {
    let point = ik_editor_save_point(editor as *const IkEditor);
    if point.is_null() {
        throw(&mut env, last_code());
    }
    point as jlong
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_savePointFree(env, point: jlong) -> () {
    let _ = &mut env;
    ik_save_point_free(point as *mut IkSavePoint);
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorSave(env, editor: jlong, pages: JString<'l>) -> jobject {
    let pages = text(&mut env, &pages);
    let (mut out, mut warnings) = (empty(), null_mut());
    let status = ik_editor_save(editor as *const IkEditor, ptr(&pages), &mut out, &mut warnings);
    file_and_report(&mut env, status, out, warnings)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorMarkSaved(env, editor: jlong, name: JString<'l>, path: JString<'l>, point: jlong) -> () {
    let (name, path) = (text(&mut env, &name), text(&mut env, &path));
    check(&mut env, ik_editor_mark_saved(editor as *mut IkEditor, ptr(&name), ptr(&path), point as *const IkSavePoint));
});

// OCR and enhance ----------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_ocrStart(env, library: JString<'l>, tessdata: JString<'l>) -> () {
    let (library, tessdata) = (text(&mut env, &library), text(&mut env, &tessdata));
    check(&mut env, ik_ocr_start(ptr(&library), ptr(&tessdata)));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorHasText(env, editor: jlong, page: JString<'l>) -> jboolean {
    let page = text(&mut env, &page);
    boolean(check(&mut env, ik_editor_has_text(editor as *mut IkEditor, ptr(&page))).unwrap_or(0) == 1)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorRecognise(env, editor: jlong, pages: JString<'l>, languages: JString<'l>, progress: JObject<'l>) -> jintArray {
    let (pages, languages) = (text(&mut env, &pages), text(&mut env, &languages));
    let mut words = 0;
    let status = with_progress(&mut env, &progress, |f, c| ik_editor_recognise(editor as *mut IkEditor, ptr(&pages), ptr(&languages), f, c, &mut words));
    match check(&mut env, status) {
        Some(read) => ints(&mut env, &[read, words]),
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_enhancePresets(env) -> jstring {
    string_or_throw(&mut env, ik_enhance_presets())
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_enhancedCopy(env, data: JByteArray<'l>, settings: JString<'l>, progress: JObject<'l>) -> jbyteArray {
    let (data, settings) = (bytes(&mut env, &data), text(&mut env, &settings));
    let mut out = empty();
    let status = with_progress(&mut env, &progress, |f, c| ik_enhanced_copy(data.as_ptr(), data.len(), ptr(&settings), f, c, &mut out));
    bytes_or_throw(&mut env, status, out)
});

// share securely -----------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_shareNewCode(env) -> jstring {
    string_or_throw(&mut env, ik_share_new_code())
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_shareCheckCode(env, typed: JString<'l>) -> jstring {
    let typed = text(&mut env, &typed);
    // null when it isn't a share code: not an error
    let value = take(ik_share_check_code(ptr(&typed)));
    jtext(&mut env, value)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_codeGroup(env, code: JString<'l>) -> jstring {
    let code = text(&mut env, &code);
    string_or_throw(&mut env, ik_code_group(ptr(&code)))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_deviceKeyNew(env) -> jbyteArray {
    let mut out = empty();
    let status = ik_device_key_new(&mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_deviceReceiveCode(env, key: JByteArray<'l>) -> jstring {
    let key = bytes(&mut env, &key);
    string_or_throw(&mut env, ik_device_receive_code(key.as_ptr(), key.len()))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_receiveCodeCheck(env, code: JString<'l>) -> jint {
    let code = text(&mut env, &code);
    check(&mut env, ik_receive_code_check(ptr(&code))).unwrap_or(0)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_lockForDevice(env, data: JByteArray<'l>, code: JString<'l>, name: JString<'l>) -> jbyteArray {
    let (data, code, name) = (bytes(&mut env, &data), text(&mut env, &code), text(&mut env, &name));
    let mut out = empty();
    let status = ik_lock_for_device(data.as_ptr(), data.len(), ptr(&code), ptr(&name), &mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_isDeviceLocked(env, data: JByteArray<'l>) -> jboolean {
    let data = bytes(&mut env, &data);
    boolean(check(&mut env, ik_is_device_locked(data.as_ptr(), data.len())).unwrap_or(0) == 1)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_openDeviceLocked(env, data: JByteArray<'l>, key: JByteArray<'l>) -> jobject {
    let (data, key) = (bytes(&mut env, &data), bytes(&mut env, &key));
    let (mut name, mut out) = (null_mut(), empty());
    let status = ik_open_device_locked(data.as_ptr(), data.len(), key.as_ptr(), key.len(), &mut name, &mut out);
    let name = take(name);
    match check(&mut env, status) {
        Some(_) => {
            let pdf = take_bytes(out);
            output(&mut env, Some(pdf), name, 0)
        }
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupNew(env) -> jlong {
    let pickup = ik_pickup_new();
    if pickup.is_null() {
        throw(&mut env, last_code());
    }
    pickup as jlong
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupRead(env, typed: JString<'l>) -> jobject {
    let typed = text(&mut env, &typed);
    let mut nearby = null_mut();
    let pickup = ik_pickup_read(ptr(&typed), &mut nearby);
    let nearby = take(nearby);
    if pickup.is_null() {
        throw(&mut env, last_code());
        return null_mut();
    }
    output(&mut env, None, nearby, pickup as i64)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupInfo(env, pickup: jlong) -> jstring {
    string_or_throw(&mut env, ik_pickup_info(pickup as *const IkPickup))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupLink(env, pickup: jlong, nearby: JString<'l>) -> jstring {
    let nearby = text(&mut env, &nearby);
    string_or_throw(&mut env, ik_pickup_link(pickup as *const IkPickup, ptr(&nearby)))
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupSeal(env, pickup: jlong, name: JString<'l>, data: JByteArray<'l>) -> jbyteArray {
    let (name, data) = (text(&mut env, &name), bytes(&mut env, &data));
    let mut out = empty();
    let status = ik_pickup_seal(pickup as *const IkPickup, ptr(&name), data.as_ptr(), data.len(), &mut out);
    bytes_or_throw(&mut env, status, out)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupOpen(env, pickup: jlong, data: JByteArray<'l>) -> jobject {
    let data = bytes(&mut env, &data);
    let (mut name, mut out) = (null_mut(), empty());
    let status = ik_pickup_open(pickup as *const IkPickup, data.as_ptr(), data.len(), &mut name, &mut out);
    let name = take(name);
    match check(&mut env, status) {
        Some(_) => {
            let file = take_bytes(out);
            output(&mut env, Some(file), name, 0)
        }
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupFree(env, pickup: jlong) -> () {
    let _ = &mut env;
    ik_pickup_free(pickup as *mut IkPickup);
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupSend(env, pickup: jlong, sealed: JByteArray<'l>, events: JObject<'l>) -> jstring {
    let data = bytes(&mut env, &sealed);
    let (Ok(vm), Ok(listener)) = (env.get_java_vm(), env.new_global_ref(&events)) else {
        throw(&mut env, IK_ERR_FAILED);
        return null_mut();
    };
    // kept for as long as the app runs: events can come long after this call
    let context = Box::into_raw(Box::new(SendListener { vm, listener })) as *mut c_void;
    let callback: IkSendEvent = if events.is_null() { None } else { Some(send_told) };
    let mut nearby = null_mut();
    let status = ik_pickup_send(pickup as *const IkPickup, data.as_ptr(), data.len(), callback, context, &mut nearby);
    match check(&mut env, status) {
        Some(_) => string_or_throw(&mut env, nearby),
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupStop(env, pickup: jlong) -> () {
    check(&mut env, ik_pickup_stop(pickup as *const IkPickup));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupFetch(env, pickup: jlong, nearby: JString<'l>) -> jobject {
    let nearby = text(&mut env, &nearby);
    let (mut out, mut via) = (empty(), 0);
    let status = ik_pickup_fetch(pickup as *const IkPickup, ptr(&nearby), &mut out, &mut via);
    match check(&mut env, status) {
        Some(_) => {
            let data = take_bytes(out);
            output(&mut env, Some(data), None, via as i64)
        }
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pickupForget(env, pickup: jlong) -> () {
    check(&mut env, ik_pickup_forget(pickup as *const IkPickup));
});

// translate PDF -----------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_translationNew(
    env, editor: jlong, pages: JString<'l>, language: JString<'l>, budget: jlong, small: jboolean
) -> jlong {
    let (pages, language) = (text(&mut env, &pages), text(&mut env, &language));
    let t = ik_translation_new(editor as *mut IkEditor, ptr(&pages), ptr(&language), budget.max(0) as usize, flag(small));
    if t.is_null() {
        throw(&mut env, last_code());
    }
    t as jlong
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_translationNext(env, t: jlong) -> jstring {
    // null when there are no more batches: not an error
    let value = take(ik_translation_next(t as *mut IkTranslation));
    jtext(&mut env, value)
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_translationAnswer(env, t: jlong, id: jlong, reply: JString<'l>) -> () {
    let reply = text(&mut env, &reply);
    check(&mut env, ik_translation_answer(t as *mut IkTranslation, id.max(0) as usize, ptr(&reply)));
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_translationFinish(env, t: jlong, editor: jlong) -> jintArray {
    let mut missed = 0;
    match check(&mut env, ik_translation_finish(t as *mut IkTranslation, editor as *mut IkEditor, &mut missed)) {
        Some(changed) => ints(&mut env, &[changed, missed]),
        None => null_mut(),
    }
});

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_translationFree(env, t: jlong) -> () {
    let _ = &mut env;
    ik_translation_free(t as *mut IkTranslation);
});

// converting to PDF --------------------------------------------------------------------------------

native!(Java_io_github_priyanshdas_inkleaf_engine_Native_convertToPdf(env, name: JString<'l>, data: JByteArray<'l>) -> jobject {
    let (name, data) = (text(&mut env, &name), bytes(&mut env, &data));
    let (mut pdf, mut details) = (empty(), null_mut());
    // no LibreOffice on a phone: office files come back as HTML for the WebView to print
    let status = ik_convert_to_pdf(ptr(&name), data.as_ptr(), data.len(), null(), null(), &mut pdf, &mut details);
    let details = take(details);
    match check(&mut env, status) {
        Some(kind) => {
            let file = take_bytes(pdf);
            output(&mut env, Some(file), details, kind as i64)
        }
        None => null_mut(),
    }
});

// drawing straight into an Android Bitmap ----------------------------------------------------------

#[cfg(target_os = "android")]
mod bitmap {
    use super::*;

    #[repr(C)]
    struct AndroidBitmapInfo {
        width: u32,
        height: u32,
        stride: u32,
        format: i32,
        flags: u32,
    }
    const RGBA_8888: i32 = 1;

    #[link(name = "jnigraphics")]
    extern "C" {
        fn AndroidBitmap_getInfo(env: *mut jni::sys::JNIEnv, bitmap: jobject, info: *mut AndroidBitmapInfo) -> c_int;
        fn AndroidBitmap_lockPixels(env: *mut jni::sys::JNIEnv, bitmap: jobject, pixels: *mut *mut c_void) -> c_int;
        fn AndroidBitmap_unlockPixels(env: *mut jni::sys::JNIEnv, bitmap: jobject) -> c_int;
    }

    /// Copies drawn RGBA pixels into an ARGB_8888 Bitmap of the same size.
    pub(super) fn fill(env: &mut JNIEnv, target: &JObject, pixels: *const u8, width: u32, height: u32) -> bool {
        let raw = env.get_raw();
        // SAFETY: a live Bitmap from Kotlin, locked while it's written
        unsafe {
            let mut info = AndroidBitmapInfo { width: 0, height: 0, stride: 0, format: 0, flags: 0 };
            if AndroidBitmap_getInfo(raw, target.as_raw(), &mut info) != 0 || info.format != RGBA_8888 || info.width != width || info.height != height {
                return false;
            }
            let mut dest: *mut c_void = null_mut();
            if AndroidBitmap_lockPixels(raw, target.as_raw(), &mut dest) != 0 || dest.is_null() {
                return false;
            }
            let row = width as usize * 4;
            for y in 0..height as usize {
                std::ptr::copy_nonoverlapping(pixels.add(y * row), (dest as *mut u8).add(y * info.stride as usize), row);
            }
            AndroidBitmap_unlockPixels(raw, target.as_raw());
        }
        true
    }

    /// Draws a page or tile into `target`; false when it was cancelled.
    pub(super) fn into(env: &mut JNIEnv, target: &JObject, status: c_int, drawn: IkBitmap) -> jboolean {
        match check(env, status) {
            Some(_) if !drawn.pixels.is_null() => {
                let ok = fill(env, target, drawn.pixels, drawn.width, drawn.height);
                // SAFETY: freed once, after copying
                unsafe { ik_bitmap_free(drawn) };
                if !ok {
                    let _ = env.throw_new("java/lang/IllegalArgumentException", "The Bitmap must be ARGB_8888 and the size of what's drawn.");
                }
                boolean(ok)
            }
            _ => JNI_FALSE,
        }
    }
}

#[cfg(target_os = "android")]
native!(Java_io_github_priyanshdas_inkleaf_engine_Native_editorDrawInto(
    env, editor: jlong, page: JString<'l>, scale: jdouble, x: jint, y: jint, flags: jint, cancel: jlong, target: JObject<'l>
) -> jboolean {
    let page = text(&mut env, &page);
    let (w, h) = (env.call_method(&target, "getWidth", "()I", &[]).and_then(|v| v.i()).unwrap_or(0), env.call_method(&target, "getHeight", "()I", &[]).and_then(|v| v.i()).unwrap_or(0));
    let mut out = no_bitmap();
    let status = ik_editor_draw(editor as *mut IkEditor, ptr(&page), scale, x, y, w, h, IK_RGBA, flags, cancel as *const IkCancel, &mut out);
    bitmap::into(&mut env, &target, status, out)
});

#[cfg(target_os = "android")]
native!(Java_io_github_priyanshdas_inkleaf_engine_Native_pdfDrawInto(
    env, pdf: jlong, page: jint, rotation: jint, scale: jdouble, x: jint, y: jint, flags: jint, cancel: jlong, target: JObject<'l>
) -> jboolean {
    let (w, h) = (env.call_method(&target, "getWidth", "()I", &[]).and_then(|v| v.i()).unwrap_or(0), env.call_method(&target, "getHeight", "()I", &[]).and_then(|v| v.i()).unwrap_or(0));
    let mut out = no_bitmap();
    let status = ik_pdf_draw(pdf as *const IkPdf, page, rotation, scale, x, y, w, h, IK_RGBA, flags, cancel as *const IkCancel, &mut out);
    bitmap::into(&mut env, &target, status, out)
});
