//! Zero-dependency Node-API addon entry point (Windows tested; other hosts use dlsym).
//!
//! Exported JS functions:
//!   createEngine() -> handle (int32)
//!   collect(handle, requestJson) -> responseJson (throws on invalid request / unknown handle)
//!   close(handle) -> boolean (idempotent; true when an engine was released)
//!   stats(handle) -> JSON string
//!   activeEngines() -> int32
//!   engineInfo() -> JSON string
//!   ping() -> string
//!
//! Engine instances live behind per-instance mutexes in this addon's registry; the registry lock
//! is only held for map lookup/insert/remove, never while parsing or ranking.

use std::collections::HashMap;
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, OnceLock};

use crate::engine::Engine;
use crate::model::MAX_REQUEST_BYTES;

type NapiStatus = i32;
type NapiEnv = *mut c_void;
type NapiValue = *mut c_void;
type NapiCallbackInfo = *mut c_void;
type NapiCallback = unsafe extern "C" fn(NapiEnv, NapiCallbackInfo) -> NapiValue;

const NAPI_OK: NapiStatus = 0;
const NAPI_NUMBER: i32 = 3;
const NAPI_STRING: i32 = 4;

#[cfg(windows)]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, name: *const i8) -> *mut c_void;
}

#[cfg(windows)]
unsafe fn host_sym(name: &str) -> *mut c_void {
    let mut bytes = Vec::with_capacity(name.len() + 1);
    bytes.extend_from_slice(name.as_bytes());
    bytes.push(0);
    let h = GetModuleHandleW(std::ptr::null());
    if h.is_null() {
        return std::ptr::null_mut();
    }
    GetProcAddress(h, bytes.as_ptr() as *const i8)
}

#[cfg(not(windows))]
extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const i8) -> *mut c_void;
}

#[cfg(not(windows))]
unsafe fn host_sym(name: &str) -> *mut c_void {
    let mut bytes = Vec::with_capacity(name.len() + 1);
    bytes.extend_from_slice(name.as_bytes());
    bytes.push(0);
    #[cfg(target_os = "macos")]
    let handle: *mut c_void = (-2isize) as *mut c_void;
    #[cfg(not(target_os = "macos"))]
    let handle: *mut c_void = std::ptr::null_mut();
    dlsym(handle, bytes.as_ptr() as *const i8)
}

unsafe fn load_sym<F: Copy>(name: &str) -> Option<F> {
    let p = host_sym(name);
    if p.is_null() {
        return None;
    }
    Some(std::mem::transmute_copy::<*mut c_void, F>(&p))
}

struct Napi {
    get_undefined: unsafe extern "C" fn(NapiEnv, *mut NapiValue) -> NapiStatus,
    get_boolean: unsafe extern "C" fn(NapiEnv, u8, *mut NapiValue) -> NapiStatus,
    create_string_utf8: unsafe extern "C" fn(NapiEnv, *const i8, usize, *mut NapiValue) -> NapiStatus,
    create_int32: unsafe extern "C" fn(NapiEnv, i32, *mut NapiValue) -> NapiStatus,
    create_function: unsafe extern "C" fn(NapiEnv, *const i8, usize, NapiCallback, *mut c_void, *mut NapiValue) -> NapiStatus,
    set_named_property: unsafe extern "C" fn(NapiEnv, NapiValue, *const i8, NapiValue) -> NapiStatus,
    get_value_string_utf8: unsafe extern "C" fn(NapiEnv, NapiValue, *mut i8, usize, *mut usize) -> NapiStatus,
    get_value_double: unsafe extern "C" fn(NapiEnv, NapiValue, *mut f64) -> NapiStatus,
    typeof_value: unsafe extern "C" fn(NapiEnv, NapiValue, *mut i32) -> NapiStatus,
    get_cb_info: unsafe extern "C" fn(NapiEnv, NapiCallbackInfo, *mut usize, *mut NapiValue, *mut NapiValue, *mut *mut c_void) -> NapiStatus,
    throw_error: unsafe extern "C" fn(NapiEnv, *const i8, *const i8) -> NapiStatus,
}

unsafe fn load_napi() -> Option<Napi> {
    Some(Napi {
        get_undefined: load_sym("napi_get_undefined")?,
        get_boolean: load_sym("napi_get_boolean")?,
        create_string_utf8: load_sym("napi_create_string_utf8")?,
        create_int32: load_sym("napi_create_int32")?,
        create_function: load_sym("napi_create_function")?,
        set_named_property: load_sym("napi_set_named_property")?,
        get_value_string_utf8: load_sym("napi_get_value_string_utf8")?,
        get_value_double: load_sym("napi_get_value_double")?,
        typeof_value: load_sym("napi_typeof")?,
        get_cb_info: load_sym("napi_get_cb_info")?,
        throw_error: load_sym("napi_throw_error")?,
    })
}

static NAPI: OnceLock<Option<Napi>> = OnceLock::new();

fn napi() -> Option<&'static Napi> {
    NAPI.get_or_init(|| unsafe { load_napi() }).as_ref()
}

unsafe fn undefined(n: &Napi, env: NapiEnv) -> NapiValue {
    let mut v: NapiValue = std::ptr::null_mut();
    let _ = (n.get_undefined)(env, &mut v);
    v
}

unsafe fn js_string(n: &Napi, env: NapiEnv, s: &str) -> NapiValue {
    let mut v: NapiValue = std::ptr::null_mut();
    if (n.create_string_utf8)(env, s.as_ptr() as *const i8, s.len(), &mut v) == NAPI_OK {
        v
    } else {
        undefined(n, env)
    }
}

unsafe fn js_int(n: &Napi, env: NapiEnv, v: i32) -> NapiValue {
    let mut out: NapiValue = std::ptr::null_mut();
    if (n.create_int32)(env, v, &mut out) == NAPI_OK {
        out
    } else {
        undefined(n, env)
    }
}

unsafe fn js_bool(n: &Napi, env: NapiEnv, b: bool) -> NapiValue {
    let mut out: NapiValue = std::ptr::null_mut();
    if (n.get_boolean)(env, if b { 1 } else { 0 }, &mut out) == NAPI_OK {
        out
    } else {
        undefined(n, env)
    }
}

unsafe fn throw_error(n: &Napi, env: NapiEnv, msg: &str) -> NapiValue {
    let mut m: Vec<u8> = msg.as_bytes().iter().map(|&b| if b == 0 { b' ' } else { b }).collect();
    m.push(0);
    let _ = (n.throw_error)(env, std::ptr::null(), m.as_ptr() as *const i8);
    std::ptr::null_mut()
}

unsafe fn add_function(n: &Napi, env: NapiEnv, exports: NapiValue, name: &str, cb: NapiCallback) {
    let mut cname = Vec::with_capacity(name.len() + 1);
    cname.extend_from_slice(name.as_bytes());
    cname.push(0);
    let mut f: NapiValue = std::ptr::null_mut();
    if (n.create_function)(env, cname.as_ptr() as *const i8, name.len(), cb, std::ptr::null_mut(), &mut f) == NAPI_OK {
        set_prop(n, env, exports, name, f);
    }
}

unsafe fn set_prop(n: &Napi, env: NapiEnv, obj: NapiValue, key: &str, value: NapiValue) {
    let mut k = Vec::with_capacity(key.len() + 1);
    k.extend_from_slice(key.as_bytes());
    k.push(0);
    let _ = (n.set_named_property)(env, obj, k.as_ptr() as *const i8, value);
}

unsafe fn typeof_of(n: &Napi, env: NapiEnv, value: NapiValue) -> i32 {
    let mut ty = -1i32;
    if (n.typeof_value)(env, value, &mut ty) == NAPI_OK {
        ty
    } else {
        -1
    }
}

enum StringRead {
    Ok(String),
    NotString,
    TooLarge,
    BadUtf8,
}

/// Read a JS string, distinguishing wrong type, over-limit length and invalid UTF-8.
unsafe fn read_string_limited(n: &Napi, env: NapiEnv, value: NapiValue, max_len: usize) -> StringRead {
    if typeof_of(n, env, value) != NAPI_STRING {
        return StringRead::NotString;
    }
    let mut len = 0usize;
    if (n.get_value_string_utf8)(env, value, std::ptr::null_mut(), 0, &mut len) != NAPI_OK {
        return StringRead::NotString;
    }
    if len > max_len {
        return StringRead::TooLarge;
    }
    let mut buf = vec![0u8; len + 1];
    let mut written = 0usize;
    if (n.get_value_string_utf8)(env, value, buf.as_mut_ptr() as *mut i8, buf.len(), &mut written) != NAPI_OK {
        return StringRead::NotString;
    }
    buf.truncate(written);
    match String::from_utf8(buf) {
        Ok(s) => StringRead::Ok(s),
        Err(_) => StringRead::BadUtf8,
    }
}

unsafe fn read_f64(n: &Napi, env: NapiEnv, value: NapiValue) -> Option<f64> {
    if typeof_of(n, env, value) != NAPI_NUMBER {
        return None;
    }
    let mut v = 0f64;
    if (n.get_value_double)(env, value, &mut v) == NAPI_OK {
        Some(v)
    } else {
        None
    }
}

/// Strict engine-handle argument: a finite integral number in [1, i32::MAX]. Non-integers are
/// rejected instead of being truncated/coerced by N-API.
unsafe fn read_handle(n: &Napi, env: NapiEnv, value: NapiValue) -> Option<u32> {
    let f = read_f64(n, env, value)?;
    if !f.is_finite() || f.fract() != 0.0 || f < 1.0 || f > i32::MAX as f64 {
        return None;
    }
    Some(f as u32)
}

struct Registry {
    next_id: u32,
    engines: HashMap<u32, Arc<Mutex<Engine>>>,
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();

fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(|| Mutex::new(Registry { next_id: 1, engines: HashMap::new() }))
}

fn lock_registry() -> std::sync::MutexGuard<'static, Registry> {
    match registry().lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn alloc_handle(reg: &mut Registry) -> Option<u32> {
    // Bounded probe for a free positive i32 handle id (handles wrap safely after i32::MAX).
    let mut id = if reg.next_id == 0 || reg.next_id > i32::MAX as u32 { 1 } else { reg.next_id };
    for _ in 0..=reg.engines.len() {
        if !reg.engines.contains_key(&id) {
            reg.next_id = if id >= i32::MAX as u32 { 1 } else { id + 1 };
            return Some(id);
        }
        id = if id >= i32::MAX as u32 { 1 } else { id + 1 };
    }
    None
}

unsafe fn cb_args<const N: usize>(n: &Napi, env: NapiEnv, info: NapiCallbackInfo) -> Option<[NapiValue; N]> {
    let mut argc = N;
    let mut argv: [NapiValue; N] = [std::ptr::null_mut(); N];
    let mut this: NapiValue = std::ptr::null_mut();
    let mut data: *mut c_void = std::ptr::null_mut();
    if (n.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), &mut this, &mut data) != NAPI_OK {
        return None;
    }
    if argc < N {
        return None;
    }
    Some(argv)
}

unsafe extern "C" fn cb_create_engine(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    if cb_args::<0>(n, env, info).is_none() {
        return throw_error(n, env, "INVALID_ARGS: createEngine expects no arguments");
    }
    let mut reg = lock_registry();
    let id = match alloc_handle(&mut reg) {
        Some(id) => id,
        None => return throw_error(n, env, "INTERNAL: no free engine handle"),
    };
    reg.engines.insert(id, Arc::new(Mutex::new(Engine::new())));
    js_int(n, env, id as i32)
}

unsafe extern "C" fn cb_collect(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    let argv = match cb_args::<2>(n, env, info) {
        Some(a) => a,
        None => return throw_error(n, env, "INVALID_ARGS: collect(handle, requestJson) expects two arguments"),
    };
    let handle = match read_handle(n, env, argv[0]) {
        Some(h) => h,
        None => return throw_error(n, env, "INVALID_ARGS: handle must be an integer engine handle"),
    };
    let json = match read_string_limited(n, env, argv[1], MAX_REQUEST_BYTES) {
        StringRead::Ok(s) => s,
        StringRead::NotString | StringRead::BadUtf8 => return throw_error(n, env, "INVALID_ARGS: request must be a UTF-8 string"),
        StringRead::TooLarge => return throw_error(n, env, "REQUEST_TOO_LARGE: request exceeds input limit"),
    };
    let arc = {
        let reg = lock_registry();
        reg.engines.get(&handle).cloned()
    };
    let Some(arc) = arc else {
        return throw_error(n, env, "UNKNOWN_ENGINE: engine handle is closed or invalid");
    };
    let result = {
        let mut engine = match arc.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        match catch_unwind(AssertUnwindSafe(|| engine.collect_json(&json))) {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(e)) => Err(format!("{}: {}", e.code, e.message)),
            Err(_) => Err("INTERNAL: engine panicked while processing request".to_string()),
        }
    };
    match result {
        Ok(resp) => js_string(n, env, &resp),
        Err(msg) => throw_error(n, env, &msg),
    }
}

unsafe extern "C" fn cb_close(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    let argv = match cb_args::<1>(n, env, info) {
        Some(a) => a,
        None => return js_bool(n, env, false),
    };
    if typeof_of(n, env, argv[0]) != NAPI_NUMBER {
        return js_bool(n, env, false);
    }
    let f = match read_f64(n, env, argv[0]) {
        Some(v) => v,
        None => return js_bool(n, env, false),
    };
    if !f.is_finite() || f.fract() != 0.0 {
        return throw_error(n, env, "INVALID_ARGS: handle must be an integer engine handle");
    }
    if f < 1.0 || f > i32::MAX as f64 {
        return js_bool(n, env, false);
    }
    let handle = f as u32;
    let arc = {
        let mut reg = lock_registry();
        reg.engines.remove(&handle)
    };
    let Some(arc) = arc else {
        return js_bool(n, env, false);
    };
    // Wait for any in-flight collect on this engine, then release its state.
    {
        let _g = match arc.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
    }
    js_bool(n, env, true)
}

unsafe extern "C" fn cb_edit(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(n)=napi() else {return std::ptr::null_mut()};
    let Some(args)=cb_args::<1>(n,env,info) else{return js_string(n,env,"null")};
    let StringRead::Ok(s)=read_string_limited(n,env,args[0],1024*1024) else{return js_string(n,env,"null")};
    let output=catch_unwind(||crate::edit::lower(&s)).ok().flatten();
    js_string(n,env,&output.map(|x|x.to_string()).unwrap_or_else(||"null".into()))
}

unsafe extern "C" fn cb_lower_edits(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(n) = napi() else { return std::ptr::null_mut(); };
    let Some(args) = cb_args::<1>(n, env, info) else {
        return js_string(n, env, "{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"lowerEdits expects 1 argument\"}");
    };
    let StringRead::Ok(s) = read_string_limited(n, env, args[0], 4 * 1024 * 1024) else {
        return js_string(n, env, "{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"request must be UTF-8 string <= 4MiB\"}");
    };
    let out = catch_unwind(|| crate::edit::lower_batch(&s))
        .unwrap_or_else(|_| serde_json::json!({"ok": false, "code": "INTERNAL", "message": "edit lowering panicked"}));
    js_string(n, env, &out.to_string())
}

unsafe extern "C" fn cb_analyze_contract(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(n) = napi() else { return std::ptr::null_mut(); };
    let Some(args) = cb_args::<1>(n, env, info) else {
        return js_string(n, env, "{\"ok\":false,\"error\":\"analyzeContract expects 1 argument\"}");
    };
    let StringRead::Ok(s) = read_string_limited(n, env, args[0], MAX_REQUEST_BYTES) else {
        return js_string(n, env, "{\"ok\":false,\"error\":\"request must be UTF-8 string within limit\"}");
    };
    let out = catch_unwind(|| crate::contract::analyze_contract(&s))
        .unwrap_or_else(|_| serde_json::json!({"ok": false, "error": "contract analysis panicked"}));
    js_string(n, env, &out.to_string())
}

unsafe extern "C" fn cb_graph_features(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(n) = napi() else { return std::ptr::null_mut(); };
    let Some(argv) = cb_args::<2>(n, env, info) else {
        return js_string(n, env, "{\"ok\":false,\"error\":\"graphFeatures expects (handle, json)\"}");
    };
    let Some(handle) = read_handle(n, env, argv[0]) else {
        return js_string(n, env, "{\"ok\":false,\"error\":\"invalid handle\"}");
    };
    let StringRead::Ok(json) = read_string_limited(n, env, argv[1], 4 * 1024 * 1024) else {
        return js_string(n, env, "{\"ok\":false,\"error\":\"invalid request json\"}");
    };
    let arc = {
        let reg = lock_registry();
        reg.engines.get(&handle).cloned()
    };
    let Some(arc) = arc else {
        return js_string(n, env, "{\"ok\":false,\"error\":\"unknown handle\"}");
    };
    let res = {
        let engine = match arc.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        catch_unwind(AssertUnwindSafe(|| engine.graph_features_json(&json)))
    };
    match res {
        Ok(Ok(s)) => js_string(n, env, &s),
        _ => js_string(n, env, "{\"ok\":false,\"error\":\"feature extraction failed\"}"),
    }
}

unsafe extern "C" fn cb_stats(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    let argv = match cb_args::<1>(n, env, info) {
        Some(a) => a,
        None => return throw_error(n, env, "INVALID_ARGS: stats(handle) expects one argument"),
    };
    let handle = match read_handle(n, env, argv[0]) {
        Some(h) => h,
        None => return throw_error(n, env, "INVALID_ARGS: handle must be an integer engine handle"),
    };
    let arc = {
        let reg = lock_registry();
        reg.engines.get(&handle).cloned()
    };
    let Some(arc) = arc else {
        return throw_error(n, env, "UNKNOWN_ENGINE: engine handle is closed or invalid");
    };
    let out = {
        let engine = match arc.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        match catch_unwind(AssertUnwindSafe(|| engine.stats_json())) {
            Ok(s) => Ok(s),
            Err(_) => Err("INTERNAL: engine panicked while reading stats".to_string()),
        }
    };
    match out {
        Ok(s) => js_string(n, env, &s),
        Err(msg) => throw_error(n, env, &msg),
    }
}

unsafe extern "C" fn cb_active_engines(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    let _ = cb_args::<0>(n, env, info);
    let count = {
        let reg = lock_registry();
        reg.engines.len()
    };
    js_int(n, env, count.min(i32::MAX as usize) as i32)
}

unsafe extern "C" fn cb_engine_info(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    let _ = cb_args::<0>(n, env, info);
    let info_json = format!(
        "{{\"engine\":\"rust-intelligence-r03\",\"version\":\"{}\",\"abi\":{},\"mode\":\"napi-addon\",\"languages\":\"javascript,typescript,python,rust,go,gdscript,csharp,java,cpp\"}}",
        crate::VERSION,
        crate::ABI_VERSION
    );
    js_string(n, env, &info_json)
}

unsafe extern "C" fn cb_ping(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let n = match napi() {
        Some(n) => n,
        None => return std::ptr::null_mut(),
    };
    let _ = cb_args::<0>(n, env, info);
    js_string(n, env, "shledy-intelligence-r03 0.8.0-alpha.1")
}

#[no_mangle]
pub extern "C" fn napi_register_module_v1(env: NapiEnv, exports: NapiValue) -> NapiValue {
    unsafe {
        let n = match napi() {
            Some(n) => n,
            None => return exports,
        };
        add_function(n, env, exports, "createEngine", cb_create_engine);
        add_function(n, env, exports, "collect", cb_collect);
        add_function(n, env, exports, "close", cb_close);
        add_function(n, env, exports, "stats", cb_stats);
        add_function(n, env, exports, "lowerEdit", cb_edit);
        add_function(n, env, exports, "lowerEdits", cb_lower_edits);
        add_function(n, env, exports, "analyzeContract", cb_analyze_contract);
        add_function(n, env, exports, "graphFeatures", cb_graph_features);
        add_function(n, env, exports, "activeEngines", cb_active_engines);
        add_function(n, env, exports, "engineInfo", cb_engine_info);
        add_function(n, env, exports, "ping", cb_ping);
        set_prop(n, env, exports, "version", js_string(n, env, crate::VERSION));
        set_prop(n, env, exports, "abi", js_int(n, env, crate::ABI_VERSION as i32));
    }
    exports
}
