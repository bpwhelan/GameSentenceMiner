fn main() {
    println!("cargo:rustc-check-cfg=cfg(wgc_gray_shader)");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        cc::Build::new()
            .cpp(true)
            .std("c++20")
            .flag("/EHsc")
            .file("src/wgc/gray.cpp")
            .compile("gsm_wgc_gray");
        println!("cargo:rustc-cfg=wgc_gray_shader");
        println!("cargo:rustc-link-lib=d3dcompiler");
        println!("cargo:rustc-link-lib=windowsapp");
    }
    println!("cargo:rerun-if-changed=src/wgc/gray.cpp");
    println!("cargo:rerun-if-changed=../gsm-ocr-frame/src/gray_shader.h");
}
