fn main() {
    // MORETIME_STORE=huawei builds the AppGallery version: HUAWEI IAP and a
    // 7-day trial instead of Google Play's purchase and 15 days
    // (src/licensing.rs). The Gradle files read the same variable.
    println!("cargo::rustc-check-cfg=cfg(huawei)");
    println!("cargo:rerun-if-env-changed=MORETIME_STORE");
    if std::env::var("MORETIME_STORE").as_deref() == Ok("huawei") {
        println!("cargo:rustc-cfg=huawei");
    }
    tauri_build::build()
}
