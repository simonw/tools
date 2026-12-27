//! Single-threaded packed f32 GEMM. WASM SIMD (optionally relaxed FMA) 4×12 kernel, with a
//! plain-Rust kernel elsewhere so the crate can be tested natively.

const MR: usize = 4;
const NR: usize = 12;
const KC: usize = 256;
const MC: usize = 96;
const NC: usize = 1536;

/// `C[m×n] = op(A)[m×k]·op(B)[k×n] + beta·C`; `(rs, cs)` are row and column strides.
#[allow(clippy::too_many_arguments)]
pub fn gemm(
    (m, n, k): (usize, usize, usize),
    a: &[f32],
    (rsa, csa): (usize, usize),
    b: &[f32],
    (rsb, csb): (usize, usize),
    beta: f32,
    c: &mut [f32],
    ldc: usize,
) {
    for row in c.chunks_mut(ldc).take(m) {
        if beta == 0.0 {
            row[..n].fill(0.0);
        } else if beta != 1.0 {
            row[..n].iter_mut().for_each(|v| *v *= beta);
        }
    }
    let mut pa = vec![0f32; MC * KC];
    let mut pb = vec![0f32; n.min(NC).next_multiple_of(NR) * KC.min(k)];
    for jc in (0..n).step_by(NC) {
        let nc = NC.min(n - jc);
        for pc in (0..k).step_by(KC) {
            let kc = KC.min(k - pc);
            for (p, panel) in pb.chunks_exact_mut(NR * kc).take(nc.div_ceil(NR)).enumerate() {
                let j0 = jc + p * NR;
                let w = NR.min(n - j0);
                for (l, dst) in panel.chunks_exact_mut(NR).enumerate() {
                    for j in 0..w {
                        dst[j] = b[(pc + l) * rsb + (j0 + j) * csb];
                    }
                    dst[w..].fill(0.0);
                }
            }
            for ic in (0..m).step_by(MC) {
                let mc = MC.min(m - ic);
                for (p, panel) in pa.chunks_exact_mut(MR * kc).take(mc.div_ceil(MR)).enumerate() {
                    let i0 = ic + p * MR;
                    let h = MR.min(m - i0);
                    for (l, dst) in panel.chunks_exact_mut(MR).enumerate() {
                        for i in 0..h {
                            dst[i] = a[(i0 + i) * rsa + (pc + l) * csa];
                        }
                        dst[h..].fill(0.0);
                    }
                }
                for q in 0..nc.div_ceil(NR) {
                    let (j0, bp) = (jc + q * NR, &pb[q * NR * kc..][..NR * kc]);
                    let w = NR.min(n - j0);
                    for p in 0..mc.div_ceil(MR) {
                        let (i0, ap) = (ic + p * MR, &pa[p * MR * kc..][..MR * kc]);
                        let h = MR.min(m - i0);
                        let acc = kernel(kc, ap, bp);
                        for i in 0..h {
                            let row = &mut c[(i0 + i) * ldc + j0..][..w];
                            row.iter_mut().zip(&acc[i]).for_each(|(c, v)| *c += v);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
fn kernel(kc: usize, a: &[f32], b: &[f32]) -> [[f32; NR]; MR] {
    use crate::ops::vmadd;
    use core::arch::wasm32::*;
    assert!(a.len() >= kc * MR && b.len() >= kc * NR);
    let mut acc = [[f32x4_splat(0.0); 3]; MR];
    let mut out = [[0f32; NR]; MR];
    // SAFETY: bounds asserted above; wasm loads have no alignment requirement.
    unsafe {
        let (mut pa, mut pb) = (a.as_ptr(), b.as_ptr());
        for _ in 0..kc {
            let b0 = v128_load(pb as *const v128);
            let b1 = v128_load(pb.add(4) as *const v128);
            let b2 = v128_load(pb.add(8) as *const v128);
            for (i, r) in acc.iter_mut().enumerate() {
                let x = v128_load32_splat(pa.add(i) as *const u32);
                r[0] = vmadd(x, b0, r[0]);
                r[1] = vmadd(x, b1, r[1]);
                r[2] = vmadd(x, b2, r[2]);
            }
            pa = pa.add(MR);
            pb = pb.add(NR);
        }
        for (o, r) in out.iter_mut().zip(&acc) {
            v128_store(o.as_mut_ptr() as *mut v128, r[0]);
            v128_store(o.as_mut_ptr().add(4) as *mut v128, r[1]);
            v128_store(o.as_mut_ptr().add(8) as *mut v128, r[2]);
        }
    }
    out
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline(always)]
fn kernel(kc: usize, a: &[f32], b: &[f32]) -> [[f32; NR]; MR] {
    let mut acc = [[0f32; NR]; MR];
    for (a, b) in a.chunks_exact(MR).zip(b.chunks_exact(NR)).take(kc) {
        for i in 0..MR {
            for j in 0..NR {
                acc[i][j] += a[i] * b[j];
            }
        }
    }
    acc
}
