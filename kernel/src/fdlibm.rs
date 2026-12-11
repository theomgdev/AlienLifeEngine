// tanh and expm1 as fdlibm computes them, which is what V8's Math.tanh runs.
// Bit-identical results are what let a world replay the same whether its brains
// think in JavaScript or here, so a libm with different rounding will not do.

#[inline]
fn hi(x: f64) -> u32 { (x.to_bits() >> 32) as u32 }
#[inline]
fn lo(x: f64) -> u32 { x.to_bits() as u32 }
#[inline]
fn from_words(h: u32, l: u32) -> f64 { f64::from_bits(((h as u64) << 32) | l as u64) }

pub fn expm1(mut x: f64) -> f64 {
    const O_THRESHOLD: f64 = 7.09782712893383973096e+02;
    const LN2_HI: f64 = 6.93147180369123816490e-01;
    const LN2_LO: f64 = 1.90821492927058770002e-10;
    const INVLN2: f64 = 1.44269504088896338700e+00;
    const Q1: f64 = -3.33333333333331316428e-02;
    const Q2: f64 = 1.58730158725481460165e-03;
    const Q3: f64 = -7.93650757867487942473e-05;
    const Q4: f64 = 4.00821782732936239552e-06;
    const Q5: f64 = -2.01099218183624371326e-07;
    const HUGE: f64 = 1.0e+300;
    const TINY: f64 = 1.0e-300;

    let mut hx = hi(x);
    let xsb = hx & 0x8000_0000;
    hx &= 0x7FFF_FFFF;

    if hx >= 0x4043_687A {
        if hx >= 0x4086_2E42 {
            if hx >= 0x7FF0_0000 {
                if ((hx & 0xFFFFF) | lo(x)) != 0 { return x + x; }
                return if xsb == 0 { x } else { -1.0 };
            }
            if x > O_THRESHOLD { return HUGE * HUGE; }
        }
        if xsb != 0 && x + TINY < 0.0 { return TINY - 1.0; }
    }

    let k: i32;
    let c: f64;
    if hx > 0x3FD6_2E42 {
        let (h, l);
        if hx < 0x3FF0_A2B2 {
            if xsb == 0 { h = x - LN2_HI; l = LN2_LO; k = 1; }
            else { h = x + LN2_HI; l = -LN2_LO; k = -1; }
        } else {
            k = (INVLN2 * x + if xsb == 0 { 0.5 } else { -0.5 }) as i32;
            let t = k as f64;
            h = x - t * LN2_HI;
            l = t * LN2_LO;
        }
        x = h - l;
        c = (h - x) - l;
    } else if hx < 0x3C90_0000 {
        let t = HUGE + x;
        return x - (t - (HUGE + x));
    } else {
        k = 0;
        c = 0.0;
    }

    let hfx = 0.5 * x;
    let hxs = x * hfx;
    let r1 = 1.0 + hxs * (Q1 + hxs * (Q2 + hxs * (Q3 + hxs * (Q4 + hxs * Q5))));
    let t = 3.0 - r1 * hfx;
    let mut e = hxs * ((r1 - t) / (6.0 - x * t));
    if k == 0 { return x - (x * e - hxs); }
    let twopk = from_words((0x3FF0_0000i32 + (k << 20)) as u32, 0);
    e = x * (e - c) - c;
    e -= hxs;
    if k == -1 { return 0.5 * (x - e) - 0.5; }
    if k == 1 {
        return if x < -0.25 { -2.0 * (e - (x + 0.5)) } else { 1.0 + 2.0 * (x - e) };
    }
    if k <= -2 || k > 56 {
        let mut y = 1.0 - (e - x);
        if k == 1024 { y = y * 2.0 * 8.98846567431158e+307; } else { y *= twopk; }
        return y - 1.0;
    }
    let y;
    if k < 20 {
        let t = from_words(0x3FF0_0000 - (0x20_0000u32 >> k), 0);
        y = (t - (e - x)) * twopk;
    } else {
        let t = from_words(((0x3FF - k) << 20) as u32, 0);
        y = ((x - (e + t)) + 1.0) * twopk;
    }
    y
}

pub fn tanh(x: f64) -> f64 {
    let jx = hi(x) as i32;
    let ix = jx & 0x7FFF_FFFF;
    if ix >= 0x7FF0_0000 {
        return if jx >= 0 { 1.0 / x + 1.0 } else { 1.0 / x - 1.0 };
    }
    let z;
    if ix < 0x4036_0000 {
        if ix < 0x3E30_0000 && 1.0e300 + x > 1.0 { return x; }
        if ix >= 0x3FF0_0000 {
            let t = expm1(2.0 * x.abs());
            z = 1.0 - 2.0 / (t + 2.0);
        } else {
            let t = expm1(-2.0 * x.abs());
            z = -t / (t + 2.0);
        }
    } else {
        z = 1.0 - 1.0e-300;
    }
    if jx >= 0 { z } else { -z }
}
