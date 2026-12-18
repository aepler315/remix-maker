# onnxruntime-web 1.31.1

From npm `onnxruntime-web@1.31.1` (github.com/microsoft/onnxruntime, `js/web`), `dist/` files copied unmodified. Used by `src/speech/align/runtime.js` (the transcript forced aligner) through relative URLs; nothing under `src/` imports the npm package.

| File | Loaded when | SHA-256 |
| --- | --- | --- |
| `ort.webgpu.min.mjs` | WebGPU available | 329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379 |
| `ort-wasm-simd-threaded.asyncify.mjs` | with the WebGPU bundle | 59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302 |
| `ort-wasm-simd-threaded.asyncify.wasm` | with the WebGPU bundle | ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec |
| `ort.wasm.min.mjs` | no WebGPU (CPU only) | c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234 |
| `ort-wasm-simd-threaded.mjs` | with the WASM bundle | 30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3 |
| `ort-wasm-simd-threaded.wasm` | with the WASM bundle | 4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d |

The site has no COOP/COEP, so the "threaded" builds run with `numThreads = 1` (no SharedArrayBuffer); they are the only builds the package ships.

**Licence: MIT** (`LICENSE`, from the onnxruntime repository at tag v1.31.1). The WebAssembly binaries include third-party code listed in `ThirdPartyNotices.txt` (same tag).

The model weights are not vendored: they download from Hugging Face at run time (see `src/speech/align/models.js`) and are cached in the browser's Cache Storage. For Node tests and `tools/eval-align.mjs` they live in the gitignored `models/` folder.
