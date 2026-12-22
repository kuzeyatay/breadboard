/// Best-effort native diagnostics. The desktop can close stderr before the
/// last service or worker has shut down. A disconnected log must not panic
/// while a process owner is settling an exit or holding a store lock.
#[macro_export]
macro_rules! runtime_log {
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr().lock(), $($arg)*);
    }};
}

mod admission;
mod admission_governor;
mod auth;
mod completion_proof;
mod control_views;
mod garden_vectors;
mod generation_guard;
mod input_uploads;
mod managed_setup_guard;
mod paths;
mod process_owner;
mod registry;
pub mod runtime_fault;
mod schedule_store;
mod service_environment;
mod service_leases;
mod service_process;
mod service_store;
mod state_machine;
mod store;
mod storage_maintenance;
mod storage_compaction;
pub mod recall_storage;
pub use storage_compaction::{compact_storage, recover_storage_swaps, CompactionReport};
pub use storage_maintenance::StorageMaintenanceReport;
mod system_commit;
#[cfg(test)]
mod test_manifests;
mod worker_launch;

pub use admission::{
    AdmissionDecision, AdmissionDenial, AdmissionPolicy, AdmissionRequest, RegisteredJobAdmission,
    RuntimeLoad, SystemCommit, ADMISSION_RESERVE_FLOOR_MB,
};
pub use admission_governor::AdmissionGovernor;
pub use auth::{AuthenticationError, ControlPlaneAuthority, RuntimeSchedulerAuthority};
pub use completion_proof::{
    CompletionProofError, WorkerCompletionProof, MAX_DURABLE_WORKER_RESULT_BYTES,
};
pub use control_views::{runtime_job_events_response, runtime_job_response};
pub use garden_vectors::write_garden_vectors;
pub use generation_guard::{
    CurrentGenerationMembership, GenerationGuardError, PriorGenerationDrained,
    RuntimeGenerationGuard, RuntimeGenerationScope,
};
pub use input_uploads::{
    RuntimeJobInputUploadLease, SealedRuntimeJobInputUpload, JOB_INPUT_UPLOAD_TTL_MS,
    MAX_JOB_INPUT_CLEANUP_BATCH, MAX_OWNED_JOB_CHECKPOINT_BYTES, MAX_OWNED_JOB_RESULT_BYTES,
    MAX_UNCLEANED_JOB_INPUT_BYTES_GLOBAL, MAX_UNCLEANED_JOB_INPUT_BYTES_PER_OWNER,
    MAX_UNCLEANED_JOB_INPUT_UPLOADS_GLOBAL, MAX_UNCLEANED_JOB_INPUT_UPLOADS_PER_OWNER,
};
pub use paths::{
    JobInputBlobStaging, PathError, ResolvedTrustedPath, RuntimePaths, SealedJobInputBlob,
    TrustedDirectoryPin, TrustedFilePin, TrustedLaunchDirectory,
};
pub use process_owner::{
    AuthoritativeProcessOwner, OwnedWorkerEvent, ProcessExitClassification, ProcessOwnerError,
    ProcessOwnerEvent, ProcessOwnerLimits, ProcessOwnerPurpose, ProcessOwnerTerminal,
    ProcessStopOutcome, ProcessSupervisorFailure, ProcessSystemCommitGuardEvidence,
    ProcessSystemCommitGuardTerminationReason, ProcessTreeAccounting, ProcessTreeExit,
    ProcessTreeResidency, RunningProcessOwner, ServiceLaunchRequest, WorkerLaunchRequest,
    WorkerProtocolFault, MAX_BUFFERED_PROCESS_OWNER_EVENTS, MAX_PROCESS_OWNER_GRACEFUL_SHUTDOWN,
    MAX_PROCESS_OWNER_PROTOCOL_LINE_BYTES, MIN_PROCESS_OWNER_GRACEFUL_SHUTDOWN,
    RESOURCE_EXHAUSTED_PROCESS_EXIT_CODE,
};
pub use registry::{Registry, RegistryError};
pub use schedule_store::{
    RuntimeReconcileTrigger, RuntimeScheduleDesiredState, RuntimeScheduleKind,
    RuntimeScheduleOccurrence, RuntimeScheduleRegistration, RuntimeScheduleSnapshot,
};
pub use service_environment::{
    DashboardControlEnvironment, ServiceAuxiliaryEndpoint, ServiceEndpointMap,
    TrustedOsEnvironment, TrustedOsEnvironmentCaptureError, TrustedServiceEnvironment,
    TrustedServiceEnvironmentError, TrustedServiceEnvironmentProfile, TrustedServiceEnvironmentSet,
    TrustedWorkerEnvironment, TrustedWorkerEnvironmentSet,
};
pub use service_leases::{
    BeginServiceAcquireOutcome, IdleStopDeadline, ReleaseServiceLeaseOutcome, ServiceLeaseAction,
    ServiceLeaseActivation, ServiceLeaseClaim, ServiceLeaseClaimState, ServiceLeaseEffects,
    ServiceLeaseError, ServiceLeaseLimits, ServiceLeaseMachine, ServiceLeaseRegistration,
    ServiceLeaseReleaseDisposition, ServiceLeaseReleaseReason, ServiceLeaseResolution,
    ServiceLeaseSnapshot, ServiceStopCause, ServiceTreeExitConfirmation,
};
pub use service_process::ServiceReadinessPendingReason;
pub use service_store::{
    DurableServiceAcquireResult, DurableServiceAdmissionProfile,
    DurableServiceIntentTransitionError, DurableServiceLaunchTransitionError,
    DurableServiceLeaseClaim, DurableServiceOutboxClaim, DurableServiceRegistration,
    DurableServiceRestartSchedule, DurableServiceRestartStatus, DurableServiceSnapshot,
    DurableServiceStartResult, DurableServiceStoreError, DurableWorkerServiceAcquireResult,
    RetainedServiceAuthorityPhase, RetainedServiceReadinessProgress, RetainedServiceStopProgress,
    ServiceIntentAckDisposition, SERVICE_RESOURCE_RECHECK_MS,
};
pub use state_machine::{can_transition, validate_transition, StateTransitionError};
pub use store::{
    AuthenticatedJobContext, CancelJobByIdempotencyOutcome, CheckpointRecord,
    IdempotencyCancellationQuotaScope, InputUploadQuotaScope, JobAdmissionResult, JobEventRecord,
    JobEventReplaySnapshot, JobRecord, JobStore, PriorGenerationJobsReconciled,
    QueuedAdmissionCandidate, ServiceLaunchRetentionDisposition, StoreError, WorkerClaimOutcome,
    WorkerCompletionIntent, WorkerDispatchCandidate, WorkerDispatchClaim, WorkerDispatchSnapshot,
    WorkerServiceDependencyAdmission, WorkerServiceDependencyFailure,
    WorkerServiceDependencyFailureDisposition,
    WorkerStoreTransitionError, JOB_IDEMPOTENCY_CANCELLATION_TTL_MS, MAX_DISPATCH_CANDIDATES,
    MAX_IDEMPOTENCY_CANCELLATIONS_GLOBAL, MAX_IDEMPOTENCY_CANCELLATIONS_PER_OWNER,
    MAX_IDEMPOTENCY_CANCELLATION_CLEANUP_BATCH,
};
pub use system_commit::{read_system_commit, SystemCommitReadError, SystemCommitSnapshot};
pub use worker_launch::{
    ClaimedWorkerProcess, ResidentWorkerProcess, WorkerLaunchNotCreated,
    WorkerLaunchNotCreatedCleanup, WorkerLaunchOutcome, WorkerLaunchUncertain,
    WorkerProcessTransitionError, WorkerResidencyAuthority, WorkerTreeExitAuthority,
};
