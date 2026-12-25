use std::cell::RefCell;
use std::ffi::{c_char, CStr};
use std::os::unix::fs::MetadataExt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::slice;

use crate::prom::extract_filtered_json;
use crate::tsdb::ColumnarStore;

thread_local! {
    static RO_STORE_CACHE: RefCell<Option<(String, u64, ColumnarStore)>> = const { RefCell::new(None) };
}

fn write_out_string(s: String, out_ptr: *mut *mut u8, out_len: *mut usize) {
    let boxed = s.into_bytes().into_boxed_slice();
    let len = boxed.len();
    if len == 0 {
        unsafe {
            *out_ptr = ptr::null_mut();
            *out_len = 0;
        }
    } else {
        let ptr = Box::into_raw(boxed) as *mut u8;
        unsafe {
            *out_ptr = ptr;
            *out_len = len;
        }
    }
}

#[no_mangle]
pub extern "C" fn sparkline_query_history_json(
    db_path: *const c_char,
    node_id: *const c_char,
    res: i32,
    t0: f64,
    t1: f64,
    points: i32,
    keys_json: *const c_char,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    sparkline_query_history_with_tail_json(
        db_path,
        node_id,
        res,
        t0,
        t1,
        points,
        keys_json,
        ptr::null(),
        0,
        out_ptr,
        out_len,
    )
}

#[no_mangle]
pub extern "C" fn sparkline_query_history_with_tail_json(
    db_path: *const c_char,
    node_id: *const c_char,
    res: i32,
    t0: f64,
    t1: f64,
    points: i32,
    keys_json: *const c_char,
    tail_ptr: *const u8,
    tail_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    if out_ptr.is_null() || out_len.is_null() {
        return -1;
    }
    unsafe {
        *out_ptr = ptr::null_mut();
        *out_len = 0;
    }

    let result = catch_unwind(AssertUnwindSafe(|| -> i32 {
        if db_path.is_null() || node_id.is_null() {
            return -1;
        }
        let db_path_str = match unsafe { CStr::from_ptr(db_path) }.to_str() {
            Ok(s) => s,
            Err(_) => return -1,
        };
        let node_id_str = match unsafe { CStr::from_ptr(node_id) }.to_str() {
            Ok(s) => s,
            Err(_) => return -1,
        };

        let keys_opt: Option<Vec<String>> = if keys_json.is_null() {
            None
        } else {
            let ks = match unsafe { CStr::from_ptr(keys_json) }.to_str() {
                Ok(s) => s,
                Err(_) => return -1,
            };
            if ks.is_empty() {
                None
            } else {
                match serde_json::from_str::<Vec<String>>(ks) {
                    Ok(v) => Some(v),
                    Err(_) => return -1,
                }
            }
        };

        let tail_opt: Option<&[u8]> = if tail_len == 0 {
            None
        } else if tail_ptr.is_null() {
            return -1;
        } else {
            Some(unsafe { slice::from_raw_parts(tail_ptr, tail_len) })
        };

        let ino = match std::fs::metadata(db_path_str) {
            Ok(m) => m.ino(),
            Err(_) => return -1,
        };
        let pts = if points <= 0 { 1 } else { points as usize };
        RO_STORE_CACHE.with(|cell| {
            let mut slot = cell.borrow_mut();
            let hit = matches!(slot.as_ref(), Some((p, i, _)) if p == db_path_str && *i == ino);
            if !hit {
                match ColumnarStore::open_ro(db_path_str) {
                    Ok(s) => *slot = Some((db_path_str.to_string(), ino, s)),
                    Err(_) => {
                        *slot = None;
                        return -1;
                    }
                }
            }
            let store = &slot.as_ref().unwrap().2;
            match store.query_history_with_tail_json(
                node_id_str,
                res,
                t0,
                t1,
                pts,
                keys_opt.as_deref(),
                tail_opt,
            ) {
                Ok(json) => {
                    write_out_string(json, out_ptr, out_len);
                    0
                }
                Err(_) => {
                    *slot = None;
                    -1
                }
            }
        })
    }));

    match result {
        Ok(code) => code,
        Err(_) => -2,
    }
}

#[no_mangle]
pub extern "C" fn sparkline_prom_extract_json(
    text_ptr: *const u8,
    text_len: usize,
    prefixes_json: *const c_char,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    if out_ptr.is_null() || out_len.is_null() {
        return -1;
    }
    unsafe {
        *out_ptr = ptr::null_mut();
        *out_len = 0;
    }

    let result = catch_unwind(AssertUnwindSafe(|| -> i32 {
        let input: &[u8] = if text_len == 0 {
            &[]
        } else if text_ptr.is_null() {
            return -1;
        } else {
            unsafe { slice::from_raw_parts(text_ptr, text_len) }
        };

        let owned_prefixes: Vec<String> = if prefixes_json.is_null() {
            Vec::new()
        } else {
            let ps = match unsafe { CStr::from_ptr(prefixes_json) }.to_str() {
                Ok(s) => s,
                Err(_) => return -1,
            };
            if ps.is_empty() {
                Vec::new()
            } else {
                match serde_json::from_str::<Vec<String>>(ps) {
                    Ok(v) => v,
                    Err(_) => return -1,
                }
            }
        };

        let prefix_refs: Vec<&str> = owned_prefixes.iter().map(String::as_str).collect();
        match extract_filtered_json(input, &prefix_refs) {
            Ok(json) => {
                write_out_string(json, out_ptr, out_len);
                0
            }
            Err(_) => -1,
        }
    }));

    match result {
        Ok(code) => code,
        Err(_) => -2,
    }
}

#[no_mangle]
pub extern "C" fn sparkline_free_buf(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        unsafe {
            let slice = ptr::slice_from_raw_parts_mut(ptr, len);
            drop(Box::from_raw(slice));
        }
    }));
}
