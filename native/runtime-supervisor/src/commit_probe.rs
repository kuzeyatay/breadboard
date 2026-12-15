//! Optional shortcut for healthy live guard ticks. Read the system partition's
//! current page counts without collecting unrelated process statistics.
//! GetPerformanceInfo remains authoritative for all policy changes, pressure,
//! new extrema, telemetry and any ambiguous observation.
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use windows_sys::Win32::Foundation::{BOOL, HANDLE};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Memory::{
    MemoryPartitionInfo, WIN32_MEMORY_PARTITION_INFORMATION,
    WIN32_MEMORY_PARTITION_INFORMATION_CLASS,
};
use windows_sys::Win32::System::SystemInformation::{
    GetSystemInfo, GlobalMemoryStatusEx, MEMORYSTATUSEX, SYSTEM_INFO,
};

use crate::{
    system_commit_bytes_from_pages, SystemCommitGuardEvidence,
    SYSTEM_COMMIT_DERIVED_RESERVE_MAX_BYTES, SYSTEM_COMMIT_DYNAMIC_BURST_TRIGGER_PERCENT,
};

// WinSDK memoryapi.h. Resolve this newer API at runtime so older Windows
// versions can still load the helper and run the original guard unchanged.
type QueryPartitionInformation = unsafe extern "system" fn(
    HANDLE,
    WIN32_MEMORY_PARTITION_INFORMATION_CLASS,
    *mut c_void,
    u32,
) -> BOOL;

pub(crate) struct Probe {
    query: QueryPartitionInformation,
    page_bytes: u64,
}

impl Probe {
    pub(crate) fn start() -> Option<Self> {
        // SAFETY: kernelbase is already loaded for the life of this process.
        // No module is loaded from the working directory or a search path.
        let module = unsafe { GetModuleHandleW(windows_sys::w!("kernelbase.dll")) };
        if module.is_null() {
            return None;
        }
        let symbol =
            unsafe { GetProcAddress(module, windows_sys::s!("QueryPartitionInformation")) }?;
        // SAFETY: the signature matches QueryPartitionInformation in the WinSDK.
        let query = unsafe { std::mem::transmute::<_, QueryPartitionInformation>(symbol) };
        let mut info: SYSTEM_INFO = unsafe { zeroed() };
        unsafe { GetSystemInfo(&mut info) };
        info.dwPageSize.is_power_of_two().then_some(Self {
            query,
            page_bytes: info.dwPageSize.into(),
        })
    }

    fn read(&self) -> Option<(u64, u64)> {
        // MEMORY_SYSTEM_PARTITION_HANDLE is a pseudo-handle, never closed.
        // The SDK requires -1 for both selectors to sum all nodes/channels.
        let mut info: WIN32_MEMORY_PARTITION_INFORMATION = unsafe { zeroed() };
        info.NumaNode = u32::MAX;
        info.Channel = u32::MAX;
        // SAFETY: writable SDK buffer of exactly the supplied size. The
        // kernel only reads the selectors and fills the remaining fields.
        let ok = unsafe {
            (self.query)(
                -2isize as HANDLE,
                MemoryPartitionInfo,
                std::ptr::addr_of_mut!(info).cast(),
                size_of::<WIN32_MEMORY_PARTITION_INFORMATION>() as u32,
            )
        };
        if ok == 0 || info.PartitionId != 0 || info.NumberOfNumaNodes == 0 {
            return None;
        }
        let sample =
            system_commit_bytes_from_pages(info.CommittedPages, info.CommitLimit, self.page_bytes)?;
        // These process-visible values may be lower than the system totals.
        // Use them only to reject a disagreement, never as the guard reading.
        let mut bounds: MEMORYSTATUSEX = unsafe { zeroed() };
        bounds.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
        if unsafe { GlobalMemoryStatusEx(&mut bounds) } == 0 {
            return None;
        }
        corroborate(sample, bounds.ullTotalPageFile, bounds.ullAvailPageFile)
    }

    pub(crate) fn unchanged(
        &self,
        guard: &SystemCommitGuardEvidence,
        job_commit: u64,
    ) -> Option<(u64, u64)> {
        unchanged(guard, job_commit, self.read()?)
    }
}

fn corroborate(sample: (u64, u64), limit: u64, free: u64) -> Option<(u64, u64)> {
    (sample.1 == limit && sample.1.checked_sub(sample.0)? == free).then_some(sample)
}

fn unchanged(
    guard: &SystemCommitGuardEvidence,
    job_commit: u64,
    (committed, limit): (u64, u64),
) -> Option<(u64, u64)> {
    let configured = guard.configured_hard_limit_bytes;
    let protected = guard
        .maximum_observed_effective_reserve_bytes
        .max(SYSTEM_COMMIT_DERIVED_RESERVE_MAX_BYTES)
        .checked_add(guard.guard_band_bytes)?;
    let free = limit.checked_sub(committed)?;
    let trigger = configured.saturating_mul(SYSTEM_COMMIT_DYNAMIC_BURST_TRIGGER_PERCENT) / 100;
    // The full configured limit must fit even under the largest possible
    // reserve. A new low, a change in system capacity, any rebalancing or
    // possible burst always receives a full reading.
    (committed > 0
        && limit == guard.launch_system_commit_limit_bytes
        && free >= guard.minimum_observed_free_commit_bytes
        && free > protected.checked_add(configured)?
        && job_commit < trigger
        && guard.effective_hard_limit_bytes == configured)
        .then_some((committed, limit))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        live_job_limit_action, should_request_dynamic_commit_burst, EnvironmentProfile,
        LiveJobLimitAction, SystemCommitGuardAction, SystemCommitGuardConfig, MEBIBYTE_BYTES,
    };

    const GIB: u64 = 1024 * MEBIBYTE_BYTES;
    const LIMIT: u64 = 40 * GIB;
    const HARD: u64 = GIB;

    fn healthy_guard(core_service: bool) -> SystemCommitGuardEvidence {
        SystemCommitGuardEvidence::at_launch(
            SystemCommitGuardConfig {
                core_service,
                trusted_reserve_bytes: GIB,
                expected_commit_bytes: HARD / 4,
            },
            HARD,
            LIMIT - 10 * GIB,
            LIMIT,
        )
    }

    #[test]
    fn unavailable_or_inconsistent_readings_require_full_observation() {
        unsafe extern "system" fn unavailable(
            _: HANDLE,
            _: WIN32_MEMORY_PARTITION_INFORMATION_CLASS,
            _: *mut c_void,
            _: u32,
        ) -> BOOL {
            0
        }
        let probe = Probe {
            query: unavailable,
            page_bytes: 4096,
        };
        assert_eq!(probe.unchanged(&healthy_guard(false), 0), None);
        assert_eq!(corroborate((40, 100), 100, 60), Some((40, 100)));
        assert_eq!(corroborate((40, 100), 100, 59), None);
        assert_eq!(corroborate((40, 100), 80, 60), None);
        assert_eq!(corroborate((101, 100), 100, 0), None);
    }

    #[test]
    fn pressure_new_extrema_and_rebalancing_require_full_observation() {
        let mut guard = healthy_guard(false);
        let healthy = (LIMIT - 10 * GIB, LIMIT);
        let trigger = HARD * SYSTEM_COMMIT_DYNAMIC_BURST_TRIGGER_PERCENT / 100;
        assert_eq!(unchanged(&guard, trigger - 1, healthy), Some(healthy));
        assert_eq!(unchanged(&guard, trigger, healthy), None);
        assert_eq!(unchanged(&guard, 0, (0, LIMIT)), None);
        assert_eq!(unchanged(&guard, 0, (healthy.0 + 1, LIMIT)), None);
        assert_eq!(unchanged(&guard, 0, (healthy.0, LIMIT + 1)), None);
        guard.minimum_observed_free_commit_bytes = 0;
        let protected = SYSTEM_COMMIT_DERIVED_RESERVE_MAX_BYTES + guard.guard_band_bytes;
        assert_eq!(
            unchanged(&guard, 0, (LIMIT - protected - HARD, LIMIT)),
            None
        );
        guard.effective_hard_limit_bytes -= 1;
        assert_eq!(unchanged(&guard, 0, healthy), None);
        guard.effective_hard_limit_bytes = HARD;
        guard.maximum_observed_effective_reserve_bytes = 9 * GIB;
        assert_eq!(unchanged(&guard, 0, healthy), None);
        guard.maximum_observed_effective_reserve_bytes = u64::MAX;
        assert_eq!(unchanged(&guard, 0, healthy), None);
    }

    #[test]
    fn every_accepted_sample_preserves_guard_evidence_and_policy() {
        for core in [false, true] {
            let mut guard = healthy_guard(core);
            guard.minimum_observed_free_commit_bytes = GIB;
            let mut accepted = 0;
            for free in (0..=40).map(|gib| gib * GIB) {
                for job in (0..=100).map(|percent| percent * HARD / 100) {
                    let Some((commit, limit)) = unchanged(&guard, job, (LIMIT - free, LIMIT))
                    else {
                        continue;
                    };
                    accepted += 1;
                    let mut observed = guard;
                    assert_eq!(
                        observed.observe_live(EnvironmentProfile::Worker, commit, limit),
                        SystemCommitGuardAction::Continue
                    );
                    assert_eq!(observed, guard);
                    let reserve = guard.maximum_observed_effective_reserve_bytes;
                    let band = guard.guard_band_bytes;
                    assert!(!should_request_dynamic_commit_burst(
                        HARD, HARD, job, free, reserve, band
                    ));
                    assert_eq!(
                        live_job_limit_action(
                            HARD,
                            HARD,
                            job,
                            free,
                            reserve,
                            band,
                            false,
                            guard.core_floor_bytes(free, job)
                        ),
                        LiveJobLimitAction::Keep
                    );
                }
            }
            assert!(accepted > 0);
        }
    }
}
