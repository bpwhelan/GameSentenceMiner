# GSM ScreenAI Rust worker for Windows, Linux and macOS

The ScreenAI OCR pipeline in this crate is ported to Rust from the Swift
implementation in [MacPopup](https://github.com/AuroraWright/MacPopup/tree/790cf3a9907e17f7b04c0cf92f64bb73e03ae8b1/Sources/ScreenAI)
by AuroraWright and contributors (GPL-3.0). The installed license is
`LICENSE.MacPopup`.

## Architecture and platform loading

- One pure-Rust binary (`gsm-screenai` / `gsm-screenai.exe`) runs on Windows x64,
  Linux x64, and macOS (Intel and Apple Silicon) with no Swift toolchain or
  Swift runtime libraries required.
- On Windows and Linux x64, `src/lite.rs` dynamically loads the TFLite C exports
  from the user's existing Chrome ScreenAI component (`chrome_screen_ai.dll` /
  `libchromescreenai.so`). On macOS, it dynamically loads
  [TensorFlow's universal C library](https://github.com/tensorflow/flutter-tflite/tree/85fb92ecea445b1949da35b35b92b0792c29ddba/macos)
  (`libtensorflowlite_c.dylib`) bundled in the app's `Frameworks` directory
  (Apache 2.0, `LICENSE.TensorFlowLite`).
- The models are identical across all four targets. One invocation covers the
  detector pyramid; script recognizers use independent pooled interpreters with
  XNNPACK (capped at up to 4 threads per interpreter on matched TFLite ABIs:
  2.22.0 / 2.23.0 on Windows and Linux, 2.11.0 on macOS), original uint8
  tensors, and direct top-five selection.
- GSM supplies grayscale pixels, original model paths, and the selected language.
  The line cache, CTC + language-model decoding, bidirectional and Indic
  processing, curved and vertical text paths, and OCR-mode layout filters run
  inside this worker.
- The worker protocol and lifecycle were informed by the
  [Kimochi worker](https://github.com/hamstu/kimochi/tree/dcd4a0032253ee4d6085bb854b4bd23a22f87fbf/screenai)
  by hamstu and contributors (GPL-3.0). GSM uses its own framed grayscale
  protocol (`GSA1`) and returns `VisualAnnotation` protobufs. The child process
  can exit independently of the desktop app to release memory when idle.

## Model data

The metadata describes the 2024 Q4 graphs tested with ScreenAI 153.6 on Windows
and 140.20 on Linux. No Chrome binaries, weights, or captured images are
bundled. The Rust host checks every graph against `metadata/sha256.txt` before
starting the worker.
