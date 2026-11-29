//! Shipped manifests plus the GBrain sync worker and service, which were
//! removed from the product on 2026-11-28. Several dependency-admission tests
//! use them as a real worker-to-service dependency, so they are kept here as
//! test-only data instead of in the shipped manifests.

use breadboard_runtime_protocol::{
    parse_service_manifest, parse_worker_manifest, ServiceManifest, WorkerManifest,
};

const FIXTURE: &str = include_str!("testdata/gbrain-manifest-fixture.json");

fn with_fixture(shipped: &[u8], key: &str) -> Vec<u8> {
    let mut manifest: serde_json::Value = serde_json::from_slice(shipped).unwrap();
    let fixture: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
    let extra = fixture[key].as_array().unwrap().clone();
    manifest[key].as_array_mut().unwrap().extend(extra);
    serde_json::to_vec(&manifest).unwrap()
}

pub(crate) fn workers_with_gbrain() -> WorkerManifest {
    parse_worker_manifest(&with_fixture(
        include_bytes!("../../../desktop/runtime-v2/manifests/workers.json"),
        "workers",
    ))
    .unwrap()
}

pub(crate) fn services_with_gbrain() -> ServiceManifest {
    parse_service_manifest(&with_fixture(
        include_bytes!("../../../desktop/runtime-v2/manifests/services.json"),
        "services",
    ))
    .unwrap()
}
