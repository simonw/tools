'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT_PATH = path.join(__dirname, '../lib/speech-cleanup/re-use-webgpu.js');
const REUSE_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];

function loadWebGpuWorkerScript() {
  const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
  const context = vm.createContext({
    GPUBufferUsage: {},
    GPUMapMode: {},
    performance,
    Math,
    Float32Array,
    Float64Array,
    Uint32Array,
    Uint8Array,
    Int16Array,
    BigInt64Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    Map,
    Set,
  });
  vm.runInContext(source, context, { filename: 're-use-webgpu.js' });
  const exports = vm.runInContext(
    '({ ReuseGPU, enhanceSegment, enhance, stft, istft, stftParams, hann, fft2, Bluestein, ComplexFFT, RealFFT })',
    context,
  );
  return { source, context: exports };
}

function makeSignal(len, seed) {
  const x = new Float32Array(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17; s >>>= 0;
    s ^= s << 5; s >>>= 0;
    const noise = ((s >>> 0) / 4294967296 - 0.5) * 0.3;
    x[i] = 0.45 * Math.sin(0.037 * i) + 0.25 * Math.cos(0.191 * i + 0.3) + noise;
  }
  return x;
}

function naiveComplexDft(xr, xi, sign = -1) {
  const n = xr.length;
  const outR = new Float64Array(n);
  const outI = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    let sr = 0, si = 0;
    const base = (sign * 2 * Math.PI * k) / n;
    for (let j = 0; j < n; j++) {
      const ang = base * j;
      const c = Math.cos(ang), s = Math.sin(ang);
      sr += xr[j] * c - xi[j] * s;
      si += xr[j] * s + xi[j] * c;
    }
    outR[k] = sr;
    outI[k] = si;
  }
  return { re: outR, im: outI };
}

function naiveRealDft(x) {
  const n = x.length;
  const F = Math.floor(n / 2) + 1;
  const outR = new Float64Array(F);
  const outI = new Float64Array(F);
  for (let k = 0; k < F; k++) {
    let sr = 0, si = 0;
    const base = (-2 * Math.PI * k) / n;
    for (let j = 0; j < n; j++) {
      const ang = base * j;
      sr += x[j] * Math.cos(ang);
      si += x[j] * Math.sin(ang);
    }
    outR[k] = sr;
    outI[k] = (k === 0 || (n % 2 === 0 && k === F - 1)) ? 0 : si;
  }
  return { re: outR, im: outI };
}

function naiveStft(x, nFft, hop) {
  const half = Math.floor(nFft / 2);
  const N = x.length;
  const padded = new Float64Array(N + nFft);
  for (let i = 0; i < padded.length; i++) {
    let j = i - half;
    if (j < 0) j = -j;
    if (j >= N) j = 2 * (N - 1) - j;
    padded[i] = x[j];
  }
  const T = 1 + Math.floor(N / hop);
  const F = half + 1;
  const win = new Float64Array(nFft);
  for (let i = 0; i < nFft; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nFft);
  const frame = new Float64Array(nFft);
  const re = new Float32Array(F * T);
  const im = new Float32Array(F * T);
  for (let t = 0; t < T; t++) {
    for (let i = 0; i < nFft; i++) frame[i] = padded[t * hop + i] * win[i];
    const d = naiveRealDft(frame);
    for (let f = 0; f < F; f++) {
      re[f * T + t] = Math.abs(d.re[f]) < 1e-10 ? 0 : d.re[f];
      im[f * T + t] = Math.abs(d.im[f]) < 1e-10 ? 0 : d.im[f];
    }
  }
  return { re, im, F, T };
}

const { source: scriptSource, context: ctx } = loadWebGpuWorkerScript();

test('classic Web Worker script syntax and global entry points', () => {
  assert.equal(/^\s*(?:import|export)\b/m.test(scriptSource), false, 'classic worker script must not contain import/export');
  for (const name of [
    'ReuseGPU', 'enhanceSegment', 'enhance', 'stft', 'istft',
    'stftParams', 'hann', 'fft2', 'Bluestein', 'ComplexFFT', 'RealFFT',
  ]) {
    assert.equal(typeof ctx[name], 'function', `expected global ${name}`);
  }
});

test('fft2 forward and inverse match direct O(N^2) DFT', () => {
  for (const n of [2, 4, 8, 16, 64]) {
    const xr = new Float64Array(n);
    const xi = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      xr[i] = Math.sin(0.31 * i + 0.1) + 0.25 * Math.cos(1.13 * i);
      xi[i] = Math.cos(0.47 * i - 0.2) - 0.15 * Math.sin(0.89 * i);
    }
    const ref = naiveComplexDft(xr, xi, -1);
    const fr = xr.slice(), fi = xi.slice();
    ctx.fft2(fr, fi, -1);
    for (let k = 0; k < n; k++) {
      assert.ok(Math.abs(fr[k] - ref.re[k]) < 1e-11, `fft2 fwd re n=${n} k=${k}`);
      assert.ok(Math.abs(fi[k] - ref.im[k]) < 1e-11, `fft2 fwd im n=${n} k=${k}`);
    }
    ctx.fft2(fr, fi, 1);
    for (let k = 0; k < n; k++) {
      assert.ok(Math.abs(fr[k] / n - xr[k]) < 1e-11, `fft2 inv re n=${n} k=${k}`);
      assert.ok(Math.abs(fi[k] / n - xi[k]) < 1e-11, `fft2 inv im n=${n} k=${k}`);
    }
  }
});

test('ComplexFFT matches direct O(N^2) DFT across all radices (m=1 and m>1) and Bluestein fallbacks', () => {
  // Covers n=1, pure/repeated radices 2,3,4,5,7 (both m=1 and m>1), mixed smooth, primes, and composite non-7-smooth
  const sizes = [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 20, 21, 23, 25, 26, 28, 33, 49, 64, 105];
  for (const n of sizes) {
    const xr = new Float64Array(n);
    const xi = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      xr[i] = Math.sin(0.41 * i + 0.2) + 0.3 * Math.cos(1.37 * i);
      xi[i] = Math.cos(0.53 * i - 0.4) - 0.2 * Math.sin(0.97 * i);
    }
    const ref = naiveComplexDft(xr, xi, -1);
    const fft = new ctx.ComplexFFT(n);

    // Out-of-place
    const outR = new Float64Array(n), outI = new Float64Array(n);
    const xrCopy = xr.slice(), xiCopy = xi.slice();
    fft.forward(xr, xi, outR, outI);
    for (let k = 0; k < n; k++) {
      assert.equal(xr[k], xrCopy[k], `out-of-place must not mutate xr (n=${n})`);
      assert.equal(xi[k], xiCopy[k], `out-of-place must not mutate xi (n=${n})`);
      assert.ok(Math.abs(outR[k] - ref.re[k]) < 1e-11, `ComplexFFT oop re n=${n} k=${k}`);
      assert.ok(Math.abs(outI[k] - ref.im[k]) < 1e-11, `ComplexFFT oop im n=${n} k=${k}`);
    }

    // In-place
    const ipR = xr.slice(), ipI = xi.slice();
    fft.forward(ipR, ipI, ipR, ipI);
    for (let k = 0; k < n; k++) {
      assert.ok(Math.abs(ipR[k] - ref.re[k]) < 1e-11, `ComplexFFT ip re n=${n} k=${k}`);
      assert.ok(Math.abs(ipI[k] - ref.im[k]) < 1e-11, `ComplexFFT ip im n=${n} k=${k}`);
    }
  }
});

test('RealFFT forward and inverse match direct DFT for even, odd, and prime-factor sizes', () => {
  // Even smooth (even H & odd H), non-7-smooth even (22=2*11, 46=2*23), and odd sizes (9, 13, 15)
  const sizes = [2, 4, 6, 9, 10, 13, 14, 15, 22, 30, 46, 70, 98];
  for (const n of sizes) {
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = Math.sin(0.29 * i + 0.5) - 0.35 * Math.cos(1.17 * i);
    }
    const ref = naiveRealDft(x);
    const F = Math.floor(n / 2) + 1;
    const rfft = new ctx.RealFFT(n);
    const outR = new Float64Array(F), outI = new Float64Array(F);
    rfft.forward(x, outR, outI);
    for (let k = 0; k < F; k++) {
      assert.ok(Math.abs(outR[k] - ref.re[k]) < 1e-11, `RealFFT fwd re n=${n} k=${k}`);
      assert.ok(Math.abs(outI[k] - ref.im[k]) < 1e-11, `RealFFT fwd im n=${n} k=${k}`);
    }
    assert.equal(outI[0], 0, `DC imag must be 0 (n=${n})`);
    if (n % 2 === 0) assert.equal(outI[F - 1], 0, `Nyquist imag must be 0 (n=${n})`);

    const rec = new Float64Array(n);
    // Inject non-zero junk into DC/Nyquist imag to confirm inverse ignores them
    const inI = outI.slice();
    inI[0] = 99.5;
    if (n % 2 === 0) inI[F - 1] = -42.25;
    rfft.inverse(outR, inI, rec);
    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(rec[i] - x[i]) < 1e-11, `RealFFT inv n=${n} i=${i}`);
    }
  }
});

for (const sr of REUSE_RATES) {
  test(`STFT/iSTFT matches direct O(N^2) DFT and roundtrips at ${sr} Hz`, () => {
    const { nFft, hop } = ctx.stftParams(sr);
    const wav = makeSignal(hop * 8 + Math.floor(hop / 2), 0x51a70000 ^ sr);

    // Direct Float64 RealFFT accuracy on a single windowed frame
    const win = ctx.hann(nFft);
    const frame = new Float64Array(nFft);
    for (let i = 0; i < nFft; i++) frame[i] = wav[i % wav.length] * win[i];
    const dftRef = naiveRealDft(frame);
    const rfft = new ctx.RealFFT(nFft);
    const fR = new Float64Array(nFft / 2 + 1), fI = new Float64Array(nFft / 2 + 1);
    rfft.forward(frame, fR, fI);
    let maxF64Err = 0;
    for (let k = 0; k < fR.length; k++) {
      maxF64Err = Math.max(maxF64Err, Math.abs(fR[k] - dftRef.re[k]), Math.abs(fI[k] - dftRef.im[k]));
    }
    assert.ok(maxF64Err < 1e-11, `RealFFT f64 err ${maxF64Err} >= 1e-11 at ${sr} Hz`);

    // Full STFT vs direct O(N^2) STFT in Float32
    const got = ctx.stft(wav, nFft, hop);
    const ref = naiveStft(wav, nFft, hop);
    assert.equal(got.F, ref.F);
    assert.equal(got.T, ref.T);
    assert.ok(got.re instanceof Float32Array);
    assert.ok(got.im instanceof Float32Array);

    let maxF32Err = 0;
    for (let i = 0; i < got.re.length; i++) {
      maxF32Err = Math.max(maxF32Err, Math.abs(got.re[i] - ref.re[i]), Math.abs(got.im[i] - ref.im[i]));
    }
    assert.ok(maxF32Err < 1e-5, `STFT f32 err ${maxF32Err} >= 1e-5 at ${sr} Hz`);

    // DC & Nyquist imaginary bins strictly +0
    for (let t = 0; t < got.T; t++) {
      assert.ok(Object.is(got.im[t], 0), `DC imag must be +0 at sr=${sr} t=${t}`);
      assert.ok(Object.is(got.im[(got.F - 1) * got.T + t], 0), `Nyquist imag must be +0 at sr=${sr} t=${t}`);
    }

    // Roundtrip STFT -> iSTFT
    const rec = ctx.istft(got.re, got.im, got.F, got.T, nFft, hop);
    assert.ok(rec instanceof Float32Array);
    assert.equal(rec.length, hop * (got.T - 1));
    let maxRtErr = 0;
    const cmpLen = Math.min(wav.length, rec.length);
    for (let i = 0; i < cmpLen; i++) {
      maxRtErr = Math.max(maxRtErr, Math.abs(rec[i] - wav[i]));
    }
    assert.ok(maxRtErr < 1e-6, `STFT->iSTFT roundtrip err ${maxRtErr} >= 1e-6 at ${sr} Hz`);
  });
}

test('STFT/iSTFT non-7-smooth fallback sizes (nFft=22, 46) and odd nFft=15', () => {
  for (const [nFft, hop] of [[22, 4], [46, 8], [15, 4]]) {
    const wav = makeSignal(nFft * 3 + 3, 0x7700 + nFft);
    const got = ctx.stft(wav, nFft, hop);
    const ref = naiveStft(wav, nFft, hop);
    for (let i = 0; i < got.re.length; i++) {
      assert.ok(Math.abs(got.re[i] - ref.re[i]) < 1e-5, `fallback STFT re nFft=${nFft}`);
      assert.ok(Math.abs(got.im[i] - ref.im[i]) < 1e-5, `fallback STFT im nFft=${nFft}`);
    }
    const rec = ctx.istft(got.re, got.im, got.F, got.T, nFft, hop);
    const cmpLen = Math.min(wav.length, rec.length);
    for (let i = 0; i < cmpLen; i++) {
      assert.ok(Math.abs(rec[i] - wav[i]) < 1e-5, `fallback roundtrip nFft=${nFft} i=${i}`);
    }
  }
});

test('edge cases: silence (+0 snap), impulse, short clip, non-aliasing, cache bounds, hann isolation', () => {
  // Silence: all +0, never -0
  const silent = new Float32Array(640);
  const s = ctx.stft(silent, 320, 40);
  for (let i = 0; i < s.re.length; i++) {
    assert.ok(Object.is(s.re[i], 0), 'silence re must be +0');
    assert.ok(Object.is(s.im[i], 0), 'silence im must be +0');
  }
  const sRec = ctx.istft(s.re, s.im, s.F, s.T, 320, 40);
  for (let i = 0; i < sRec.length; i++) {
    assert.equal(sRec[i], 0, 'silence istft must be 0');
  }

  // Sub-1e-10 spectral magnitudes snap to exact +0 (both real and imaginary)
  const tiny = makeSignal(640, 123);
  for (let i = 0; i < tiny.length; i++) tiny[i] *= 1e-13;
  const stTiny = ctx.stft(tiny, 320, 40);
  for (let i = 0; i < stTiny.re.length; i++) {
    assert.ok(Object.is(stTiny.re[i], 0), 'tiny signal re must snap to +0');
    assert.ok(Object.is(stTiny.im[i], 0), 'tiny signal im must snap to +0');
  }

  // Impulse response
  const imp = new Float32Array(400);
  imp[0] = 1.0;
  imp[137] = -0.75;
  const si = ctx.stft(imp, 320, 40);
  const impRef = naiveStft(imp, 320, 40);
  for (let i = 0; i < si.re.length; i++) {
    assert.ok(Math.abs(si.re[i] - impRef.re[i]) < 1e-5);
    assert.ok(Math.abs(si.im[i] - impRef.im[i]) < 1e-5);
  }
  const impRec = ctx.istft(si.re, si.im, si.F, si.T, 320, 40);
  for (let i = 0; i < impRec.length; i++) {
    assert.ok(Math.abs(impRec[i] - imp[i]) < 1e-6);
  }

  // Short clip
  const shortClip = makeSignal(180, 42);
  const ss = ctx.stft(shortClip, 320, 40);
  const ssRec = ctx.istft(ss.re, ss.im, ss.F, ss.T, 320, 40);
  for (let i = 0; i < ssRec.length; i++) {
    assert.ok(Math.abs(ssRec[i] - shortClip[i]) < 1e-6);
  }

  // Repeated cached calls return independent buffers (no aliasing)
  const a = ctx.stft(imp, 320, 40);
  const aRe0 = a.re[0];
  a.re.fill(12345);
  a.im.fill(-9999);
  const b = ctx.stft(imp, 320, 40);
  assert.notEqual(a.re, b.re);
  assert.notEqual(a.im, b.im);
  assert.equal(b.re[0], aRe0);

  // External hann() mutation must not corrupt cached stft() window
  const extHann = ctx.hann(320);
  extHann.fill(0);
  const c = ctx.stft(imp, 320, 40);
  assert.equal(c.re[0], aRe0);

  // Cache eviction (> 16 distinct sizes) stays accurate
  for (let k = 0; k < 20; k++) {
    const nFft = 16 + k * 2;
    const hop = 4;
    const x = makeSignal(nFft * 2, 1000 + k);
    const out = ctx.stft(x, nFft, hop);
    const rec = ctx.istft(out.re, out.im, out.F, out.T, nFft, hop);
    for (let i = 0; i < Math.min(x.length, rec.length); i++) {
      assert.ok(Math.abs(rec[i] - x[i]) < 1e-5, `eviction test nFft=${nFft} i=${i}`);
    }
  }
});
