Derived from [altunenes/re-use-rs](https://github.com/altunenes/re-use-rs) 0.4.0
(commit 88638f3e137848a50d6aca6906530ed2b2b72acc, MIT OR Apache-2.0). Changes:

- Kept only the offline CPU model; removed the real-time model, GPU backend and WAV file code.
- Weights load from bytes; C-ABI exports and a progress callback were added (`lib.rs`).
- Accelerate/matrixmultiply replaced with a small WASM SIMD GEMM (`gemm.rs`).
- WASM SIMD version of the Mamba scan, with a base-2 `exp` approximation.
- `mul_add` replaced: on WASM it compiles to a slow libm call.
- Mamba sequences run four at a time, and convolutions write straight to their output, to cut memory.
