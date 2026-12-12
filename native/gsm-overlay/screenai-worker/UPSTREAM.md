# GSM ScreenAI worker for Windows, Linux and macOS

The Swift sources in [MacPopup](https://github.com/AuroraWright/MacPopup/tree/790cf3a9907e17f7b04c0cf92f64bb73e03ae8b1/Sources/ScreenAI)
are by AuroraWright and contributors, GPL-3.0. The local MacPopup directory
includes that project's license, production ScreenAI implementation and tables,
OCRLineCache/LineCache.swift, the ScreenAI selector from OCREngines/OCRLanguage.swift
and the layout routines from OCREngines/OCRLayout.swift. Modified for GSM on
2026-12-07. The installed license is LICENSE.MacPopup.

## Platform changes

- Lite.h and Lite.swift use the TFLite C exports in the existing ScreenAI
  component on Windows and Linux x64. On macOS the Intel and Apple Silicon
  builds link [TensorFlow's universal C library](https://github.com/tensorflow/flutter-tflite/tree/85fb92ecea445b1949da35b35b92b0792c29ddba/macos)
  in the app's Frameworks directory. Its Apache license is LICENSE.TensorFlowLite.
  UnixLite.h mirrors the XNNPACK options for the two tested library versions.
  The models are identical on all four targets.
  One invocation covers the detector pyramid. The script recognizers
  use independent pooled interpreters with XNNPACK, original uint8 tensors and
  direct top-five selection. No Core ML conversion is required.
- GSM supplies grayscale pixels, original model paths, and the selected language.
  The engine keeps automatic recognition when no preferred script was detected.
  The original line cache, CTC and language models, bidirectional and Indic
  processing, curved and vertical text paths and OCR-mode layout filters run here.
- The MacPopup OCR layout uses original symbol boxes, fills gaps and orders
  paragraphs before GSM receives lines. Same-row labels use the adjacent-row
  thickness tolerance. Three tightly spaced Japanese dot labels occupying
  one cell share one ellipsis and lookup box. GSM owns its configured furigana
  and language filters.
  Apple capture code, model conversion and MacPopup's diagnostic-only stage dumps
  (including graph sorting and EstimateLines) are outside this runtime.
- The worker protocol and lifecycle were informed by the
  [Kimochi worker](https://github.com/hamstu/kimochi/tree/dcd4a0032253ee4d6085bb854b4bd23a22f87fbf/screenai)
  by hamstu and contributors (GPL-3.0). GSM uses its own framed grayscale
  protocol and returns VisualAnnotation protobufs. The child can exit
  independently of the desktop.

## Model data

The metadata describes the 2024 Q4 graphs tested with ScreenAI 153.6 on
Windows and 140.20 on Linux. No
Chrome binaries, weights or captured images are bundled. The Rust host checks
every graph against metadata/sha256.txt before starting the worker. Output
signature names and quantization come from the original graph outputs in
tensor order. Language ID reads the original TFLite buffers at the offsets
in langid.json. See the benchmark notes for regeneration and verification.
Swift runtime notices accompany the worker.
