# Build the ARM64 offline recognizers and the normal GSM Remote APK on Windows.
param([string]$Ndk, [string]$Sdk = "$env:LOCALAPPDATA\Android\Sdk")
$ErrorActionPreference = 'Stop'
if (!$Ndk) { $Ndk = Join-Path $Sdk 'ndk\29.0.14206865' }
$toolchain = Join-Path $Ndk 'toolchains\llvm\prebuilt\windows-x86_64'
$env:ANDROID_HOME = $Sdk
$env:CC_aarch64_linux_android = "$toolchain\bin\aarch64-linux-android29-clang.cmd"
$env:CXX_aarch64_linux_android = "$toolchain\bin\aarch64-linux-android29-clang++.cmd"
$env:AR_aarch64_linux_android = "$toolchain\bin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "$toolchain\bin\clang.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = '-Clink-arg=--target=aarch64-linux-android29 -Clink-arg=-Wl,-z,max-page-size=16384'
Push-Location "$PSScriptRoot\..\.."
try {
    cargo build --locked -p gsm-android-ocr --target aarch64-linux-android --release
    if ($LASTEXITCODE) { throw 'ARM64 OCR build failed' }
    $target = (cargo metadata --no-deps --format-version 1 | ConvertFrom-Json).target_directory
    $jni = "$PSScriptRoot\app\build\generated\lite\jniLibs\arm64-v8a"
    New-Item -ItemType Directory -Force $jni | Out-Null
    Copy-Item "$target\aarch64-linux-android\release\libgsm_android_ocr.so" $jni
    Copy-Item "$toolchain\sysroot\usr\lib\aarch64-linux-android\libc++_shared.so" $jni
    & "$PSScriptRoot\gradlew.bat" -p $PSScriptRoot :app:assembleDebug '-PgsmDebugApkDir='
    if ($LASTEXITCODE) { throw 'Android APK build failed' }
} finally { Pop-Location }
