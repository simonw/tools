//! Small dense kernels on flat row-major `f32` buffers.

/// `C[m×n] = op(A)[m×k] · op(B)[k×n] + beta·C`, row-major, like `cblas_sgemm`.
/// `op(X)` is `X` or its transpose; `lda`/`ldb`/`ldc` are row strides of the stored matrices.
#[allow(clippy::too_many_arguments)]
pub fn gemm(
    trans_a: bool,
    trans_b: bool,
    m: usize,
    n: usize,
    k: usize,
    a: &[f32],
    lda: usize,
    b: &[f32],
    ldb: usize,
    beta: f32,
    c: &mut [f32],
    ldc: usize,
) {
    let a_len = if trans_a {
        (k - 1) * lda + m
    } else {
        (m - 1) * lda + k
    };
    let b_len = if trans_b {
        (n - 1) * ldb + k
    } else {
        (k - 1) * ldb + n
    };
    assert!(a.len() >= a_len && b.len() >= b_len && c.len() >= (m - 1) * ldc + n);
    let strides = |t: bool, ld: usize| if t { (1, ld) } else { (ld, 1) };
    crate::gemm::gemm(
        (m, n, k),
        a,
        strides(trans_a, lda),
        b,
        strides(trans_b, ldb),
        beta,
        c,
        ldc,
    );
}

/// `a·b + c` per lane, fused when the build enables relaxed SIMD.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
pub fn vmadd(
    a: core::arch::wasm32::v128,
    b: core::arch::wasm32::v128,
    c: core::arch::wasm32::v128,
) -> core::arch::wasm32::v128 {
    #[cfg(target_feature = "relaxed-simd")]
    return core::arch::wasm32::f32x4_relaxed_madd(a, b, c);
    #[cfg(not(target_feature = "relaxed-simd"))]
    core::arch::wasm32::f32x4_add(core::arch::wasm32::f32x4_mul(a, b), c)
}

/// `2^y` on four lanes for `y <= 127`, relative error about 3e-7. Callers scale by log2(e) once,
/// which saves a multiply and one reduction step per element over a base-e `exp`.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
pub fn vexp2(y: core::arch::wasm32::v128) -> core::arch::wasm32::v128 {
    use core::arch::wasm32::*;
    let k = f32x4_splat;
    let y = f32x4_pmax(k(-125.0), y);
    let t = f32x4_add(y, k(12_582_912.0));
    let r = f32x4_sub(y, f32x4_sub(t, k(12_582_912.0)));
    let mut p = k(0.00132186725);
    p = vmadd(p, r, k(0.00967169794));
    p = vmadd(p, r, k(0.0555089295));
    p = vmadd(p, r, k(0.24022238));
    p = vmadd(p, r, k(0.693146856));
    p = vmadd(p, r, k(1.0));
    // The low mantissa bits of `t` hold round(y); adding them to the exponent scales by 2^n.
    i32x4_add(p, i32x4_shl(t, 23))
}

/// Multiply-add without the libm call that `f32::mul_add` becomes on WASM.
pub trait Madd {
    fn madd(self, b: f32, c: f32) -> f32;
}
impl Madd for f32 {
    #[inline(always)]
    fn madd(self, b: f32, c: f32) -> f32 {
        self * b + c
    }
}

/// `exp` accurate to about 1 ulp for `x` in [-87, 88], written so loops over it vectorize.
#[inline(always)]
pub fn fast_exp(x: f32) -> f32 {
    let x = x.clamp(-87.0, 88.0);
    // Adding 1.5·2^23 rounds to the nearest integer and leaves it in the low mantissa bits.
    let t = x * std::f32::consts::LOG2_E + 12_582_912.0;
    let n = t - 12_582_912.0;
    let r = x - n * 0.693_359_4 + n * 2.121_944_4e-4;
    let mut p = 1.987_569_1e-4_f32;
    p = p * r + 1.398_199_9e-3;
    p = p * r + 8.333_452e-3;
    p = p * r + 4.166_579_6e-2;
    p = p * r + 1.666_666_5e-1;
    p = p * r + 0.5;
    let p = p * r * r + r + 1.0;
    p * f32::from_bits(((t.to_bits() as i32 - 0x4B40_0000 + 127) as u32) << 23)
}

/// [`fast_exp`] with fused multiply-adds, for `x <= 88`: fewer instructions, and rounding
/// differs slightly.
#[inline(always)]
pub fn fast_exp_fma(x: f32) -> f32 {
    let x = x.max(-87.0);
    let t = x.madd(std::f32::consts::LOG2_E, 12_582_912.0);
    let n = t - 12_582_912.0;
    let r = n.madd(2.121_944_4e-4, n.madd(-0.693_359_4, x));
    let mut p = 1.987_569_1e-4_f32;
    p = p.madd(r, 1.398_199_9e-3);
    p = p.madd(r, 8.333_452e-3);
    p = p.madd(r, 4.166_579_6e-2);
    p = p.madd(r, 1.666_666_5e-1);
    p = p.madd(r, 0.5);
    let p = (p * r).madd(r, r + 1.0);
    p * f32::from_bits(((t.to_bits() as i32 - 0x4B40_0000 + 127) as u32) << 23)
}

/// Natural log accurate to about 1 ulp for positive normal `x` (Cephes `logf`), vectorizable.
#[inline(always)]
pub fn fast_ln(x: f32) -> f32 {
    let bits = x.to_bits();
    let e = ((bits >> 23) & 0xff) as i32 - 126;
    let m = f32::from_bits((bits & 0x007f_ffff) | 0x3f00_0000);
    let small = m < std::f32::consts::FRAC_1_SQRT_2;
    let e = (e - small as i32) as f32;
    let m = if small { m + m - 1.0 } else { m - 1.0 };
    let z = m * m;
    let mut y = 7.037_683_6e-2_f32;
    y = y * m - 1.151_461e-1;
    y = y * m + 1.167_699_9e-1;
    y = y * m - 1.242_014_1e-1;
    y = y * m + 1.424_932_3e-1;
    y = y * m - 1.666_805_8e-1;
    y = y * m + 2.000_071_5e-1;
    y = y * m - 2.499_999_4e-1;
    y = y * m + 3.333_333e-1;
    let y = y * m * z - 2.121_944_4e-4 * e - 0.5 * z;
    m + y + 0.693_359_4 * e
}

/// [`fast_ln`] with fused multiply-adds.
#[inline(always)]
pub fn fast_ln_fma(x: f32) -> f32 {
    let bits = x.to_bits();
    let e = ((bits >> 23) & 0xff) as i32 - 126;
    let m = f32::from_bits((bits & 0x007f_ffff) | 0x3f00_0000);
    let small = m < std::f32::consts::FRAC_1_SQRT_2;
    let e = (e - small as i32) as f32;
    let m = if small { m + m - 1.0 } else { m - 1.0 };
    let z = m * m;
    let mut y = 7.037_683_6e-2_f32;
    y = y.madd(m, -1.151_461e-1);
    y = y.madd(m, 1.167_699_9e-1);
    y = y.madd(m, -1.242_014_1e-1);
    y = y.madd(m, 1.424_932_3e-1);
    y = y.madd(m, -1.666_805_8e-1);
    y = y.madd(m, 2.000_071_5e-1);
    y = y.madd(m, -2.499_999_4e-1);
    y = y.madd(m, 3.333_333e-1);
    let y = e.madd(-2.121_944_4e-4, (y * m).madd(z, -0.5 * z));
    e.madd(0.693_359_4, m + y)
}

/// [`softplus`] with fused multiply-adds.
#[inline(always)]
pub fn softplus_fma(x: f32) -> f32 {
    let y = fast_exp_fma(-x.abs());
    let u = 1.0 + y;
    let log1p = if u == 1.0 {
        y
    } else {
        fast_ln_fma(u) * y / (u - 1.0)
    };
    if x > 20.0 {
        x
    } else {
        x.max(0.0) + log1p
    }
}

#[inline(always)]
pub fn silu(x: f32) -> f32 {
    x / (1.0 + fast_exp(-x))
}

/// `torch.nn.functional.softplus` (threshold 20).
#[inline(always)]
pub fn softplus(x: f32) -> f32 {
    let y = fast_exp(-x.abs());
    let u = 1.0 + y;
    let log1p = if u == 1.0 {
        y
    } else {
        fast_ln(u) * y / (u - 1.0)
    };
    let soft = x.max(0.0) + log1p;
    if x > 20.0 {
        x
    } else {
        soft
    }
}

/// LayerNorm over the last dimension of `rows × dim` data (eps 1e-5).
pub fn layer_norm_rows(x: &mut [f32], dim: usize, weight: &[f32], bias: &[f32]) {
    for row in x.chunks_exact_mut(dim) {
        let mean = row.iter().sum::<f32>() / dim as f32;
        let var = row.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / dim as f32;
        let inv = 1.0 / (var + 1e-5).sqrt();
        for ((v, w), b) in row.iter_mut().zip(weight).zip(bias) {
            *v = (*v - mean) * inv * w + b;
        }
    }
}

/// Transposes a `rows × cols` row-major matrix.
pub fn transpose(x: &[f32], rows: usize, cols: usize) -> Vec<f32> {
    let mut out = vec![0f32; x.len()];
    for r in 0..rows {
        for c in 0..cols {
            out[c * rows + r] = x[r * cols + c];
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_exp_matches_std() {
        let mut worst = 0f32;
        let mut x = -80.0f32;
        while x < 80.0 {
            worst = worst.max((fast_exp(x) / x.exp() - 1.0).abs());
            x += 0.0137;
        }
        assert!(worst < 1e-6, "relative error {worst}");
    }

    #[test]
    fn fast_ln_and_softplus_match_std() {
        let mut worst = 0f32;
        let mut x = 1e-6f32;
        while x < 1e6 {
            worst = worst.max((fast_ln(x) - x.ln()).abs() / x.ln().abs().max(1.0));
            x *= 1.0137;
        }
        assert!(worst < 2e-7, "ln error {worst}");
        let mut worst = 0f32;
        let mut x = -30.0f32;
        while x < 30.0 {
            let exact = if x > 20.0 {
                x
            } else {
                (x as f64).exp().ln_1p() as f32
            };
            worst = worst.max((softplus(x) - exact).abs() / exact.max(1e-3));
            x += 0.0071;
        }
        assert!(worst < 1e-6, "softplus error {worst}");
    }

    #[test]
    fn fma_variants_match_std() {
        let mut worst = 0f32;
        let mut x = -80.0f32;
        while x < 0.0 {
            worst = worst.max((fast_exp_fma(x) / x.exp() - 1.0).abs());
            x += 0.0137;
        }
        assert!(worst < 1e-6, "exp error {worst}");
        let mut worst = 0f32;
        let mut x = 1e-6f32;
        while x < 1e6 {
            worst = worst.max((fast_ln_fma(x) - x.ln()).abs() / x.ln().abs().max(1.0));
            x *= 1.0137;
        }
        assert!(worst < 2e-7, "ln error {worst}");
        let mut worst = 0f32;
        let mut x = -30.0f32;
        while x < 30.0 {
            worst = worst.max((softplus_fma(x) - softplus(x)).abs() / softplus(x).max(1e-3));
            x += 0.0071;
        }
        assert!(worst < 1e-6, "softplus error {worst}");
    }

    #[test]
    fn gemm_transposes() {
        // A = [[1,2,3],[4,5,6]] (2×3), B = Aᵀ, A·Aᵀ = [[14,32],[32,77]]
        let a = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0];
        let mut c = [0f32; 4];
        gemm(false, true, 2, 2, 3, &a, 3, &a, 3, 0.0, &mut c, 2);
        assert_eq!(c, [14.0, 32.0, 32.0, 77.0]);
        gemm(true, false, 3, 3, 2, &a, 3, &a, 3, 0.0, &mut [0f32; 9], 3);
    }
}
