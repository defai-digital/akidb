fn main() {
    #[cfg(feature = "interfaces")]
    {
        println!("cargo:rerun-if-changed=proto/snapshot.proto");
        let mut prost = tonic_prost_build::Config::new();
        prost.protoc_executable(protoc_bin_vendored::protoc_bin_path().expect("bundled protoc"));
        tonic_prost_build::configure()
            .compile_with_config(prost, &["proto/snapshot.proto"], &["proto"])
            .expect("valid snapshot service contract");
    }
}
