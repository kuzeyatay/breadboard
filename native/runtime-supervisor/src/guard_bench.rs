//! Aggregate wall times only in an explicitly instrumented test build.
use serde::Serialize;
use std::io::Write;
use std::time::Instant;

#[derive(Default, Serialize)]
pub(crate) struct Timing {
    count: u64,
    total_ns: u128,
    max_ns: u128,
}

impl Timing {
    pub(crate) fn record(&mut self, start: Instant) {
        let ns = start.elapsed().as_nanos();
        self.count += 1;
        self.total_ns += ns;
        self.max_ns = self.max_ns.max(ns);
    }
}

#[derive(Default, Serialize)]
pub(crate) struct Profile {
    pub(crate) wait: Timing,
    pub(crate) job: Timing,
    pub(crate) full: Timing,
    pub(crate) fast: Timing,
    pub(crate) telemetry: Timing,
}

impl Profile {
    pub(crate) fn report(&self) {
        // Keep the controller's stdout protocol unchanged. No target data.
        let _ = writeln!(std::io::stderr(), "{}", serde_json::json!(self));
    }
}
