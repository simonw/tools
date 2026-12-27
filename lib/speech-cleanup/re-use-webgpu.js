/*
WebGPU engine for NVIDIA's RE-USE model, from https://github.com/geronimi73/re-use-demo

Its modules are combined into one classic script, loaded in a Web Worker by speech-cleanup.html
using importScripts(). Entry points: ReuseGPU.create(weights) and enhanceSegment(model, wav, rate).

MIT License

Copyright (c) 2026 geronimo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
const K = (() => {
// WGSL compute kernels for RE-USE. All activations are channels-last: [T, F, C], float32.

const R = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("\n");
const comp = "xyzw";

// GEMM / implicit-GEMM convolution. Output tile 128 x 64, 256 threads as 16 x 16, each thread
// 8 rows x 4 columns (rows and columns in groups of 4, interleaved by 16), K in chunks of 32.
// Output position m maps to (t, f) = (m / Fout, m % Fout) and reads input (t*sT - pT + kt*dT,
// f*sF - pF + kf*dF). Per-thread work is unrolled into plain variables so it stays in registers.
// Epilogue modes: 0 plain, 1 pixel-shuffle along F by r, 2 pixel-shuffle along T by r,
// 3 LayerNorm over the 64 outputs of each row + residual from the second input A2.
// A2 (1x1, K2 channels, same position m) is accumulated after the main K loop.
// All buffers are vec4: channel counts, strides, offsets, N / r and batch strides must be multiples of 4.
// inplace: input and output are the same buffer (DenseBlock reads earlier slots, writes a new one).
function gemmSource({ inplace = false } = {}) {
  const TM = 8, BM = 128, BN = 64, BK = 32, KQ = BK / 4;
  const C = (r) => `c${r}`;
  const rowIdx = (r) => `m0 + (${Math.floor(r / 4) * 16}u + ty) * 4u + ${r % 4}u`;
  const redIdx = (r) => `((${Math.floor(r / 4) * 16}u + ty) * 4u + ${r % 4}u) * 16u`;

  // Each thread loads 4 rows (rg*4 .. +4) x one vec4 of k, transposes them, stores 4 vec4s
  const loadA = (second) => `    {
${R(4, (i) => second
    ? `      var r${i} = vec4f(0.0);
      { let m = m0 + rg * 4u + ${i}u; let k = k0 + kq * 4u; if (m < p.M && k < p.K2) { r${i} = A2[(aBase + m * p.in2Stride + p.in2Off + k) / 4u]; } }`
    : `      var r${i} = vec4f(0.0);
      {
        let ti = rowT${i} + kt;
        let fi = rowF${i} + kf;
        let ci = ci0 + kq * 4u;
        if (rowOk${i} && ci < p.Cin && ti >= 0 && ti < i32(p.Tin) && fi >= 0 && fi < i32(p.Fin)) {
          r${i} = A[(aBase + (u32(ti) * p.Fin + u32(fi)) * p.inStride + p.inOff + ci) / 4u];
        }
      }`)}
${R(4, (j) => `      As[(kq * 4u + ${j}u) * ${BM / 4}u + rg] = vec4f(r0.${comp[j]}, r1.${comp[j]}, r2.${comp[j]}, r3.${comp[j]});`)}
    }`;
  const loadB = (second) => R((BN * BK) / 4 / 256, (j) => `    {
      let e = (lid + ${j * 256}u) * 4u;
      let bk = e / ${BN}u;
      let n = n0 + e % ${BN}u;
      var v = vec4f(0.0);
      ${second
        ? `if (k0 + bk < p.K2 && n < p.N) { v = W[(wBase + (Kmain + k0 + bk) * p.N + n) / 4u]; }`
        : `if (ci0 + bk < p.Cin && n < p.N) { v = W[(wBase + (kpos * p.Cin + ci0 + bk) * p.N + n) / 4u]; }`}
      Bs[e / 4u] = v;
    }`);
  const mma = `    for (var k = 0u; k < ${BK}u; k++) {
      let a0 = As[k * ${BM / 4}u + ty];
      let a1 = As[k * ${BM / 4}u + 16u + ty];
      let b0 = Bs[k * ${BN / 4}u + tx];
${R(TM, (r) => `      ${C(r)} += a${Math.floor(r / 4)}.${comp[r % 4]} * b0;`)}
    }`;

  let src = /* wgsl */ `
struct P {
  M: u32, Fout: u32, Cin: u32, KT: u32,
  KF: u32, Tin: u32, Fin: u32, inStride: u32,
  inOff: u32, sT: u32, sF: u32, dT: u32,
  dF: u32, pT: u32, pF: u32, N: u32,
  outStride: u32, outOff: u32, mode: u32, r: u32,
  K2: u32, in2Stride: u32, in2Off: u32, aBatch: u32,
  wBatch: u32, oBatch: u32, bBatch: u32, pad0: u32,
}
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> A: array<vec4f>;
@group(0) @binding(2) var<storage, read> W: array<vec4f>;      // [K][N]
@group(0) @binding(3) var<storage, read> bias: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> O: array<vec4f>;
@group(0) @binding(5) var<storage, read> A2: array<vec4f>;
@group(0) @binding(6) var<storage, read> ln: array<vec4f>;     // LayerNorm gamma[64], beta[64]

var<workgroup> As: array<vec4f, ${(BK * BM) / 4}>;   // [BK][BM / 4]
var<workgroup> Bs: array<vec4f, ${(BK * BN) / 4}>;   // [BK][BN / 4]
var<workgroup> red: array<f32, ${BM * 16}>;          // LayerNorm partial sums [BM][16]

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let z = wid.z;
  let m0 = wid.x * ${BM}u;
  let n0 = wid.y * ${BN}u;
  let tx = lid % 16u;
  let ty = lid / 16u;
  let aBase = z * p.aBatch;
  let wBase = z * p.wBatch;
  let bBase = z * p.bBatch;
  let oBase = z * p.oBatch;
  let kq = lid % ${KQ}u;
  let rg = lid / ${KQ}u;
${R(4, (i) => `  let gm${i} = m0 + rg * 4u + ${i}u;
  let rowOk${i} = gm${i} < p.M;
  let rowT${i} = i32(gm${i} / p.Fout) * i32(p.sT);
  let rowF${i} = i32(gm${i} % p.Fout) * i32(p.sF);`)}
${R(TM, (r) => `  var ${C(r)} = vec4f(0.0);`)}

  let cinChunks = (p.Cin + ${BK - 1}u) / ${BK}u;
  let chunks = p.KT * p.KF * cinChunks;
  let Kmain = p.KT * p.KF * p.Cin;
  for (var kc = 0u; kc < chunks; kc++) {
    let kpos = kc / cinChunks;
    let ci0 = (kc % cinChunks) * ${BK}u;
    let kt = i32((kpos / p.KF) * p.dT) - i32(p.pT);
    let kf = i32((kpos % p.KF) * p.dF) - i32(p.pF);
${loadA(false)}
${loadB(false)}
    workgroupBarrier();
${mma}
    workgroupBarrier();
  }

  let chunks2 = (p.K2 + ${BK - 1}u) / ${BK}u;
  for (var kc = 0u; kc < chunks2; kc++) {
    let k0 = kc * ${BK}u;
${loadA(true)}
${loadB(true)}
    workgroupBarrier();
${mma}
    workgroupBarrier();
  }

  if (p.mode == 3u) {
    // LayerNorm over the 64 outputs of each row, then add the residual (second input)
    let bv = bias[tx];
${R(TM, (r) => `    ${C(r)} += bv;
    red[${redIdx(r)} + tx] = ${C(r)}.x + ${C(r)}.y + ${C(r)}.z + ${C(r)}.w;`)}
    workgroupBarrier();
${R(TM, (r) => `    var mean${r} = 0.0;
    for (var j = 0u; j < 16u; j++) { mean${r} += red[${redIdx(r)} + j]; }
    let d${r} = ${C(r)} - mean${r} / 64.0;`)}
    workgroupBarrier();
${R(TM, (r) => `    red[${redIdx(r)} + tx] = dot(d${r}, d${r});`)}
    workgroupBarrier();
    let gam = ln[tx];
    let bet = ln[16u + tx];
${R(TM, (r) => `    {
      var s = 0.0;
      for (var j = 0u; j < 16u; j++) { s += red[${redIdx(r)} + j]; }
      let m = ${rowIdx(r)};
      if (m < p.M) {
        let y = d${r} * inverseSqrt(s / 64.0 + 1e-5) * gam + bet;
        O[(oBase + m * p.outStride + p.outOff) / 4u + tx] = y + A2[(aBase + m * p.in2Stride + p.in2Off) / 4u + tx];
      }
    }`)}
    return;
  }

  let Cr = p.N / max(p.r, 1u);
  let n = n0 + tx * 4u;
  if (n >= p.N) { return; }
  let bv = bias[(bBase + n) / 4u];
${R(TM, (r) => `  {
    let m = ${rowIdx(r)};
    if (m < p.M) {
      let mt = m / p.Fout;
      let mf = m % p.Fout;
      var idx: u32;
      if (p.mode == 0u) {
        idx = m * p.outStride + p.outOff + n;
      } else if (p.mode == 1u) {
        idx = (mt * p.Fout * p.r + mf * p.r + n / Cr) * p.outStride + p.outOff + n % Cr;
      } else {
        idx = ((mt * p.r + n / Cr) * p.Fout + mf) * p.outStride + p.outOff + n % Cr;
      }
      O[(oBase + idx) / 4u] = ${C(r)} + bv;
    }
  }`)}
}
`;
  if (inplace) {
    src = src.replace("@group(0) @binding(1) var<storage, read> A: array<vec4f>;", "").replaceAll("A[", "O[");
  }
  return src;
}

// InstanceNorm statistics, pass 1: per-workgroup partial sums (shifted by the first value per channel)
const IN_PARTIAL = /* wgsl */ `
struct P { P: u32, stride: u32, off: u32, chunk: u32, batchStride: u32, nWG: u32, gridX: u32, pad: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> X: array<f32>;
@group(0) @binding(2) var<storage, read_write> partial: array<f32>;   // [batch][nWG][4 rows][64][2]

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let c = lid % 64u;
  let row = lid / 64u;
  let base = wid.z * p.batchStride + p.off + c;
  let shift = X[base];
  let start = wid.x * p.chunk;
  let end = min(start + p.chunk, p.P);
  var s1 = 0.0;
  var s2 = 0.0;
  for (var pos = start + row; pos < end; pos += 4u) {
    let d = X[base + pos * p.stride] - shift;
    s1 += d;
    s2 += d * d;
  }
  let o = (((wid.z * p.nWG + wid.x) * 4u + row) * 64u + c) * 2u;
  partial[o] = s1;
  partial[o + 1u] = s2;
}
`;

// InstanceNorm statistics, pass 2: combine partials into mean and 1/std per channel
const IN_FINAL = /* wgsl */ `
struct P { P: u32, stride: u32, off: u32, chunk: u32, batchStride: u32, nWG: u32, gridX: u32, pad: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> X: array<f32>;
@group(0) @binding(2) var<storage, read> partial: array<f32>;
@group(0) @binding(3) var<storage, read_write> stats: array<f32>;     // [batch][64][2] mean, rstd

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) c: u32) {
  var s1 = 0.0;
  var s2 = 0.0;
  for (var i = 0u; i < p.nWG * 4u; i++) {
    let o = ((wid.z * p.nWG * 4u + i) * 64u + c) * 2u;
    s1 += partial[o];
    s2 += partial[o + 1u];
  }
  let n = f32(p.P);
  let shift = X[wid.z * p.batchStride + p.off + c];
  let m = s1 / n;
  let v = max(s2 / n - m * m, 0.0);
  stats[(wid.z * 64u + c) * 2u] = shift + m;
  stats[(wid.z * 64u + c) * 2u + 1u] = inverseSqrt(v + 1e-5);
}
`;

// InstanceNorm apply + affine + PReLU, in place. One thread per 4 channels.
const IN_APPLY = /* wgsl */ `
struct P { P: u32, stride: u32, off: u32, chunk: u32, batchStride: u32, nWG: u32, gridX: u32, pad: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read_write> X: array<f32>;
@group(0) @binding(2) var<storage, read> stats: array<f32>;
@group(0) @binding(3) var<storage, read> prm: array<f32>;      // [batch][3][64] gamma, beta, prelu

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let gid = (wid.y * p.gridX + wid.x) * 256u + lid;
  let pos = gid / 16u;
  if (pos >= p.P) { return; }
  let c0 = (gid % 16u) * 4u;
  let z = wid.z;
  let base = z * p.batchStride + pos * p.stride + p.off + c0;
  for (var j = 0u; j < 4u; j++) {
    let c = c0 + j;
    let s = (z * 64u + c) * 2u;
    var y = (X[base + j] - stats[s]) * stats[s + 1u] * prm[z * 192u + c] + prm[z * 192u + 64u + c];
    if (y < 0.0) { y *= prm[z * 192u + 128u + c]; }
    X[base + j] = y;
  }
}
`;

// Spectrogram [F][T] mag and phase -> [T+2][F+2][4] (mag, phase, 0, 0), zero padded at the end
const PREP = /* wgsl */ `
struct P { F: u32, T: u32, gridX: u32, pad: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> mag: array<f32>;
@group(0) @binding(2) var<storage, read> pha: array<f32>;
@group(0) @binding(3) var<storage, read_write> X: array<vec4f>;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let gid = (wid.y * p.gridX + wid.x) * 256u + lid;
  let Fp = p.F + 2u;
  if (gid >= (p.T + 2u) * Fp) { return; }
  let t = gid / Fp;
  let f = gid % Fp;
  var v = vec4f(0.0);
  if (t < p.T && f < p.F) { v = vec4f(mag[f * p.T + t], pha[f * p.T + t], 0.0, 0.0); }
  X[gid] = v;
}
`;

// Fused Mamba core for both directions: causal conv + SiLU, x_proj, dt_proj + softplus,
// selective scan, D skip and SiLU(z) gate. One workgroup per (direction, sequence), one thread per
// channel. Works in chunks of 16 steps: conv outputs and x_proj outputs live in workgroup memory,
// so u, dt, B and C never touch VRAM. Sequence element l of sequence b sits at position b*bS + l*lS;
// the backward direction walks it from the end.
// S per direction: A 4096, dt_proj w 1024, dt_proj b 256, D 256, conv w 1024; then conv bias [2][256].
const MAMBA_CORE = /* wgsl */ `
struct P { L: u32, nB: u32, bS: u32, lS: u32, P: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> XZ: array<f32>;      // [P][1024]: x_fw, z_fw, x_bw, z_bw
@group(0) @binding(2) var<storage, read> S: array<f32>;
@group(0) @binding(3) var<storage, read> WX: array<f32>;      // x_proj [2][256][36]
@group(0) @binding(4) var<storage, read_write> Y: array<f32>; // [P][512]: y_fw, y_bw

const DIR = 6656u;
const CH = 16u;
var<workgroup> su: array<f32, 4096>;   // [CH][256] conv + SiLU output
var<workgroup> sx: array<f32, 576>;    // [CH][36] x_proj output: dt(4), B(16), C(16)

fn posOf(b: u32, l: u32, dir: u32) -> u32 {
  var lo = l;
  if (dir == 1u) { lo = p.L - 1u - l; }
  return b * p.bS + lo * p.lS;
}

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) d: u32) {
  let dir = wid.x / p.nB;
  let b = wid.x % p.nB;
  let sb = dir * DIR;
  var a: array<f32, 16>;
  var h: array<f32, 16>;
  // A pre-scaled by log2(e) so the decay is one exp2
  for (var n = 0u; n < 16u; n++) { a[n] = S[sb + d * 16u + n] * 1.4426950408889634; h[n] = 0.0; }
  let wdt = vec4f(S[sb + 4096u + d * 4u], S[sb + 4096u + d * 4u + 1u], S[sb + 4096u + d * 4u + 2u], S[sb + 4096u + d * 4u + 3u]);
  let bdt = S[sb + 5120u + d];
  let dskip = S[sb + 5376u + d];
  let cw = vec4f(S[sb + 5632u + d * 4u], S[sb + 5632u + d * 4u + 1u], S[sb + 5632u + d * 4u + 2u], S[sb + 5632u + d * 4u + 3u]);
  let cb = S[2u * DIR + dir * 256u + d];
  let xcol = dir * 512u + d;
  let wx = dir * 9216u;
  // Sliding window of the last three conv inputs (in scan order)
  var x1 = 0.0;
  var x2 = 0.0;
  var x3 = 0.0;

  for (var l0 = 0u; l0 < p.L; l0 += CH) {
    let steps = min(CH, p.L - l0);
    workgroupBarrier();
    for (var s = 0u; s < steps; s++) {
      let x0 = XZ[posOf(b, l0 + s, dir) * 1024u + xcol];
      let c = cb + cw.x * x3 + cw.y * x2 + cw.z * x1 + cw.w * x0;
      su[s * 256u + d] = c / (1.0 + exp(-c));
      x3 = x2; x2 = x1; x1 = x0;
    }
    workgroupBarrier();
    // x_proj for the chunk: 36 outputs per step, steps*36 dot products of length 256
    for (var o = d; o < steps * 36u; o += 256u) {
      let s = o / 36u;
      let j = o % 36u;
      var acc = 0.0;
      for (var k = 0u; k < 256u; k++) { acc += su[s * 256u + k] * WX[wx + k * 36u + j]; }
      sx[o] = acc;
    }
    workgroupBarrier();
    for (var s = 0u; s < steps; s++) {
      let pos = posOf(b, l0 + s, dir);
      let o = s * 36u;
      let raw = dot(wdt, vec4f(sx[o], sx[o + 1u], sx[o + 2u], sx[o + 3u])) + bdt;
      var dt = raw;
      if (raw <= 20.0) { dt = log(1.0 + exp(raw)); }
      let u = su[s * 256u + d];
      let du = dt * u;
      var acc = 0.0;
      for (var n = 0u; n < 16u; n++) {
        h[n] = exp2(dt * a[n]) * h[n] + du * sx[o + 4u + n];
        acc += h[n] * sx[o + 20u + n];
      }
      let z = XZ[pos * 1024u + xcol + 256u];
      Y[pos * 512u + dir * 256u + d] = (acc + u * dskip) * (z / (1.0 + exp(-z)));
    }
  }
}
`;

// Strided copy of 64 channels per position (latent -> DenseBlock input slot), batched over z
const COPY = /* wgsl */ `
struct P { P: u32, srcStride: u32, srcOff: u32, dstStride: u32, dstOff: u32, dstBatch: u32, gridX: u32, pad: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> src: array<f32>;
@group(0) @binding(2) var<storage, read_write> dst: array<f32>;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let gid = (wid.y * p.gridX + wid.x) * 256u + lid;
  if (gid >= p.P * 64u) { return; }
  let pos = gid / 64u;
  let c = gid % 64u;
  dst[wid.z * p.dstBatch + pos * p.dstStride + p.dstOff + c] = src[pos * p.srcStride + p.srcOff + c];
}
`;

// Output heads: 1x1 conv to magnitude, and to (real, imag) -> atan2 phase. Writes [F][T], cropped.
const HEAD = /* wgsl */ `
struct P { F: u32, T: u32, Fo: u32, gridX: u32, batchStride: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> X: array<f32>;       // [2][To][Fo][64]: mag branch, phase branch
@group(0) @binding(2) var<storage, read> Wh: array<f32>;      // mag w[64], b, real w[64], b, imag w[64], b
@group(0) @binding(3) var<storage, read_write> mag: array<f32>;
@group(0) @binding(4) var<storage, read_write> pha: array<f32>;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let gid = (wid.y * p.gridX + wid.x) * 256u + lid;
  if (gid >= p.F * p.T) { return; }
  let f = gid / p.T;
  let t = gid % p.T;
  let xm = (t * p.Fo + f) * 64u;
  let xp = p.batchStride + xm;
  var m = Wh[64u];
  var re = Wh[129u];
  var im = Wh[194u];
  for (var c = 0u; c < 64u; c++) {
    m += Wh[c] * X[xm + c];
    let v = X[xp + c];
    re += Wh[65u + c] * v;
    im += Wh[130u + c] * v;
  }
  mag[gid] = m;
  pha[gid] = atan2(im, re);
}
`;
return { gemmSource, IN_PARTIAL, IN_FINAL, IN_APPLY, PREP, MAMBA_CORE, COPY, HEAD };
})();

// Checks that this browser and GPU can run the model, before anything is downloaded.

// Workgroup memory the largest kernel needs (GEMM tiles)
const NEEDED_WORKGROUP_STORAGE = 32768;

const GPU_ERRORS = {
  "no-api": "Your browser does not support WebGPU. Try a recent Chrome, Edge or Safari.",
  "no-adapter": "WebGPU is turned off for this device's GPU, so this demo can't run here. Try a laptop or desktop with a recent Chrome, Edge or Safari.",
  "limits": "This device's GPU is too limited for this model. Try a laptop or desktop with a recent Chrome, Edge or Safari.",
};

async function findAdapter() {
  if (typeof navigator === "undefined" || !navigator.gpu) return { reason: "no-api" };
  let adapter = null;
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    adapter ??= await navigator.gpu.requestAdapter();
  } catch { /* treated as no adapter */ }
  if (!adapter) return { reason: "no-adapter" };
  if (adapter.limits.maxComputeWorkgroupStorageSize < NEEDED_WORKGROUP_STORAGE) return { reason: "limits" };
  return { adapter };
}

// STFT / iSTFT that match torch.stft / torch.istft (center, reflect pad, periodic Hann). No dependencies.

// ---------------------------------------------------------------- fft

// In-place radix-2 complex FFT, n a power of two. sign -1 forward, +1 inverse (unscaled).
function fft2(re, im, sign) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

// Complex DFT of any length n via Bluestein's chirp-z trick on a power-of-two FFT
class Bluestein {
  constructor(n) {
    this.n = n;
    let m = 1;
    while (m < 2 * n - 1) m <<= 1;
    this.m = m;
    this.cr = new Float64Array(n);   // chirp exp(-i*pi*k^2/n)
    this.ci = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const a = (Math.PI * ((k * k) % (2 * n))) / n;
      this.cr[k] = Math.cos(a);
      this.ci[k] = -Math.sin(a);
    }
    // FFT of the conjugate chirp, wrapped around for negative indices
    this.br = new Float64Array(m);
    this.bi = new Float64Array(m);
    for (let k = 0; k < n; k++) {
      this.br[k] = this.cr[k]; this.bi[k] = -this.ci[k];
      if (k > 0) { this.br[m - k] = this.cr[k]; this.bi[m - k] = -this.ci[k]; }
    }
    fft2(this.br, this.bi, -1);
    this.ar = new Float64Array(m);
    this.ai = new Float64Array(m);
  }

  // Forward DFT of (xr, xi), written into (outR, outI)
  forward(xr, xi, outR, outI) {
    const { n, m, cr, ci, br, bi, ar, ai } = this;
    ar.fill(0); ai.fill(0);
    for (let k = 0; k < n; k++) {
      ar[k] = xr[k] * cr[k] - xi[k] * ci[k];
      ai[k] = xr[k] * ci[k] + xi[k] * cr[k];
    }
    fft2(ar, ai, -1);
    for (let k = 0; k < m; k++) {
      const r = ar[k] * br[k] - ai[k] * bi[k];
      ai[k] = ar[k] * bi[k] + ai[k] * br[k];
      ar[k] = r;
    }
    fft2(ar, ai, 1);
    const invM = 1 / m;
    for (let k = 0; k < n; k++) {
      const r = ar[k] * invM, i = ai[k] * invM;
      outR[k] = r * cr[k] - i * ci[k];
      outI[k] = r * ci[k] + i * cr[k];
    }
  }
}

// Mixed-radix butterfly constants (exact IEEE-754 binary64 values for W_r^k = cos(2*pi*k/r) - i*sin(2*pi*k/r))
const FFT_C3 = -0.5;
const FFT_S3 = Math.sqrt(3) * 0.5;
const FFT_C51 = Math.cos((2 * Math.PI) / 5);
const FFT_C52 = Math.cos((4 * Math.PI) / 5);
const FFT_S51 = Math.sin((2 * Math.PI) / 5);
const FFT_S52 = Math.sin((4 * Math.PI) / 5);
const FFT_C71 = Math.cos((2 * Math.PI) / 7);
const FFT_C72 = Math.cos((4 * Math.PI) / 7);
const FFT_C73 = Math.cos((6 * Math.PI) / 7);
const FFT_S71 = Math.sin((2 * Math.PI) / 7);
const FFT_S72 = Math.sin((4 * Math.PI) / 7);
const FFT_S73 = Math.sin((6 * Math.PI) / 7);

// Stockham auto-sorting mixed-radix forward complex FFT (radices 7, 5, 3, 4, 2 + Bluestein fallback).
// Precomputes exact per-stage twiddles and reuses scratch arrays across frames.
class ComplexFFT {
  constructor(n) {
    this.n = n;
    this.tmpR = new Float64Array(n);
    this.tmpI = new Float64Array(n);
    const radices = [];
    let rem = n;
    for (const r of [7, 5, 3, 4, 2]) {
      while (rem % r === 0) {
        radices.push(r);
        rem /= r;
      }
    }
    // Place any non-7-smooth remaining factor first (m = 1) so it needs no inter-stage twiddles.
    if (rem > 1) radices.unshift(rem);

    this.stages = [];
    let m = 1;
    for (let s = 0; s < radices.length; s++) {
      const r = radices[s];
      const q = n / (r * m);
      if (r > 7) {
        this.stages.push({
          r, m, q,
          bluestein: new Bluestein(r),
          br: new Float64Array(r), bi: new Float64Array(r),
          bor: new Float64Array(r), boi: new Float64Array(r),
        });
      } else if (m === 1) {
        this.stages.push({ r, m, q, twR: null, twI: null });
      } else {
        const rm = r * m;
        const twR = new Array(r - 1);
        const twI = new Array(r - 1);
        for (let v = 1; v < r; v++) {
          const wr = new Float64Array(m);
          const wi = new Float64Array(m);
          wr[0] = 1;
          wi[0] = 0;
          const step = (-2 * Math.PI * v) / rm;
          for (let j = 1; j < m; j++) {
            const ang = step * j;
            wr[j] = Math.cos(ang);
            wi[j] = Math.sin(ang);
          }
          twR[v - 1] = wr;
          twI[v - 1] = wi;
        }
        this.stages.push({ r, m, q, twR, twI });
      }
      m *= r;
    }
  }

  forward(inR, inI, outR, outI) {
    const stages = this.stages;
    const nStages = stages.length;
    if (nStages === 0) {
      outR[0] = inR[0];
      outI[0] = inI[0];
      return;
    }
    const inPlace = inR === outR || inI === outI;
    let srcR = inR, srcI = inI;
    // Choose initial destination so out-of-place transforms land directly in (outR, outI) with zero copies.
    let dstR, dstI;
    if (inPlace || (nStages & 1) === 0) {
      dstR = this.tmpR;
      dstI = this.tmpI;
    } else {
      dstR = outR;
      dstI = outI;
    }

    for (let s = 0; s < nStages; s++) {
      const st = stages[s];
      const { r, m, q } = st;
      if (r === 4) {
        if (m === 1) ComplexFFT.stageR4M1(srcR, srcI, dstR, dstI, q);
        else ComplexFFT.stageR4(srcR, srcI, dstR, dstI, st.twR, st.twI, q, m);
      } else if (r === 2) {
        if (m === 1) ComplexFFT.stageR2M1(srcR, srcI, dstR, dstI, q);
        else ComplexFFT.stageR2(srcR, srcI, dstR, dstI, st.twR[0], st.twI[0], q, m);
      } else if (r === 3) {
        if (m === 1) ComplexFFT.stageR3M1(srcR, srcI, dstR, dstI, q);
        else ComplexFFT.stageR3(srcR, srcI, dstR, dstI, st.twR, st.twI, q, m);
      } else if (r === 5) {
        if (m === 1) ComplexFFT.stageR5M1(srcR, srcI, dstR, dstI, q);
        else ComplexFFT.stageR5(srcR, srcI, dstR, dstI, st.twR, st.twI, q, m);
      } else if (r === 7) {
        if (m === 1) ComplexFFT.stageR7M1(srcR, srcI, dstR, dstI, q);
        else ComplexFFT.stageR7(srcR, srcI, dstR, dstI, st.twR, st.twI, q, m);
      } else {
        const { bluestein, br, bi, bor, boi } = st;
        for (let p = 0; p < q; p++) {
          for (let v = 0; v < r; v++) {
            const idx = p + v * q;
            br[v] = srcR[idx];
            bi[v] = srcI[idx];
          }
          bluestein.forward(br, bi, bor, boi);
          const outP = p * r;
          for (let u = 0; u < r; u++) {
            dstR[outP + u] = bor[u];
            dstI[outP + u] = boi[u];
          }
        }
      }
      srcR = dstR;
      srcI = dstI;
      if (dstR === outR) {
        dstR = this.tmpR;
        dstI = this.tmpI;
      } else {
        dstR = outR;
        dstI = outI;
      }
    }
    if (srcR !== outR) {
      outR.set(srcR);
      outI.set(srcI);
    }
  }

  static stageR2M1(srcR, srcI, dstR, dstI, q) {
    for (let p = 0; p < q; p++) {
      const a0r = srcR[p], a0i = srcI[p];
      const a1r = srcR[p + q], a1i = srcI[p + q];
      const o = p << 1;
      dstR[o] = a0r + a1r; dstI[o] = a0i + a1i;
      dstR[o + 1] = a0r - a1r; dstI[o + 1] = a0i - a1i;
    }
  }

  static stageR2(srcR, srcI, dstR, dstI, w1r, w1i, q, m) {
    const stride = q * m;
    const m2 = m << 1;
    for (let p = 0; p < q; p++) {
      const inP = p * m, outP = p * m2;
      for (let j = 0; j < m; j++) {
        const i0 = inP + j, i1 = i0 + stride;
        const a0r = srcR[i0], a0i = srcI[i0];
        const a1r = srcR[i1], a1i = srcI[i1];
        const wr = w1r[j], wi = w1i[j];
        const t1r = a1r * wr - a1i * wi;
        const t1i = a1r * wi + a1i * wr;
        const o0 = outP + j;
        dstR[o0] = a0r + t1r; dstI[o0] = a0i + t1i;
        dstR[o0 + m] = a0r - t1r; dstI[o0 + m] = a0i - t1i;
      }
    }
  }

  static stageR4M1(srcR, srcI, dstR, dstI, q) {
    const q2 = q * 2, q3 = q * 3;
    for (let p = 0; p < q; p++) {
      const r0 = srcR[p], i0 = srcI[p];
      const r1 = srcR[p + q], i1 = srcI[p + q];
      const r2 = srcR[p + q2], i2 = srcI[p + q2];
      const r3 = srcR[p + q3], i3 = srcI[p + q3];
      const a0r = r0 + r2, a0i = i0 + i2;
      const a1r = r0 - r2, a1i = i0 - i2;
      const b0r = r1 + r3, b0i = i1 + i3;
      const b1r = r1 - r3, b1i = i1 - i3;
      const o = p << 2;
      dstR[o] = a0r + b0r; dstI[o] = a0i + b0i;
      dstR[o + 1] = a1r + b1i; dstI[o + 1] = a1i - b1r;
      dstR[o + 2] = a0r - b0r; dstI[o + 2] = a0i - b0i;
      dstR[o + 3] = a1r - b1i; dstI[o + 3] = a1i + b1r;
    }
  }

  static stageR4(srcR, srcI, dstR, dstI, twR, twI, q, m) {
    const w1r = twR[0], w1i = twI[0];
    const w2r = twR[1], w2i = twI[1];
    const w3r = twR[2], w3i = twI[2];
    const stride = q * m, s2 = stride * 2, s3 = stride * 3;
    const m2 = m * 2, m3 = m * 3, m4 = m * 4;
    for (let p = 0; p < q; p++) {
      const inP = p * m, outP = p * m4;
      for (let j = 0; j < m; j++) {
        const i0 = inP + j;
        const r0 = srcR[i0], i0v = srcI[i0];
        const a1r = srcR[i0 + stride], a1i = srcI[i0 + stride];
        const a2r = srcR[i0 + s2], a2i = srcI[i0 + s2];
        const a3r = srcR[i0 + s3], a3i = srcI[i0 + s3];
        const c1 = w1r[j], s1 = w1i[j];
        const t1r = a1r * c1 - a1i * s1, t1i = a1r * s1 + a1i * c1;
        const c2 = w2r[j], s2w = w2i[j];
        const t2r = a2r * c2 - a2i * s2w, t2i = a2r * s2w + a2i * c2;
        const c3 = w3r[j], s3w = w3i[j];
        const t3r = a3r * c3 - a3i * s3w, t3i = a3r * s3w + a3i * c3;
        const e0r = r0 + t2r, e0i = i0v + t2i;
        const e1r = r0 - t2r, e1i = i0v - t2i;
        const f0r = t1r + t3r, f0i = t1i + t3i;
        const f1r = t1r - t3r, f1i = t1i - t3i;
        const o0 = outP + j;
        dstR[o0] = e0r + f0r; dstI[o0] = e0i + f0i;
        dstR[o0 + m] = e1r + f1i; dstI[o0 + m] = e1i - f1r;
        dstR[o0 + m2] = e0r - f0r; dstI[o0 + m2] = e0i - f0i;
        dstR[o0 + m3] = e1r - f1i; dstI[o0 + m3] = e1i + f1r;
      }
    }
  }

  static stageR3M1(srcR, srcI, dstR, dstI, q) {
    const q2 = q * 2;
    for (let p = 0; p < q; p++) {
      const r0 = srcR[p], i0 = srcI[p];
      const r1 = srcR[p + q], i1 = srcI[p + q];
      const r2 = srcR[p + q2], i2 = srcI[p + q2];
      const s1r = r1 + r2, s1i = i1 + i2;
      const d1r = r1 - r2, d1i = i1 - i2;
      const mr = r0 + FFT_C3 * s1r, mi = i0 + FFT_C3 * s1i;
      const nr = FFT_S3 * d1r, ni = FFT_S3 * d1i;
      const o = p * 3;
      dstR[o] = r0 + s1r; dstI[o] = i0 + s1i;
      dstR[o + 1] = mr + ni; dstI[o + 1] = mi - nr;
      dstR[o + 2] = mr - ni; dstI[o + 2] = mi + nr;
    }
  }

  static stageR3(srcR, srcI, dstR, dstI, twR, twI, q, m) {
    const w1r = twR[0], w1i = twI[0];
    const w2r = twR[1], w2i = twI[1];
    const stride = q * m, s2 = stride * 2;
    const m2 = m * 2, m3 = m * 3;
    for (let p = 0; p < q; p++) {
      const inP = p * m, outP = p * m3;
      for (let j = 0; j < m; j++) {
        const i0 = inP + j;
        const r0 = srcR[i0], i0v = srcI[i0];
        const a1r = srcR[i0 + stride], a1i = srcI[i0 + stride];
        const a2r = srcR[i0 + s2], a2i = srcI[i0 + s2];
        const c1 = w1r[j], s1 = w1i[j];
        const t1r = a1r * c1 - a1i * s1, t1i = a1r * s1 + a1i * c1;
        const c2 = w2r[j], s2w = w2i[j];
        const t2r = a2r * c2 - a2i * s2w, t2i = a2r * s2w + a2i * c2;
        const sumR = t1r + t2r, sumI = t1i + t2i;
        const difR = t1r - t2r, difI = t1i - t2i;
        const mr = r0 + FFT_C3 * sumR, mi = i0v + FFT_C3 * sumI;
        const nr = FFT_S3 * difR, ni = FFT_S3 * difI;
        const o0 = outP + j;
        dstR[o0] = r0 + sumR; dstI[o0] = i0v + sumI;
        dstR[o0 + m] = mr + ni; dstI[o0 + m] = mi - nr;
        dstR[o0 + m2] = mr - ni; dstI[o0 + m2] = mi + nr;
      }
    }
  }

  static stageR5M1(srcR, srcI, dstR, dstI, q) {
    const q2 = q * 2, q3 = q * 3, q4 = q * 4;
    for (let p = 0; p < q; p++) {
      const r0 = srcR[p], i0 = srcI[p];
      const r1 = srcR[p + q], i1 = srcI[p + q];
      const r2 = srcR[p + q2], i2 = srcI[p + q2];
      const r3 = srcR[p + q3], i3 = srcI[p + q3];
      const r4 = srcR[p + q4], i4 = srcI[p + q4];
      const s1r = r1 + r4, s1i = i1 + i4, d1r = r1 - r4, d1i = i1 - i4;
      const s2r = r2 + r3, s2i = i2 + i3, d2r = r2 - r3, d2i = i2 - i3;
      const m1r = (r0 + FFT_C51 * s1r) + FFT_C52 * s2r;
      const m1i = (i0 + FFT_C51 * s1i) + FFT_C52 * s2i;
      const n1r = FFT_S51 * d1r + FFT_S52 * d2r;
      const n1i = FFT_S51 * d1i + FFT_S52 * d2i;
      const m2r = (r0 + FFT_C52 * s1r) + FFT_C51 * s2r;
      const m2i = (i0 + FFT_C52 * s1i) + FFT_C51 * s2i;
      const n2r = FFT_S52 * d1r - FFT_S51 * d2r;
      const n2i = FFT_S52 * d1i - FFT_S51 * d2i;
      const o = p * 5;
      dstR[o] = (r0 + s1r) + s2r; dstI[o] = (i0 + s1i) + s2i;
      dstR[o + 1] = m1r + n1i; dstI[o + 1] = m1i - n1r;
      dstR[o + 2] = m2r + n2i; dstI[o + 2] = m2i - n2r;
      dstR[o + 3] = m2r - n2i; dstI[o + 3] = m2i + n2r;
      dstR[o + 4] = m1r - n1i; dstI[o + 4] = m1i + n1r;
    }
  }

  static stageR5(srcR, srcI, dstR, dstI, twR, twI, q, m) {
    const w1r = twR[0], w1i = twI[0];
    const w2r = twR[1], w2i = twI[1];
    const w3r = twR[2], w3i = twI[2];
    const w4r = twR[3], w4i = twI[3];
    const stride = q * m, s2 = stride * 2, s3 = stride * 3, s4 = stride * 4;
    const m2 = m * 2, m3 = m * 3, m4 = m * 4, m5 = m * 5;
    for (let p = 0; p < q; p++) {
      const inP = p * m, outP = p * m5;
      for (let j = 0; j < m; j++) {
        const i0 = inP + j;
        const r0 = srcR[i0], i0v = srcI[i0];
        const a1r = srcR[i0 + stride], a1i = srcI[i0 + stride];
        const a2r = srcR[i0 + s2], a2i = srcI[i0 + s2];
        const a3r = srcR[i0 + s3], a3i = srcI[i0 + s3];
        const a4r = srcR[i0 + s4], a4i = srcI[i0 + s4];
        const c1 = w1r[j], s1 = w1i[j];
        const t1r = a1r * c1 - a1i * s1, t1i = a1r * s1 + a1i * c1;
        const c2 = w2r[j], s2w = w2i[j];
        const t2r = a2r * c2 - a2i * s2w, t2i = a2r * s2w + a2i * c2;
        const c3 = w3r[j], s3w = w3i[j];
        const t3r = a3r * c3 - a3i * s3w, t3i = a3r * s3w + a3i * c3;
        const c4 = w4r[j], s4w = w4i[j];
        const t4r = a4r * c4 - a4i * s4w, t4i = a4r * s4w + a4i * c4;
        const u1r = t1r + t4r, u1i = t1i + t4i, d1r = t1r - t4r, d1i = t1i - t4i;
        const u2r = t2r + t3r, u2i = t2i + t3i, d2r = t2r - t3r, d2i = t2i - t3i;
        const m1r = (r0 + FFT_C51 * u1r) + FFT_C52 * u2r;
        const m1i = (i0v + FFT_C51 * u1i) + FFT_C52 * u2i;
        const n1r = FFT_S51 * d1r + FFT_S52 * d2r;
        const n1i = FFT_S51 * d1i + FFT_S52 * d2i;
        const m2r = (r0 + FFT_C52 * u1r) + FFT_C51 * u2r;
        const m2i = (i0v + FFT_C52 * u1i) + FFT_C51 * u2i;
        const n2r = FFT_S52 * d1r - FFT_S51 * d2r;
        const n2i = FFT_S52 * d1i - FFT_S51 * d2i;
        const o0 = outP + j;
        dstR[o0] = (r0 + u1r) + u2r; dstI[o0] = (i0v + u1i) + u2i;
        dstR[o0 + m] = m1r + n1i; dstI[o0 + m] = m1i - n1r;
        dstR[o0 + m2] = m2r + n2i; dstI[o0 + m2] = m2i - n2r;
        dstR[o0 + m3] = m2r - n2i; dstI[o0 + m3] = m2i + n2r;
        dstR[o0 + m4] = m1r - n1i; dstI[o0 + m4] = m1i + n1r;
      }
    }
  }

  static stageR7M1(srcR, srcI, dstR, dstI, q) {
    const q2 = q * 2, q3 = q * 3, q4 = q * 4, q5 = q * 5, q6 = q * 6;
    for (let p = 0; p < q; p++) {
      const r0 = srcR[p], i0 = srcI[p];
      const r1 = srcR[p + q], i1 = srcI[p + q];
      const r2 = srcR[p + q2], i2 = srcI[p + q2];
      const r3 = srcR[p + q3], i3 = srcI[p + q3];
      const r4 = srcR[p + q4], i4 = srcI[p + q4];
      const r5 = srcR[p + q5], i5 = srcI[p + q5];
      const r6 = srcR[p + q6], i6 = srcI[p + q6];
      const s1r = r1 + r6, s1i = i1 + i6, d1r = r1 - r6, d1i = i1 - i6;
      const s2r = r2 + r5, s2i = i2 + i5, d2r = r2 - r5, d2i = i2 - i5;
      const s3r = r3 + r4, s3i = i3 + i4, d3r = r3 - r4, d3i = i3 - i4;
      const m1r = r0 + FFT_C71 * s1r + FFT_C72 * s2r + FFT_C73 * s3r;
      const m1i = i0 + FFT_C71 * s1i + FFT_C72 * s2i + FFT_C73 * s3i;
      const n1r = FFT_S71 * d1r + FFT_S72 * d2r + FFT_S73 * d3r;
      const n1i = FFT_S71 * d1i + FFT_S72 * d2i + FFT_S73 * d3i;
      const m2r = r0 + FFT_C72 * s1r + FFT_C73 * s2r + FFT_C71 * s3r;
      const m2i = i0 + FFT_C72 * s1i + FFT_C73 * s2i + FFT_C71 * s3i;
      const n2r = FFT_S72 * d1r - FFT_S73 * d2r - FFT_S71 * d3r;
      const n2i = FFT_S72 * d1i - FFT_S73 * d2i - FFT_S71 * d3i;
      const m3r = r0 + FFT_C73 * s1r + FFT_C71 * s2r + FFT_C72 * s3r;
      const m3i = i0 + FFT_C73 * s1i + FFT_C71 * s2i + FFT_C72 * s3i;
      const n3r = FFT_S73 * d1r - FFT_S71 * d2r + FFT_S72 * d3r;
      const n3i = FFT_S73 * d1i - FFT_S71 * d2i + FFT_S72 * d3i;
      const o = p * 7;
      dstR[o] = r0 + s1r + s2r + s3r; dstI[o] = i0 + s1i + s2i + s3i;
      dstR[o + 1] = m1r + n1i; dstI[o + 1] = m1i - n1r;
      dstR[o + 2] = m2r + n2i; dstI[o + 2] = m2i - n2r;
      dstR[o + 3] = m3r + n3i; dstI[o + 3] = m3i - n3r;
      dstR[o + 4] = m3r - n3i; dstI[o + 4] = m3i + n3r;
      dstR[o + 5] = m2r - n2i; dstI[o + 5] = m2i + n2r;
      dstR[o + 6] = m1r - n1i; dstI[o + 6] = m1i + n1r;
    }
  }

  static stageR7(srcR, srcI, dstR, dstI, twR, twI, q, m) {
    const w1r = twR[0], w1i = twI[0];
    const w2r = twR[1], w2i = twI[1];
    const w3r = twR[2], w3i = twI[2];
    const w4r = twR[3], w4i = twI[3];
    const w5r = twR[4], w5i = twI[4];
    const w6r = twR[5], w6i = twI[5];
    const stride = q * m, s2 = stride * 2, s3 = stride * 3;
    const s4 = stride * 4, s5 = stride * 5, s6 = stride * 6;
    const m2 = m * 2, m3 = m * 3, m4 = m * 4, m5 = m * 5, m6 = m * 6, m7 = m * 7;
    for (let p = 0; p < q; p++) {
      const inP = p * m, outP = p * m7;
      for (let j = 0; j < m; j++) {
        const i0 = inP + j;
        const r0 = srcR[i0], i0v = srcI[i0];
        const a1r = srcR[i0 + stride], a1i = srcI[i0 + stride];
        const a2r = srcR[i0 + s2], a2i = srcI[i0 + s2];
        const a3r = srcR[i0 + s3], a3i = srcI[i0 + s3];
        const a4r = srcR[i0 + s4], a4i = srcI[i0 + s4];
        const a5r = srcR[i0 + s5], a5i = srcI[i0 + s5];
        const a6r = srcR[i0 + s6], a6i = srcI[i0 + s6];
        let c = w1r[j], sw = w1i[j];
        const t1r = a1r * c - a1i * sw, t1i = a1r * sw + a1i * c;
        c = w2r[j]; sw = w2i[j];
        const t2r = a2r * c - a2i * sw, t2i = a2r * sw + a2i * c;
        c = w3r[j]; sw = w3i[j];
        const t3r = a3r * c - a3i * sw, t3i = a3r * sw + a3i * c;
        c = w4r[j]; sw = w4i[j];
        const t4r = a4r * c - a4i * sw, t4i = a4r * sw + a4i * c;
        c = w5r[j]; sw = w5i[j];
        const t5r = a5r * c - a5i * sw, t5i = a5r * sw + a5i * c;
        c = w6r[j]; sw = w6i[j];
        const t6r = a6r * c - a6i * sw, t6i = a6r * sw + a6i * c;
        const u1r = t1r + t6r, u1i = t1i + t6i, d1r = t1r - t6r, d1i = t1i - t6i;
        const u2r = t2r + t5r, u2i = t2i + t5i, d2r = t2r - t5r, d2i = t2i - t5i;
        const u3r = t3r + t4r, u3i = t3i + t4i, d3r = t3r - t4r, d3i = t3i - t4i;
        const m1r = r0 + FFT_C71 * u1r + FFT_C72 * u2r + FFT_C73 * u3r;
        const m1i = i0v + FFT_C71 * u1i + FFT_C72 * u2i + FFT_C73 * u3i;
        const n1r = FFT_S71 * d1r + FFT_S72 * d2r + FFT_S73 * d3r;
        const n1i = FFT_S71 * d1i + FFT_S72 * d2i + FFT_S73 * d3i;
        const m2r = r0 + FFT_C72 * u1r + FFT_C73 * u2r + FFT_C71 * u3r;
        const m2i = i0v + FFT_C72 * u1i + FFT_C73 * u2i + FFT_C71 * u3i;
        const n2r = FFT_S72 * d1r - FFT_S73 * d2r - FFT_S71 * d3r;
        const n2i = FFT_S72 * d1i - FFT_S73 * d2i - FFT_S71 * d3i;
        const m3r = r0 + FFT_C73 * u1r + FFT_C71 * u2r + FFT_C72 * u3r;
        const m3i = i0v + FFT_C73 * u1i + FFT_C71 * u2i + FFT_C72 * u3i;
        const n3r = FFT_S73 * d1r - FFT_S71 * d2r + FFT_S72 * d3r;
        const n3i = FFT_S73 * d1i - FFT_S71 * d2i + FFT_S72 * d3i;
        const o0 = outP + j;
        dstR[o0] = r0 + u1r + u2r + u3r; dstI[o0] = i0v + u1i + u2i + u3i;
        dstR[o0 + m] = m1r + n1i; dstI[o0 + m] = m1i - n1r;
        dstR[o0 + m2] = m2r + n2i; dstI[o0 + m2] = m2i - n2r;
        dstR[o0 + m3] = m3r + n3i; dstI[o0 + m3] = m3i - n3r;
        dstR[o0 + m4] = m3r - n3i; dstI[o0 + m4] = m3i + n3r;
        dstR[o0 + m5] = m2r - n2i; dstI[o0 + m5] = m2i + n2r;
        dstR[o0 + m6] = m1r - n1i; dstI[o0 + m6] = m1i + n1r;
      }
    }
  }
}

// Real-to-complex / complex-to-real FFT of length n >= 2.
// Even n uses a half-size ComplexFFT(n / 2) with Hermitian unpack/pack; odd n falls back to ComplexFFT(n).
class RealFFT {
  constructor(n) {
    this.n = n;
    this.even = (n & 1) === 0;
    this.h = n >> 1;
    if (this.even) {
      const H = this.h;
      this.fft = new ComplexFFT(H);
      this.zr = new Float64Array(H);
      this.zi = new Float64Array(H);
      this.yr = new Float64Array(H);
      this.yi = new Float64Array(H);
      this.twr = new Float64Array(H);
      this.twi = new Float64Array(H);
      for (let k = 0; k < H; k++) {
        const ang = (Math.PI * k) / H;
        this.twr[k] = Math.cos(ang);
        this.twi[k] = -Math.sin(ang);
      }
    } else {
      this.fft = new ComplexFFT(n);
      this.zr = new Float64Array(n);
      this.zi = new Float64Array(n);
      this.yr = new Float64Array(n);
      this.yi = new Float64Array(n);
      this.twr = null;
      this.twi = null;
    }
  }

  // Unpack half-size complex spectrum (yr, yi)[0..H-1] into one-sided real spectrum (outR, outI)[0..H].
  unpack(yr, yi, outR, outI) {
    const H = this.h, twr = this.twr, twi = this.twi;
    outR[0] = yr[0] + yi[0];
    outI[0] = 0;
    outR[H] = yr[0] - yi[0];
    outI[H] = 0;
    const lim = (H + 1) >> 1;
    for (let k = 1; k < lim; k++) {
      const mk = H - k;
      const ar = yr[k], ai = yi[k], cr = yr[mk], ci = yi[mk];
      const er = (ar + cr) * 0.5;
      const ei = (ai - ci) * 0.5;
      const or_ = (ai + ci) * 0.5;
      const oi = (cr - ar) * 0.5;
      const wr = twr[k], wi = twi[k];
      const tr = wr * or_ - wi * oi;
      const ti = wr * oi + wi * or_;
      outR[k] = er + tr;
      outI[k] = ei + ti;
      outR[mk] = er - tr;
      outI[mk] = ti - ei;
    }
    if ((H & 1) === 0) {
      const mid = H >> 1;
      outR[mid] = yr[mid];
      outI[mid] = -yi[mid];
    }
  }

  // Conjugate-pack one-sided spectrum (inR, inI)[0..H] into conj(Z)[0..H-1] for inverse real FFT via forward ComplexFFT(H).
  packConj(inR, inI, zr, zi) {
    const H = this.h, twr = this.twr, twi = this.twi;
    zr[0] = (inR[0] + inR[H]) * 0.5;
    zi[0] = (inR[H] - inR[0]) * 0.5;
    const lim = (H + 1) >> 1;
    for (let k = 1; k < lim; k++) {
      const mk = H - k;
      const xr = inR[k], xi = inI[k], yrr = inR[mk], yii = inI[mk];
      const er = (xr + yrr) * 0.5;
      const ei = (xi - yii) * 0.5;
      const dr = (xr - yrr) * 0.5;
      const di = (xi + yii) * 0.5;
      const wr = twr[k], wi = twi[k];
      const or_ = dr * wr + di * wi;
      const oi = di * wr - dr * wi;
      zr[k] = er - oi;
      zi[k] = -(ei + or_);
      zr[mk] = er + oi;
      zi[mk] = ei - or_;
    }
    if ((H & 1) === 0) {
      const mid = H >> 1;
      zr[mid] = inR[mid];
      zi[mid] = inI[mid];
    }
  }

  // Forward real-input FFT: x[0..n-1] -> one-sided spectrum (outR, outI)[0..floor(n/2)].
  forward(x, outR, outI) {
    const { zr, zi, yr, yi } = this;
    if (this.even) {
      const H = this.h;
      for (let i = 0; i < H; i++) {
        zr[i] = x[i << 1];
        zi[i] = x[(i << 1) + 1];
      }
      this.fft.forward(zr, zi, yr, yi);
      this.unpack(yr, yi, outR, outI);
    } else {
      const n = this.n, F = this.h + 1;
      for (let i = 0; i < n; i++) { zr[i] = x[i]; zi[i] = 0; }
      this.fft.forward(zr, zi, yr, yi);
      for (let f = 0; f < F; f++) { outR[f] = yr[f]; outI[f] = yi[f]; }
      outI[0] = 0;
    }
  }

  // Normalized inverse real FFT: one-sided spectrum (inR, inI)[0..floor(n/2)] -> real x[0..n-1].
  inverse(inR, inI, out) {
    const { zr, zi, yr, yi } = this;
    if (this.even) {
      const H = this.h;
      this.packConj(inR, inI, zr, zi);
      this.fft.forward(zr, zi, yr, yi);
      const invH = 1 / H;
      for (let i = 0; i < H; i++) {
        out[i << 1] = yr[i] * invH;
        out[(i << 1) + 1] = -yi[i] * invH;
      }
    } else {
      const n = this.n, h = this.h;
      zr[0] = inR[0];
      zi[0] = 0;
      for (let k = 1; k <= h; k++) {
        const xr = inR[k], xi = inI[k];
        zr[k] = xr; zi[k] = -xi;
        zr[n - k] = xr; zi[n - k] = xi;
      }
      this.fft.forward(zr, zi, yr, yi);
      const invN = 1 / n;
      for (let i = 0; i < n; i++) out[i] = yr[i] * invN;
    }
  }
}

// ---------------------------------------------------------------- stft

const makeEven = (v) => { v = Math.round(v); return v % 2 === 0 ? v : v + 1; };

// FFT size and hop grow with the sample rate, so every rate sees 5 ms hops
function stftParams(sr) {
  return { nFft: makeEven(Math.floor((320 * sr) / 8000)), hop: makeEven(Math.floor((40 * sr) / 8000)) };
}

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

const MAX_STFT_CACHE = 16;
const realFftCache = new Map();
const hannCache = new Map();

function getRealFFT(n) {
  let plan = realFftCache.get(n);
  if (!plan) {
    if (realFftCache.size >= MAX_STFT_CACHE) {
      realFftCache.delete(realFftCache.keys().next().value);
    }
    plan = new RealFFT(n);
    realFftCache.set(n, plan);
  }
  return plan;
}

function getHann(n) {
  let w = hannCache.get(n);
  if (!w) {
    if (hannCache.size >= MAX_STFT_CACHE) {
      hannCache.delete(hannCache.keys().next().value);
    }
    w = hann(n);
    hannCache.set(n, w);
  }
  return w;
}

// Centered, reflect-padded STFT -> { re, im } as [F, T] row-major, plus F and T
function stft(x, nFft, hop) {
  const half = Math.floor(nFft / 2), N = x.length;
  const padded = new Float64Array(N + nFft);
  for (let i = 0; i < padded.length; i++) {
    let j = i - half;
    if (j < 0) j = -j;
    if (j >= N) j = 2 * (N - 1) - j;
    padded[i] = x[j];
  }
  const T = 1 + Math.floor(N / hop), F = half + 1;
  const win = getHann(nFft), rfft = getRealFFT(nFft);
  const fr = new Float64Array(nFft);
  const or = new Float64Array(F), oi = new Float64Array(F);
  const re = new Float32Array(F * T), im = new Float32Array(F * T);
  for (let t = 0; t < T; t++) {
    const base = t * hop;
    for (let i = 0; i < nFft; i++) fr[i] = padded[base + i] * win[i];
    rfft.forward(fr, or, oi);
    // DC and Nyquist are real for real input
    oi[0] = 0;
    if (rfft.even) oi[half] = 0;
    // Snap values near zero to +0
    for (let f = 0; f < F; f++) {
      const rv = or[f], iv = oi[f];
      const idx = f * T + t;
      re[idx] = Math.abs(rv) < 1e-10 ? 0 : rv;
      im[idx] = Math.abs(iv) < 1e-10 ? 0 : iv;
    }
  }
  return { re, im, F, T };
}

// Inverse of stft(): onesided spectrum [F, T] -> waveform of length hop * (T - 1)
function istft(re, im, F, T, nFft, hop) {
  const win = getHann(nFft), rfft = getRealFFT(nFft);
  const size = nFft + hop * (T - 1);
  const out = new Float64Array(size), norm = new Float64Array(size);
  const xr = new Float64Array(F), xi = new Float64Array(F);
  const frame = new Float64Array(nFft);
  for (let t = 0; t < T; t++) {
    for (let f = 0; f < F; f++) {
      const idx = f * T + t;
      xr[f] = re[idx];
      xi[f] = im[idx];
    }
    rfft.inverse(xr, xi, frame);
    const base = t * hop;
    for (let i = 0; i < nFft; i++) {
      const w = win[i];
      out[base + i] += frame[i] * w;
      norm[base + i] += w * w;
    }
  }
  const half = Math.floor(nFft / 2), n = size - 2 * half;
  const wav = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const w = norm[i + half];
    wav[i] = out[i + half] / (w > 1e-11 ? w : 1);
  }
  return wav;
}

// RE-USE (NVIDIA NemotronLabs) speech enhancement on WebGPU.
// Input/output: compressed magnitude and phase spectrograms [F][T] (log1p magnitude, radians).


// ---------------------------------------------------------------- weights

// Parse a .safetensors file into { name: Float32Array }
function parseSafetensors(buf) {
  const view = new DataView(buf);
  const n = Number(view.getBigUint64(0, true));
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n)));
  const out = {};
  for (const [name, info] of Object.entries(header)) {
    if (name === "__metadata__") continue;
    if (info.dtype !== "F32") throw new Error(`${name}: dtype ${info.dtype} not supported`);
    const [s, e] = info.data_offsets;
    out[name] = { data: new Float32Array(buf.slice(8 + n + s, 8 + n + e)), shape: info.shape };
  }
  return out;
}

// torch conv weight [Co][Ci][KT][KF] -> [(kt*KF + kf)*Ci + ci][Co]
function packConv({ data, shape }, transposeKernel = false) {
  let [Co, Ci, KT, KF] = shape;
  const out = new Float32Array(Co * Ci * KT * KF);
  // transposeKernel: a (1, k) kernel applied along T is stored as (k, 1)
  const kt_ = transposeKernel ? KF : KT, kf_ = transposeKernel ? KT : KF;
  for (let co = 0; co < Co; co++)
    for (let ci = 0; ci < Ci; ci++)
      for (let a = 0; a < KT; a++)
        for (let b = 0; b < KF; b++) {
          const kt = transposeKernel ? b : a, kf = transposeKernel ? a : b;
          out[((kt * kf_ + kf) * Ci + ci) * Co + co] = data[((co * Ci + ci) * KT + a) * KF + b];
        }
  return out;
}

// torch linear weight [out][in] -> [in][out]
function packLinear({ data, shape }) {
  const [O, I] = shape;
  const out = new Float32Array(O * I);
  for (let o = 0; o < O; o++) for (let i = 0; i < I; i++) out[i * O + o] = data[o * I + i];
  return out;
}

const cat = (...arrs) => {
  const out = new Float32Array(arrs.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};

// InstanceNorm gamma, beta and PReLU slope of a conv_norm_act block
const normParams = (w, prefix) => cat(w[`${prefix}.1.weight`].data, w[`${prefix}.1.bias`].data, w[`${prefix}.2.weight`].data);

// Pack all layers into the layouts the kernels expect
function packWeights(w) {
  const P = {};
  const enc = "dense_encoder";
  P.enc = {
    // First conv sees (mag, phase, 0, 0): weights padded from 2 to 4 input channels for the vec4 GEMM
    c1: { W: cat(packConv(w[`${enc}.dense_conv_1.0.weight`]), new Float32Array(2 * 64)), b: w[`${enc}.dense_conv_1.0.bias`].data, n: normParams(w, `${enc}.dense_conv_1`) },
    db: [0, 1, 2, 3].map((i) => ({
      W: packConv(w[`${enc}.dense_block.dense_block.${i}.0.weight`]),
      b: w[`${enc}.dense_block.dense_block.${i}.0.bias`].data,
      n: normParams(w, `${enc}.dense_block.dense_block.${i}`),
    })),
    c2: { W: packConv(w[`${enc}.dense_conv_2.0.weight`]), b: w[`${enc}.dense_conv_2.0.bias`].data, n: normParams(w, `${enc}.dense_conv_2`) },
  };

  P.mamba = [];
  for (let i = 0; i < 30; i++) {
    for (const axis of ["time_mamba", "freq_mamba"]) {
      const pre = `TSMamba.${i}.${axis}`;
      const fw = (k) => w[`${pre}.forward_blocks.${k}`];
      const bw = (k) => w[`${pre}.backward_blocks.${k}`];
      // in_proj of both directions side by side: [64][1024]
      const inF = packLinear(fw("in_proj.weight")), inB = packLinear(bw("in_proj.weight"));
      const Win = new Float32Array(64 * 1024);
      for (let k = 0; k < 64; k++) {
        Win.set(inF.subarray(k * 512, k * 512 + 512), k * 1024);
        Win.set(inB.subarray(k * 512, k * 512 + 512), k * 1024 + 512);
      }
      const Wx = cat(packLinear(fw("x_proj.weight")), packLinear(bw("x_proj.weight")));
      // Scan params per direction: A, dt_proj w, dt_proj b, D, conv w; then conv bias of both
      const dirParams = (g) => cat(
        g("A_log").data.map((v) => -Math.exp(v)),
        g("dt_proj.weight").data,
        g("dt_proj.bias").data,
        g("D").data,
        g("conv1d.weight").data,
      );
      const S = cat(dirParams(fw), dirParams(bw), fw("conv1d.bias").data, bw("conv1d.bias").data);
      // output_proj(cat(Wof y_f + x, Wob y_b + x)) = (Wp1 Wof) y_f + (Wp2 Wob) y_b + (Wp1 + Wp2) x + bp
      const Wp = w[`${pre}.output_proj.weight`].data;   // [64][128]
      const Wof = fw("out_proj.weight").data, Wob = bw("out_proj.weight").data;   // [64][256]
      const Wc = new Float32Array(576 * 64);
      for (let n = 0; n < 64; n++) {
        for (let k = 0; k < 256; k++) {
          let sf = 0, sb = 0;
          for (let j = 0; j < 64; j++) {
            sf += Wp[n * 128 + j] * Wof[j * 256 + k];
            sb += Wp[n * 128 + 64 + j] * Wob[j * 256 + k];
          }
          Wc[k * 64 + n] = sf;
          Wc[(256 + k) * 64 + n] = sb;
        }
        for (let k = 0; k < 64; k++) Wc[(512 + k) * 64 + n] = Wp[n * 128 + k] + Wp[n * 128 + 64 + k];
      }
      const ln = cat(w[`${pre}.norm.weight`].data, w[`${pre}.norm.bias`].data);
      P.mamba.push({ Win, Wx, S, Wc, bc: w[`${pre}.output_proj.bias`].data, ln });
    }
  }

  // Both decoders batched: magnitude first, phase second
  const dec = (name) => ({
    db: [0, 1, 2, 3].map((i) => ({
      W: packConv(w[`${name}.dense_block.dense_block.${i}.0.weight`]),
      b: w[`${name}.dense_block.dense_block.${i}.0.bias`].data,
      n: normParams(w, `${name}.dense_block.dense_block.${i}`),
    })),
    up1: { W: packConv(w[`${name}.up_conv1.0.conv.weight`]), b: w[`${name}.up_conv1.0.conv.bias`].data, n: normParams(w, `${name}.up_conv1`) },
    up2: { W: packConv(w[`${name}.up_conv2.0.conv.weight`], true), b: w[`${name}.up_conv2.0.conv.bias`].data, n: normParams(w, `${name}.up_conv2`) },
  });
  const dm = dec("mask_decoder"), dp = dec("phase_decoder");
  const pair = (a, b) => ({ W: cat(a.W, b.W), b: cat(a.b, b.b), n: cat(a.n, b.n), wSize: a.W.length, bSize: a.b.length });
  P.dec = {
    db: [0, 1, 2, 3].map((i) => pair(dm.db[i], dp.db[i])),
    up1: pair(dm.up1, dp.up1),
    up2: pair(dm.up2, dp.up2),
  };
  P.head = cat(
    w["mask_decoder.final_conv.weight"].data, w["mask_decoder.final_conv.bias"].data,
    w["phase_decoder.phase_conv_r.weight"].data, w["phase_decoder.phase_conv_r.bias"].data,
    w["phase_decoder.phase_conv_i.weight"].data, w["phase_decoder.phase_conv_i.bias"].data,
  );
  return P;
}

// ---------------------------------------------------------------- model

const U = GPUBufferUsage;

// Sizes (floats) of the big tensors for one spectrogram, and which of the two arenas each lives in
function tensorSizes(F, T) {
  const Tp = T + 2, Fp = F + 2, Pf = Tp * Fp;
  const Tl = Math.floor((Tp - 1) / 4) + 1, Fl = Math.floor((Fp - 3) / 2) + 1, P = Tl * Fl;
  const P1 = Tl * 2 * Fl, P2 = 4 * Tl * 2 * Fl;
  const sizes = {
    x0: [1, Pf * 4], dfull: [0, Pf * 256], e3: [1, Pf * 64],    // encoder
    xz: [0, P * 1024], y: [1, P * 512],                          // Mamba stack
    ddec: [0, 2 * P * 256], x3dec: [1, 2 * P * 64], u1: [0, 2 * P1 * 64], u2: [1, 2 * P2 * 64],   // decoders
  };
  const arenaSize = [0, 0];
  for (const [a, n] of Object.values(sizes)) arenaSize[a] = Math.max(arenaSize[a], n);
  return { Tp, Fp, Pf, Tl, Fl, P, P1, P2, sizes, arenaSize };
}

// Bytes of the largest single buffer for one spectrogram
const largestBufferBytes = (F, T) => Math.max(...tensorSizes(F, T).arenaSize) * 4;

class ReuseGPU {
  // profile: record GPU time per kernel with timestamp queries (slower, for benchmarking)
  static async create(weightsBuffer, { profile = false } = {}) {
    const { adapter, reason } = await findAdapter();
    if (!adapter) throw new Error(GPU_ERRORS[reason]);
    const features = profile && adapter.features.has("timestamp-query") ? ["timestamp-query"] : [];
    const device = await adapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: {
        maxBufferSize: adapter.limits.maxBufferSize,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxComputeWorkgroupStorageSize: NEEDED_WORKGROUP_STORAGE,
      },
    });
    return new ReuseGPU(device, packWeights(parseSafetensors(weightsBuffer)), features.length > 0);
  }

  constructor(device, P, profile) {
    this.device = device;
    this.profile = profile;
    // Largest buffer this GPU can bind
    this.maxBufferBytes = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    const sources = {
      gemm: K.gemmSource(), gemmInplace: K.gemmSource({ inplace: true }),
      inPartial: K.IN_PARTIAL, inFinal: K.IN_FINAL, inApply: K.IN_APPLY,
      prep: K.PREP, core: K.MAMBA_CORE, head: K.HEAD, copy: K.COPY,
    };
    this.modules = {};
    this.pipes = {};
    for (const [k, code] of Object.entries(sources)) {
      this.modules[k] = device.createShaderModule({ code });
      this.pipes[k] = device.createComputePipeline({ layout: "auto", compute: { module: this.modules[k], entryPoint: "main" } });
    }
    const up = (arr) => {
      const b = device.createBuffer({ size: Math.max(16, arr.byteLength), usage: U.STORAGE | U.COPY_DST });
      device.queue.writeBuffer(b, 0, arr);
      return b;
    };
    const upLayer = (l) => ({ W: up(l.W), b: up(l.b), n: up(l.n), wSize: l.wSize, bSize: l.bSize });
    this.w = {
      enc: { c1: upLayer(P.enc.c1), db: P.enc.db.map(upLayer), c2: upLayer(P.enc.c2) },
      mamba: P.mamba.map((m) => ({ Win: up(m.Win), Wx: up(m.Wx), S: up(m.S), Wc: up(m.Wc), bc: up(m.bc), ln: up(m.ln) })),
      dec: { db: P.dec.db.map(upLayer), up1: upLayer(P.dec.up1), up2: upLayer(P.dec.up2) },
      head: up(P.head),
    };
    this.zeros = up(new Float32Array(1024));
    this.plan_ = null;
  }

  // Buffers and dispatches for one spectrogram size; only the latest size is kept
  plan(F, T) {
    if (this.plan_ && this.plan_.F === F && this.plan_.T === T) return this.plan_;
    this.release();
    const dev = this.device;
    const { Tp, Fp, Pf, Tl, Fl, P, P1, P2, sizes, arenaSize } = tensorSizes(F, T);
    const need = Math.max(...arenaSize) * 4;
    if (need > this.maxBufferBytes) {
      throw new Error(`Audio chunk too large for this GPU (needs ${Math.round(need / 2 ** 20)} MB buffers, limit ${Math.round(this.maxBufferBytes / 2 ** 20)} MB)`);
    }
    const owned = [];
    const buf = (floats) => {
      const b = dev.createBuffer({ size: Math.max(16, floats * 4), usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
      owned.push(b);
      return b;
    };
    // Big tensors live in two arena buffers. A tensor starts at offset 0 of its arena once the one
    // before it there is dead. Every dispatch that reads one big tensor and writes another uses one
    // from each arena (WebGPU tracks read/write conflicts per buffer, not per range).
    const arenas = arenaSize.map((n) => buf(n));
    const B = {
      mag: buf(F * T), pha: buf(F * T), magOut: buf(F * T), phaOut: buf(F * T),
      latA: buf(P * 64), latB: buf(P * 64),
      partial: buf(2 * 1024 * 4 * 64 * 2), stats: buf(2 * 64 * 2),
    };
    for (const [k, [a, n]] of Object.entries(sizes)) B[k] = { buffer: arenas[a], offset: 0, size: n * 4 };
    const steps = [];
    const uniform = (u32s) => {
      const arr = new Uint32Array(Math.ceil(u32s.length / 4) * 4);
      arr.set(u32s);
      const b = dev.createBuffer({ size: arr.byteLength, usage: U.UNIFORM | U.COPY_DST });
      dev.queue.writeBuffer(b, 0, arr);
      owned.push(b);
      return b;
    };
    // null entries are bindings the pipeline does not have
    // Entries are buffers or arena views { buffer, offset, size }
    const bind = (pipeline, buffers) => dev.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((b, i) => b && { binding: i, resource: b instanceof GPUBuffer ? { buffer: b } : b }).filter(Boolean),
    });
    // 1D thread count -> 2D workgroup grid (each dimension is limited to 65535)
    const grid = (threads) => {
      const wgs = Math.ceil(threads / 256);
      const x = Math.min(wgs, 65535);
      return [x, Math.ceil(wgs / x)];
    };
    const add = (label, pipeline, buffers, wg) => steps.push({ label, pipeline, group: bind(pipeline, buffers), wg });

    const gemm = (label, o) => {
      const g = [
        o.M, o.Fout ?? o.M, o.Cin, o.KT ?? 1, o.KF ?? 1, o.Tin ?? 1, o.Fin ?? o.M, o.inStride ?? o.Cin,
        o.inOff ?? 0, o.sT ?? 1, o.sF ?? 1, o.dT ?? 1, o.dF ?? 1, o.pT ?? 0, o.pF ?? 0, o.N,
        o.outStride ?? o.N, o.outOff ?? 0, o.mode ?? 0, o.r ?? 1, o.K2 ?? 0, o.in2Stride ?? 0, 0, o.aBatch ?? 0,
        o.wBatch ?? 0, o.oBatch ?? 0, o.bBatch ?? 0, 0,
      ];
      const inplace = o.A === o.O;
      add(label, inplace ? this.pipes.gemmInplace : this.pipes.gemm,
        [uniform(g), inplace ? null : o.A, o.W, o.bias ?? this.zeros, o.O, o.A2 ?? this.zeros, o.ln ?? this.zeros],
        [Math.ceil(o.M / 128), Math.ceil(o.N / 64), o.batch ?? 1]);
    };
    // InstanceNorm + affine + PReLU in place over Pn positions, 64 channels at stride/off
    const inorm = (label, X, Pn, stride, off, prm, batch = 1, batchStride = 0) => {
      const nWG = Math.min(1024, Math.ceil(Pn / 1024));
      const chunk = Math.ceil(Pn / nWG);
      const [gx, gy] = grid(Pn * 16);
      const u = uniform([Pn, stride, off, chunk, batchStride, nWG, gx, 0]);
      add(`${label}.in`, this.pipes.inPartial, [u, X, B.partial], [nWG, 1, batch]);
      add(`${label}.in`, this.pipes.inFinal, [u, X, B.partial, B.stats], [1, 1, batch]);
      add(`${label}.in`, this.pipes.inApply, [u, X, B.stats, prm], [gx, gy, batch]);
    };
    // DenseBlock: 4 dilated 3x3 convs. Slots in D (stride 256): [x2, x1, x0, input]; layer i reads
    // the last 64*(i+1) channels and writes the slot before them, the last layer writes `out`.
    const denseBlock = (label, D, out, Tn, Fn, layers, batch = 1) => {
      const Pn = Tn * Fn;
      for (let i = 0; i < 4; i++) {
        const last = i === 3;
        gemm(`${label}.conv`, {
          M: Pn, Fout: Fn, Tin: Tn, Fin: Fn, Cin: 64 * (i + 1), inStride: 256, inOff: (3 - i) * 64, KT: 3, KF: 3,
          dT: 2 ** i, pT: 2 ** i, pF: 1, A: D, W: layers[i].W, bias: layers[i].b, N: 64,
          O: last ? out : D, outStride: last ? 64 : 256, outOff: last ? 0 : (2 - i) * 64,
          batch, aBatch: Pn * 256, wBatch: layers[i].wSize ?? 0, bBatch: 64, oBatch: last ? Pn * 64 : Pn * 256,
        });
        inorm(label, last ? out : D, Pn, last ? 64 : 256, last ? 0 : (2 - i) * 64, layers[i].n, batch, last ? Pn * 64 : Pn * 256);
      }
    };

    // Encoder: [T+2][F+2] -> latent [Tl][Fl][64]
    const e = this.w.enc;
    {
      const [gx, gy] = grid(Pf);
      add("enc.prep", this.pipes.prep, [uniform([F, T, gx, 0]), B.mag, B.pha, B.x0], [gx, gy, 1]);
    }
    gemm("enc.conv", { M: Pf, Fout: Fp, Tin: Tp, Fin: Fp, Cin: 4, A: B.x0, W: e.c1.W, bias: e.c1.b, N: 64, O: B.dfull, outStride: 256, outOff: 192 });
    inorm("enc", B.dfull, Pf, 256, 192, e.c1.n);
    denseBlock("enc", B.dfull, B.e3, Tp, Fp, e.db);
    gemm("enc.conv", { M: P, Fout: Fl, Tin: Tp, Fin: Fp, Cin: 64, KF: 3, sT: 4, sF: 2, A: B.e3, W: e.c2.W, bias: e.c2.b, N: 64, O: B.latA });
    inorm("enc", B.latA, P, 64, 0, e.c2.n);
    const marks = { enc: steps.length };

    // 30 x (time Mamba, frequency Mamba). Time axis reads latA -> latB, frequency axis latB -> latA.
    for (let i = 0; i < 60; i++) {
      const m = this.w.mamba[i];
      const time = i % 2 === 0;
      const src = time ? B.latA : B.latB, dst = time ? B.latB : B.latA;
      const L = time ? Tl : Fl, nB = time ? Fl : Tl, bS = time ? 1 : Fl, lS = time ? Fl : 1;
      gemm("mamba.in_proj", { M: P, Cin: 64, A: src, W: m.Win, N: 1024, O: B.xz });
      add("mamba.core", this.pipes.core, [uniform([L, nB, bS, lS, P, 0, 0, 0]), B.xz, m.S, m.Wx, B.y], [2 * nB, 1, 1]);
      gemm("mamba.out", { M: P, Cin: 512, A: B.y, W: m.Wc, bias: m.bc, N: 64, O: dst, mode: 3, K2: 64, A2: src, in2Stride: 64, ln: m.ln });
      if (i === 1) marks.blk0 = steps.length;
    }
    marks.blk29 = steps.length;

    // Decoders, magnitude and phase batched over z
    const d = this.w.dec;
    {
      const [gx, gy] = grid(P * 64);
      add("dec.copy", this.pipes.copy, [uniform([P, 64, 0, 256, 192, P * 256, gx, 0]), B.latA, B.ddec], [gx, gy, 2]);
    }
    denseBlock("dec", B.ddec, B.x3dec, Tl, Fl, d.db, 2);
    gemm("dec.up", {
      M: P, Fout: Fl, Tin: Tl, Fin: Fl, Cin: 64, KF: 3, pF: 1, A: B.x3dec, W: d.up1.W, bias: d.up1.b, N: 128, O: B.u1,
      outStride: 64, mode: 1, r: 2, batch: 2, aBatch: P * 64, wBatch: d.up1.wSize, bBatch: 128, oBatch: P1 * 64,
    });
    inorm("dec", B.u1, P1, 64, 0, d.up1.n, 2, P1 * 64);
    gemm("dec.up", {
      M: P1, Fout: 2 * Fl, Tin: Tl, Fin: 2 * Fl, Cin: 64, KT: 3, pT: 1, A: B.u1, W: d.up2.W, bias: d.up2.b, N: 256, O: B.u2,
      outStride: 64, mode: 2, r: 4, batch: 2, aBatch: P1 * 64, wBatch: d.up2.wSize, bBatch: 256, oBatch: P2 * 64,
    });
    inorm("dec", B.u2, P2, 64, 0, d.up2.n, 2, P2 * 64);
    {
      const [hx, hy] = grid(F * T);
      add("head", this.pipes.head, [uniform([F, T, 2 * Fl, hx, P2 * 64, 0, 0, 0]), B.u2, this.w.head, B.magOut, B.phaOut], [hx, hy, 1]);
    }

    let query = null;
    if (this.profile) {
      query = {
        set: dev.createQuerySet({ type: "timestamp", count: steps.length * 2 }),
        resolve: dev.createBuffer({ size: steps.length * 16, usage: U.QUERY_RESOLVE | U.COPY_SRC }),
        read: dev.createBuffer({ size: steps.length * 16, usage: U.MAP_READ | U.COPY_DST }),
      };
      owned.push(query.set, query.resolve, query.read);
    }
    const read = dev.createBuffer({ size: F * T * 8, usage: U.MAP_READ | U.COPY_DST });
    owned.push(read);
    const bytes = owned.reduce((s, b) => s + (b.size ?? 0), 0);
    this.plan_ = { F, T, Tl, Fl, P, B, steps, marks, query, read, owned, bytes };
    return this.plan_;
  }

  // Throw the first GPU error of the current run, if any
  async checkErrors() {
    const validation = await this.device.popErrorScope();
    const memory = await this.device.popErrorScope();
    if (memory) { this.release(); throw new Error("The GPU ran out of memory"); }
    if (validation) { this.release(); throw new Error(`GPU error: ${validation.message}`); }
  }

  // Free the GPU buffers of the current plan
  release() {
    if (!this.plan_) return;
    for (const b of this.plan_.owned) b.destroy();
    this.plan_ = null;
  }

  // Encode steps [from, to) of a plan into one compute pass (one pass per step when profiling)
  encode(enc, plan, from = 0, to = plan.steps.length) {
    if (plan.query) {
      for (let i = from; i < to; i++) {
        const s = plan.steps[i];
        const pass = enc.beginComputePass({ timestampWrites: { querySet: plan.query.set, beginningOfPassWriteIndex: 2 * i, endOfPassWriteIndex: 2 * i + 1 } });
        pass.setPipeline(s.pipeline);
        pass.setBindGroup(0, s.group);
        pass.dispatchWorkgroups(...s.wg);
        pass.end();
      }
      return;
    }
    const pass = enc.beginComputePass();
    for (let i = from; i < to; i++) {
      const s = plan.steps[i];
      pass.setPipeline(s.pipeline);
      pass.setBindGroup(0, s.group);
      pass.dispatchWorkgroups(...s.wg);
    }
    pass.end();
  }

  // Run the model on one spectrogram. mag, pha: Float32Array [F][T].
  // Returns { mag, pha } [F][T] and, when profiling, GPU milliseconds per kernel label.
  // stopAt ("enc", "blk0", "blk29") stops early so intermediates can be read for testing.
  async run(mag, pha, F, T, { stopAt = null } = {}) {
    const dev = this.device;
    // Collect GPU errors, which WebGPU reports without throwing
    dev.pushErrorScope("out-of-memory");
    dev.pushErrorScope("validation");
    let plan;
    try {
      plan = this.plan(F, T);
    } catch (e) {
      await dev.popErrorScope(); await dev.popErrorScope();
      throw e;
    }
    dev.queue.writeBuffer(plan.B.mag, 0, mag);
    dev.queue.writeBuffer(plan.B.pha, 0, pha);
    const enc = dev.createCommandEncoder();
    const to = stopAt ? plan.marks[stopAt] : plan.steps.length;
    this.encode(enc, plan, 0, to);
    if (!stopAt) {
      enc.copyBufferToBuffer(plan.B.magOut, 0, plan.read, 0, F * T * 4);
      enc.copyBufferToBuffer(plan.B.phaOut, 0, plan.read, F * T * 4, F * T * 4);
    }
    if (plan.query) {
      enc.resolveQuerySet(plan.query.set, 0, to * 2, plan.query.resolve, 0);
      enc.copyBufferToBuffer(plan.query.resolve, 0, plan.query.read, 0, to * 16);
    }
    dev.queue.submit([enc.finish()]);
    let timings = null;
    if (plan.query) {
      await plan.query.read.mapAsync(GPUMapMode.READ, 0, to * 16);
      const ts = new BigInt64Array(plan.query.read.getMappedRange(0, to * 16).slice(0));
      plan.query.read.unmap();
      timings = {};
      for (let i = 0; i < to; i++) {
        const l = plan.steps[i].label;
        timings[l] = (timings[l] ?? 0) + Number(ts[2 * i + 1] - ts[2 * i]) / 1e6;
      }
    }
    if (stopAt) {
      await dev.queue.onSubmittedWorkDone();
      await this.checkErrors();
      return { timings };
    }
    await plan.read.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(plan.read.getMappedRange().slice(0));
    plan.read.unmap();
    await this.checkErrors();
    // Output that is all zeros or not a number means the GPU work did not run
    let finite = true, nonzero = false;
    for (let i = 0; i < F * T; i++) {
      const v = out[i];
      if (!Number.isFinite(v)) { finite = false; break; }
      if (v !== 0) nonzero = true;
    }
    if (!finite || !nonzero) throw new Error(`The GPU returned ${finite ? "empty" : "invalid"} output`);
    return { mag: out.subarray(0, F * T), pha: out.subarray(F * T), timings };
  }

  // Read back a buffer of the current plan (for testing)
  async readBuffer(buffer, floats) {
    const rb = this.device.createBuffer({ size: floats * 4, usage: U.MAP_READ | U.COPY_DST });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(buffer, 0, rb, 0, floats * 4);
    this.device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(rb.getMappedRange().slice(0));
    rb.destroy();
    return out;
  }
}

// Waveform in, enhanced waveform out: STFT -> RE-USE on WebGPU -> iSTFT.


// One pass over a waveform. Returns the enhanced waveform and time spent per stage (ms).
async function enhanceSegment(model, wav, sr) {
  const t = { stft: 0, model: 0, istft: 0 };
  let t0 = performance.now();
  const { nFft, hop } = stftParams(sr);
  const { re, im, F, T } = stft(wav, nFft, hop);
  const mag = new Float32Array(F * T), pha = new Float32Array(F * T);
  for (let i = 0; i < F * T; i++) {
    mag[i] = Math.log1p(Math.hypot(re[i], im[i]));
    pha[i] = Math.atan2(im[i], re[i]);
  }
  t.stft = performance.now() - t0;

  t0 = performance.now();
  const out = await model.run(mag, pha, F, T);
  t.model = performance.now() - t0;

  t0 = performance.now();
  // Silence frames where most bins come out as zero
  const amp = new Float32Array(F * T);
  for (let i = 0; i < F * T; i++) amp[i] = Math.expm1(Math.max(out.mag[i], 0));
  for (let tt = 0; tt < T; tt++) {
    let zeros = 0;
    for (let f = 0; f < F; f++) if (amp[f * T + tt] === 0) zeros++;
    if (zeros / F > 0.5) for (let f = 0; f < F; f++) amp[f * T + tt] = 0;
  }
  const outRe = new Float32Array(F * T), outIm = new Float32Array(F * T);
  for (let i = 0; i < F * T; i++) {
    outRe[i] = amp[i] * Math.cos(out.pha[i]);
    outIm[i] = amp[i] * Math.sin(out.pha[i]);
  }
  const res = istft(outRe, outIm, F, T, nFft, hop);
  const result = new Float32Array(wav.length).fill(1e-8);
  result.set(res.subarray(0, Math.min(res.length, wav.length)));
  t.istft = performance.now() - t0;
  return { wav: result, t };
}

// Longest chunk (seconds, up to max) whose largest GPU buffer fits this device, or 0
function fitChunkSeconds(model, sr, max = 4) {
  const { nFft, hop } = stftParams(sr);
  const F = nFft / 2 + 1;
  // Single pass covers up to 1.25 chunks, so that length has to fit too
  const fits = (s) => largestBufferBytes(F, Math.floor((1.25 * s * sr) / hop) + 1) <= model.maxBufferBytes;
  if (fits(max)) return max;
  let lo = 0, hi = max;
  for (let i = 0; i < 20; i++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
  return lo;
}

// Long files in chunks with a short linear crossfade between neighbours. GPU memory grows with
// chunk length (about 280 MB per second at 44.1 kHz), so chunks keep it bounded.
async function enhance(model, wav, sr, { chunkSeconds = 4, overlapSeconds = 0.5, onProgress = null } = {}) {
  // Shorter chunks on GPUs with a small buffer limit
  chunkSeconds = Math.min(chunkSeconds, fitChunkSeconds(model, sr, chunkSeconds));
  if (chunkSeconds < 1) {
    throw new Error(`This device's GPU is too limited (largest buffer ${Math.round(model.maxBufferBytes / 2 ** 20)} MB)`);
  }
  overlapSeconds = Math.min(overlapSeconds, chunkSeconds / 4);
  const size = Math.floor(chunkSeconds * sr);
  if (wav.length <= size * 1.25) {
    const r = await enhanceSegment(model, wav, sr);
    onProgress?.(1);
    return r;
  }
  const fade = Math.floor(overlapSeconds * sr);
  const step = size - fade;
  const count = Math.ceil((wav.length - fade) / step);
  const out = new Float32Array(wav.length);
  const t = { stft: 0, model: 0, istft: 0 };
  for (let i = 0; i < count; i++) {
    // Last chunk is aligned to the end so every chunk has the same length (one GPU plan)
    const start = Math.min(i * step, wav.length - size);
    const seg = await enhanceSegment(model, wav.subarray(start, start + size), sr);
    for (const k in t) t[k] += seg.t[k];
    const prevEnd = i === 0 ? 0 : Math.min((i - 1) * step, wav.length - size) + size;
    for (let j = 0; j < size; j++) {
      const n = start + j;
      // Ramp in over the region the previous chunk also covers
      const w = n < prevEnd ? Math.min(1, (n - start) / Math.max(1, prevEnd - start)) : 1;
      out[n] = out[n] * (1 - w) + seg.wav[j] * w;
    }
    onProgress?.((i + 1) / count);
  }
  return { wav: out, t };
}
