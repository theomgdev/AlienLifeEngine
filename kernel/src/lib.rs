// The numeric core of a thinking organism: the collective field it reads and
// writes, and the recurrent step between. JavaScript owns every decision about
// the world; this owns arithmetic on buffers that live in this module's memory.
//
// Every operation reproduces the JavaScript engine's rounding exactly -- sums in
// f64, stored to f32 where JS stores to a Float32Array -- so a seeded world
// replays identically to the pure-JS engine it replaced.

mod fdlibm;

use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::slice::{from_raw_parts, from_raw_parts_mut};

#[no_mangle]
pub extern "C" fn kernel_alloc(bytes: usize) -> *mut u8 {
    unsafe { alloc_zeroed(Layout::from_size_align_unchecked(bytes.max(8), 8)) }
}

#[no_mangle]
pub extern "C" fn kernel_free(ptr: *mut u8, bytes: usize) {
    unsafe { dealloc(ptr, Layout::from_size_align_unchecked(bytes.max(8), 8)) }
}

// Field geometry, written by CollectiveField as i32s:
// [tile_cols, tile_rows, tile_size, channels, kn, kdx_ptr, kdy_ptr, kw_ptr]
struct Geom {
    tile_cols: i32,
    tile_rows: i32,
    tile_size: i32,
    channels: usize,
    kdx: &'static [i32],
    kdy: &'static [i32],
    kw: &'static [f32],
}

unsafe fn geom(p: *const i32) -> Geom {
    let g = from_raw_parts(p, 8);
    let kn = g[4] as usize;
    Geom {
        tile_cols: g[0],
        tile_rows: g[1],
        tile_size: g[2],
        channels: g[3] as usize,
        kdx: from_raw_parts(g[5] as *const i32, kn),
        kdy: from_raw_parts(g[6] as *const i32, kn),
        kw: from_raw_parts(g[7] as *const f32, kn),
    }
}

// A band plane is one block: [live_count i32, pad] then
// field f32[n], accum f32[n], weight f32[tiles], inten f32[tiles],
// live i32[tiles], is_live u8[tiles], where n = tiles * channels.
struct Plane {
    live_count: &'static mut i32,
    field: &'static mut [f32],
    accum: &'static mut [f32],
    weight: &'static mut [f32],
    inten: &'static mut [f32],
    live: &'static mut [i32],
    is_live: &'static mut [u8],
}

unsafe fn plane(p: *mut u8, tiles: usize, channels: usize) -> Plane {
    let n = tiles * channels;
    let mut o = 8usize;
    let mut take = |bytes: usize| { let q = p.add(o); o += bytes; q };
    let field = take(n * 4) as *mut f32;
    let accum = take(n * 4) as *mut f32;
    let weight = take(tiles * 4) as *mut f32;
    let inten = take(tiles * 4) as *mut f32;
    let live = take(tiles * 4) as *mut i32;
    let is_live = take(tiles);
    Plane {
        live_count: &mut *(p as *mut i32),
        field: from_raw_parts_mut(field, n),
        accum: from_raw_parts_mut(accum, n),
        weight: from_raw_parts_mut(weight, tiles),
        inten: from_raw_parts_mut(inten, tiles),
        live: from_raw_parts_mut(live, tiles),
        is_live: from_raw_parts_mut(is_live, tiles),
    }
}

#[no_mangle]
pub extern "C" fn plane_bytes(tiles: usize, channels: usize) -> usize {
    8 + tiles * channels * 8 + tiles * 13
}

#[inline]
fn tile_of(g: &Geom, col: i32, row: i32) -> (i32, i32) {
    // JS `(col / tile_size) | 0`: truncation toward zero.
    ((col as f64 / g.tile_size as f64) as i32, (row as f64 / g.tile_size as f64) as i32)
}

unsafe fn read_into(g: &Geom, plane_ptr: *mut u8, col: i32, row: i32, out: &mut [f32]) {
    let ch = g.channels;
    for v in out[..ch].iter_mut() { *v = 0.0; }
    if plane_ptr.is_null() { return; }
    let tiles = (g.tile_cols * g.tile_rows) as usize;
    let p = plane(plane_ptr, tiles, ch);
    let (cx, cy) = tile_of(g, col, row);
    let mut wsum = 0.0f64;
    for k in 0..g.kw.len() {
        let tx = cx + g.kdx[k];
        if tx < 0 || tx >= g.tile_cols { continue; }
        let ty = cy + g.kdy[k];
        if ty < 0 || ty >= g.tile_rows { continue; }
        let wk = g.kw[k] as f64;
        let base = (ty * g.tile_cols + tx) as usize * ch;
        let f = &p.field[base..base + ch];
        for i in 0..ch { out[i] = (out[i] as f64 + f[i] as f64 * wk) as f32; }
        wsum += wk;
    }
    if wsum > 0.0 {
        let inv = 1.0 / wsum;
        for v in out[..ch].iter_mut() { *v = (*v as f64 * inv) as f32; }
    }
}

#[no_mangle]
pub unsafe extern "C" fn field_read(geom_ptr: *const i32, plane_ptr: *mut u8, col: i32, row: i32, out: *mut f32) {
    let g = geom(geom_ptr);
    read_into(&g, plane_ptr, col, row, from_raw_parts_mut(out, g.channels));
}

#[no_mangle]
pub unsafe extern "C" fn field_write(geom_ptr: *const i32, plane_ptr: *mut u8, col: i32, row: i32, values: *const f32) {
    let g = geom(geom_ptr);
    let ch = g.channels;
    if ch == 0 { return; }
    let values = from_raw_parts(values, ch);
    let tiles = (g.tile_cols * g.tile_rows) as usize;
    let p = plane(plane_ptr, tiles, ch);
    let (cx, cy) = tile_of(&g, col, row);
    for k in 0..g.kw.len() {
        let tx = cx + g.kdx[k];
        if tx < 0 || tx >= g.tile_cols { continue; }
        let ty = cy + g.kdy[k];
        if ty < 0 || ty >= g.tile_rows { continue; }
        let wk = g.kw[k] as f64;
        let t = (ty * g.tile_cols + tx) as usize;
        let a = &mut p.accum[t * ch..t * ch + ch];
        for i in 0..ch { a[i] = (a[i] as f64 + values[i] as f64 * wk) as f32; }
        p.weight[t] = (p.weight[t] as f64 + wk) as f32;
        if p.is_live[t] == 0 {
            p.is_live[t] = 1;
            p.live[*p.live_count as usize] = t as i32;
            *p.live_count += 1;
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn field_commit(geom_ptr: *const i32, plane_ptr: *mut u8, keep: f64) {
    let g = geom(geom_ptr);
    let ch = g.channels;
    let tiles = (g.tile_cols * g.tile_rows) as usize;
    let p = plane(plane_ptr, tiles, ch);
    let take = 1.0 - keep;
    let empty_keep = keep * keep * keep;
    let inv_ch = if ch > 0 { 1.0 / ch as f64 } else { 0.0 };
    let count = *p.live_count as usize;
    // Each tile is folded on its own, so visiting order is free. Once the live
    // list covers a sizeable share of the plane, walking the flags in tile order
    // is cheaper than chasing the list's touch order around memory. The list
    // itself keeps touch order either way: the field statistics sum over it.
    let dense = count * 8 >= tiles;
    let mut write = 0usize;
    let n = if dense { tiles } else { count };
    for idx in 0..n {
        let t = if dense {
            if p.is_live[idx] == 0 { continue; }
            idx
        } else {
            p.live[idx] as usize
        };
        let w = p.weight[t] as f64;
        let base = t * ch;
        let field = &mut p.field[base..base + ch];
        let mut alive = false;
        let mut mag = 0.0f64;
        if w <= 0.0 {
            for f in field.iter_mut() {
                let v = *f as f64 * empty_keep;
                if v > -1e-4 && v < 1e-4 {
                    *f = 0.0;
                } else {
                    *f = v as f32;
                    let s = *f as f64;
                    mag += s.abs();
                    alive = true;
                }
            }
        } else {
            let invw = 1.0 / w;
            let accum = &mut p.accum[base..base + ch];
            for i in 0..ch {
                field[i] = (keep * field[i] as f64 + take * (accum[i] as f64 * invw)) as f32;
                mag += (field[i] as f64).abs();
                accum[i] = 0.0;
            }
            p.weight[t] = 0.0;
            alive = true;
        }
        p.inten[t] = (mag * inv_ch) as f32;
        if !alive {
            p.is_live[t] = 0;
        } else if !dense {
            p.live[write] = t as i32;
            write += 1;
        }
    }
    if dense {
        for idx in 0..count {
            let t = p.live[idx] as usize;
            if p.is_live[t] != 0 {
                p.live[write] = t as i32;
                write += 1;
            }
        }
    }
    *p.live_count = write as i32;
}

const BANDS: i32 = 21;
const BAND_MID: i32 = 10;
const BAND_HALF: f64 = 0.05;

// JS Math.round: nearest integer, ties toward +infinity.
fn js_round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}

fn band_for(v: f64) -> i32 {
    if v.is_nan() { return BAND_MID; }
    let b = js_round((v + 1.0) * 10.0);
    if b < 0.0 { return 0; }
    if b > (BANDS - 1) as f64 { BANDS - 1 } else { b as i32 }
}

fn band_for_held(v: f64, current: i32) -> i32 {
    let want = band_for(v);
    if want == current { return want; }
    if !(current >= 0 && current < BANDS) { return want; }
    let centre = (current - BAND_MID) as f64 / 10.0;
    let drift = if v > centre { v - centre } else { centre - v };
    if drift > BAND_HALF + BAND_HALF { want } else { current }
}

// Arena header, written by BrainArena as i32s:
// [N, shared_n, private_n, sense_n, action_n,
//  W, Win, Wout, Wtune, b, hPriv, gain, band, tune, inertia]
//
// Scratch block (f64-aligned), written and read by NeuralBrain:
// [0] f64 best readout, then f32 senses[sense_n], f32 h_next[N], f32 h_full[N].
//
// One recurrent step for `slot`: read the shared slice from the field, update
// the private state, retune the band and pick the strongest action. The caller
// then writes h_next[..shared_n] into the plane of the band this returns.
// Returns (band << 8) | (action + 1), action 0 meaning no readout row.
#[no_mangle]
pub unsafe extern "C" fn brain_step(
    arena: *const i32, slot: i32, scratch: *mut u8, senses_len: i32,
    geom_ptr: *const i32, plane_ptr: *mut u8, has_field: i32, col: i32, row: i32,
) -> i32 {
    let h = from_raw_parts(arena, 15);
    let (n, shared_n, private_n, sense_n, action_n) =
        (h[0] as usize, h[1] as usize, h[2] as usize, h[3] as usize, h[4] as usize);
    let slot = slot as usize;
    let w = from_raw_parts((h[5] as *const f32).add(slot * n * n), n * n);
    let win = from_raw_parts((h[6] as *const f32).add(slot * n * sense_n), n * sense_n);
    let wout = from_raw_parts((h[7] as *const f32).add(slot * action_n * n), action_n * n);
    let wtune = from_raw_parts((h[8] as *const f32).add(slot * n), n);
    let b = from_raw_parts((h[9] as *const f32).add(slot * n), n);
    let hpriv = from_raw_parts_mut((h[10] as *mut f32).add(slot * private_n), private_n);
    let gain = *(h[11] as *const f32).add(slot) as f64;
    let band = (h[12] as *mut u8).add(slot);
    let tune = (h[13] as *mut f32).add(slot);
    let inertia = *(h[14] as *const f32).add(slot) as f64;

    let best_out = scratch as *mut f64;
    let senses = from_raw_parts((scratch.add(8)) as *const f32, sense_n);
    let h_next = from_raw_parts_mut((scratch.add(8 + sense_n * 4)) as *mut f32, n);
    let h_full = from_raw_parts_mut((scratch.add(8 + sense_n * 4 + n * 4)) as *mut f32, n);

    if has_field != 0 {
        let g = geom(geom_ptr);
        read_into(&g, plane_ptr, col, row, &mut h_full[..shared_n]);
    } else {
        for v in h_full[..shared_n].iter_mut() { *v = 0.0; }
    }
    h_full[shared_n..].copy_from_slice(hpriv);

    let lim = (senses_len as usize).min(sense_n);
    let mut ms = 0.0f64;
    for r in 0..n {
        let mut sum = b[r] as f64;
        let row_w = &w[r * n..r * n + n];
        for c in 0..n { sum += row_w[c] as f64 * h_full[c] as f64; }
        if sense_n > 0 {
            let row_s = &win[r * sense_n..r * sense_n + lim];
            for c in 0..lim { sum += row_s[c] as f64 * senses[c] as f64; }
        }
        h_next[r] = sum as f32;
        ms += sum * sum;
    }
    let inv = gain / (ms / n as f64 + 1e-8).sqrt();
    for v in h_next.iter_mut() { *v = fdlibm::tanh(*v as f64 * inv) as f32; }
    hpriv.copy_from_slice(&h_next[shared_n..]);

    let mut new_band = *band as i32;
    if has_field != 0 {
        let mut t = 0.0f64;
        for c in 0..n { t += wtune[c] as f64 * h_next[c] as f64; }
        let held = inertia * *tune as f64 + (1.0 - inertia) * fdlibm::tanh(t);
        *tune = held as f32;
        // JS stores held into a Float32Array and then quantises the f64 it
        // computed, not the stored value.
        new_band = band_for_held(held, *band as i32);
        *band = new_band as u8;
    }

    let mut best = f64::NEG_INFINITY;
    let mut best_idx: i32 = -1;
    for a in 0..action_n {
        let row_o = &wout[a * n..a * n + n];
        let mut sum = 0.0f64;
        for c in 0..n { sum += row_o[c] as f64 * h_next[c] as f64; }
        if sum > best { best = sum; best_idx = a as i32; }
    }
    *best_out = best;
    (new_band << 8) | (best_idx + 1)
}
