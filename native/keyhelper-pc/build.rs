//! Windows: the manifest that gives the pairing window today's controls and sharp text on a scaled display.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        embed_manifest::embed_manifest(embed_manifest::new_manifest("Agetor.KeyHelper")).expect("the manifest could not be embedded");
    }
}
