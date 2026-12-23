; Load before Tauri emits plugin data. The installer hook runs too late to
; change the solid LZMA dictionary used for the bundled desktop and readers.
SetCompressor /SOLID lzma
SetCompressorDictSize 64
