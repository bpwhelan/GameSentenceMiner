fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
        && std::env::var("CARGO_CFG_TARGET_POINTER_WIDTH").as_deref() == Ok("64")
    {
        cc::Build::new()
            .cpp(true)
            .std("c++20")
            .flag("/EHsc")
            .file("src/session/windows_gpu.cpp")
            .include("vendor/nv-codec-headers")
            .compile("gsm_gpu_replay");
        for library in ["d3d11", "dxgi", "d3dcompiler", "windowsapp"] {
            println!("cargo:rustc-link-lib={library}");
        }
    }
    println!("cargo:rerun-if-changed=src/session/windows_gpu.cpp");
    println!("cargo:rerun-if-changed=../gsm-ocr-frame/src/gray_shader.h");
    println!("cargo:rerun-if-changed=vendor/nv-codec-headers/nvEncodeAPI.h");
}
