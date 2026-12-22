use crate::control::{RuntimeServiceControl, RuntimeServiceControlError};
use crate::runtime_diagnostics::{controller_error, ControllerOperation};
use crate::shutdown::{AdmissionOpenError, ShutdownCoordinator};
use breadboard_runtime_core::recall_storage::{prepare_new_recall_database, RecallStorage};
use breadboard_runtime_core::{
    AdmissionGovernor, AuthenticatedJobContext, CurrentGenerationMembership,
    DashboardControlEnvironment, DurableServiceAcquireResult, DurableServiceAdmissionProfile,
    DurableServiceLeaseClaim, DurableServiceOutboxClaim, DurableServiceRegistration,
    DurableServiceRestartSchedule, DurableServiceRestartStatus, DurableServiceSnapshot,
    DurableServiceStartResult, DurableServiceStoreError, DurableWorkerServiceAcquireResult,
    JobRecord, JobStore, PathError, ProcessExitClassification, ProcessOwnerError,
    ProcessOwnerEvent, ProcessOwnerTerminal, Registry, RegistryError,
    RetainedServiceAuthorityPhase, RetainedServiceReadinessProgress, RetainedServiceStopProgress,
    RuntimePaths, RuntimeReconcileTrigger, RuntimeScheduleDesiredState, RuntimeScheduleKind,
    RuntimeScheduleOccurrence, RuntimeScheduleRegistration, RuntimeScheduleSnapshot,
    RuntimeSchedulerAuthority, ServiceAuxiliaryEndpoint, ServiceEndpointMap, ServiceLaunchRequest,
    ServiceLaunchRetentionDisposition, ServiceLeaseAction, ServiceLeaseClaimState,
    ServiceLeaseError, ServiceLeaseReleaseDisposition, ServiceLeaseReleaseReason, StoreError,
    TrustedDirectoryPin, TrustedOsEnvironment, TrustedOsEnvironmentCaptureError,
    TrustedServiceEnvironmentError, TrustedServiceEnvironmentSet, TrustedWorkerEnvironmentSet,
    WorkerServiceDependencyAdmission, MAX_PROCESS_OWNER_GRACEFUL_SHUTDOWN, SERVICE_RESOURCE_RECHECK_MS,
};
use breadboard_runtime_protocol::{
    JobState, JobSubmissionPayload, RestartPolicy, RuntimeDesiredState, RuntimeGatewayId,
    RuntimeGatewayReconcileResponse, RuntimeGatewayServiceState, RuntimeMode,
    RuntimeRecallReconcileRequest, RuntimeRecallReconcileResponse,
    RuntimeRecallReconcileServiceState, RuntimeRecallStatusResponse, RuntimeScheduleControlState,
    RuntimeScheduleReconcileResponse, RuntimeScheduleStatusResponse,
    RuntimeServiceLeaseAcquireResponse, RuntimeServiceLeaseContractResponse,
    RuntimeServiceLeaseReleaseResponse, RuntimeServiceRetryResponse, RuntimeServiceState,
    RuntimeServiceStatus, ServiceInstallProbeAuthority, ServiceStartupPolicy,
    TrustedServiceEnvironmentSource, MAX_CONCURRENCY, MAX_JSON_SAFE_INTEGER, MAX_MANIFEST_ENTRIES,
    MAX_RECALL_LOG_LINES, MAX_RECALL_LOG_TAIL_BYTES, MAX_TIMEOUT_MS,
    RUNTIME_CONTROL_PROTOCOL_VERSION, SERVICE_LEASE_RESPONSE_GRACE_MS,
    SERVICE_LEASE_SETTLEMENT_GRACE_MS,
};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;

const COMMAND_CAPACITY: usize = 16;
const CONTROL_RESPONSE_TIMEOUT: Duration = Duration::from_secs(4 * 60);
const CONTROLLER_TICK: Duration = Duration::from_millis(100);
const SERVICE_TIMER_INTERVAL: Duration = Duration::from_secs(1);
const OUTBOX_CLAIM_TTL_MS: u64 = 30_000;
const MAX_INTENTS_PER_TICK: usize = MAX_MANIFEST_ENTRIES;
const MAX_HELD_LEASES: usize = MAX_MANIFEST_ENTRIES * MAX_CONCURRENCY as usize;
const MAX_PENDING_SERVICE_ACQUIRES: usize = MAX_MANIFEST_ENTRIES;
const MAX_SERVICE_ACQUIRE_RECHECKS_PER_TICK: usize = 32;
const MAX_RELEASE_TOMBSTONES: usize = 256;
const RELEASE_TOMBSTONE_TTL_MS: u64 = 10 * 60 * 1000;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(60);
const FORCE_STOP_PADDING: Duration = Duration::from_secs(2);
const LEASE_ID_RANDOM_BYTES: usize = 16;
const MAX_IDENTITY_ATTEMPTS: usize = 8;
const MAX_SCHEDULE_ACTIONS_PER_TICK: usize = 8;
const MAX_BACKGROUND_RESULT_BYTES: usize = 128 * 1024;
const STARTUP_GATEWAY_RECONCILE_DELAY_MS: u64 = 8_000;

type AcquireReply = Result<RuntimeServiceLeaseAcquireResponse, RuntimeServiceControlError>;
type WorkerDependencyAcquireReply =
    Result<RuntimeServiceLeaseAcquireResponse, WorkerServiceDependencyAcquireError>;
type ReleaseReply = Result<RuntimeServiceLeaseReleaseResponse, RuntimeServiceControlError>;
type RetryReply = Result<RuntimeServiceRetryResponse, RuntimeServiceControlError>;
type GatewayReconcileReply = Result<RuntimeGatewayReconcileResponse, RuntimeServiceControlError>;
type ScheduleReconcileReply = Result<RuntimeScheduleReconcileResponse, RuntimeServiceControlError>;
type ScheduleStatusReply = Result<RuntimeScheduleStatusResponse, RuntimeServiceControlError>;
type RecallReconcileReply = Result<RuntimeRecallReconcileResponse, RuntimeServiceControlError>;
type RecallStatusReply = Result<RuntimeRecallStatusResponse, RuntimeServiceControlError>;
type ServiceKey = (String, u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ServiceAcquireTimeouts {
    pending: Duration,
    idle_pending: Duration,
    response: Duration,
}

fn service_acquire_timeouts(startup_ms: u64, graceful_stop_ms: u64) -> ServiceAcquireTimeouts {
    let pending = Duration::from_millis(startup_ms + SERVICE_LEASE_SETTLEMENT_GRACE_MS);
    let idle_pending = pending
        .saturating_add(Duration::from_millis(graceful_stop_ms).min(MAX_PROCESS_OWNER_GRACEFUL_SHUTDOWN))
        .saturating_add(FORCE_STOP_PADDING);
    ServiceAcquireTimeouts {
        pending,
        idle_pending,
        response: idle_pending.saturating_add(Duration::from_millis(SERVICE_LEASE_RESPONSE_GRACE_MS)),
    }
}

#[derive(Debug, Error)]
pub(crate) enum ServiceEngineError {
    #[error("allocating private service loopback endpoints failed: {0}")]
    EndpointAllocation(#[source] io::Error),
    #[error(transparent)]
    OsEnvironment(#[from] TrustedOsEnvironmentCaptureError),
    #[error(transparent)]
    Environment(#[from] TrustedServiceEnvironmentError),
    #[error(transparent)]
    Registry(#[from] RegistryError),
    #[error(transparent)]
    Store(#[from] DurableServiceStoreError),
    #[error(transparent)]
    JobStore(#[from] StoreError),
    #[error(transparent)]
    Path(#[from] PathError),
    #[error("generating a private service lease identity failed")]
    IdentityGeneration,
    #[error("required service {0} did not become ready")]
    RequiredServiceUnavailable(String),
    #[error("service bootstrap exceeded its bounded readiness deadline")]
    BootstrapTimeout,
    #[error("starting the service-controller thread failed: {0}")]
    ControllerThread(#[source] io::Error),
    #[error("the service controller stopped before accepting its authority handoff")]
    ControllerHandoff,
    #[error("the service controller violated a lifecycle invariant: {0}")]
    Invariant(&'static str),
    #[error("the service controller failed: {0}")]
    Controller(String),
}

/// Cloneable, internal-only command capability handed directly from the
/// prepared service engine to the finite-worker dispatcher. It is not part of
/// either HTTP control authority and accepts only service IDs already selected
/// by the trusted Registry.
#[derive(Clone)]
pub(crate) struct WorkerServiceDependencyControl {
    commands: SyncSender<ControllerCommand>,
    service_acquire_timeouts: Arc<BTreeMap<String, ServiceAcquireTimeouts>>,
    shutdown_released_leases: Arc<AtomicBool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WorkerServiceDependencyLease {
    lease_id: String,
    service_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkerServiceDependencyAcquireError {
    OwnerLost,
    Control(RuntimeServiceControlError),
}

impl WorkerServiceDependencyLease {
    pub(crate) fn service_id(&self) -> &str {
        &self.service_id
    }
}

impl WorkerServiceDependencyControl {
    /// There can be more worker lanes than queue slots. Full returns the
    /// original unsent command, so wait with that exact request. Never send
    /// again after the controller accepts it, even if a reply is slow.
    fn enqueue(&self, mut command: ControllerCommand, deadline: Instant) -> Result<(), RuntimeServiceControlError> {
        while !self.shutdown_released_leases.load(Ordering::Acquire) {
            match self.commands.try_send(command) {
                Ok(()) => return Ok(()),
                Err(TrySendError::Disconnected(_)) => break,
                Err(TrySendError::Full(unsent)) => command = unsent,
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            thread::sleep(remaining.min(Duration::from_millis(25)));
        }
        Err(RuntimeServiceControlError::Unavailable)
    }

    pub(crate) fn acquire(
        &self,
        dependency: WorkerServiceDependencyAdmission,
        worker_instance_id: &str,
    ) -> Result<WorkerServiceDependencyLease, WorkerServiceDependencyAcquireError> {
        let service_id = dependency.service_id();
        let response_timeout = self
            .service_acquire_timeouts
            .get(service_id)
            .ok_or(WorkerServiceDependencyAcquireError::Control(
                RuntimeServiceControlError::NotFound,
            ))?
            .response;
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let deadline = Instant::now() + response_timeout;
        self.enqueue(
            ControllerCommand::AcquireWorkerDependency {
                dependency,
                worker_instance_id: worker_instance_id.to_owned(),
                reply: reply_tx,
            },
            deadline.min(Instant::now() + Duration::from_secs(5)),
        ).map_err(WorkerServiceDependencyAcquireError::Control)?;
        let acquired = reply_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|_| {
            WorkerServiceDependencyAcquireError::Control(RuntimeServiceControlError::Unavailable)
        })??;
        Ok(WorkerServiceDependencyLease {
            lease_id: acquired.lease_id,
            service_id: acquired.service_id,
        })
    }

    pub(crate) fn release(
        &self,
        lease: WorkerServiceDependencyLease,
    ) -> Result<(), RuntimeServiceControlError> {
        // Shutdown stops receiving commands and releases every pending/active
        // lease in one transaction. A shutdown request alone is not proof of
        // release. Only the successful commit below makes a late release a no-op.
        let released = || self.shutdown_released_leases.load(Ordering::Acquire);
        if released() {
            return Ok(());
        }
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let started = Instant::now();
        if self.enqueue(
            ControllerCommand::ReleaseWorkerDependency {
                lease_id: lease.lease_id,
                reply: reply_tx,
            },
            started + CONTROL_RESPONSE_TIMEOUT,
        ).is_ok()
        {
            loop {
                let remaining = CONTROL_RESPONSE_TIMEOUT.saturating_sub(started.elapsed());
                match reply_rx.recv_timeout(remaining.min(Duration::from_millis(250))) {
                    Ok(result) => return finish_worker_dependency_release(result),
                    Err(mpsc::RecvTimeoutError::Timeout) if !remaining.is_zero() && !released() => {}
                    Err(_) => break,
                }
            }
        }
        if released() { Ok(()) } else { Err(RuntimeServiceControlError::Unavailable) }
    }
}

fn finish_worker_dependency_release(
    result: ReleaseReply,
) -> Result<(), RuntimeServiceControlError> {
    match result {
        Ok(_) | Err(RuntimeServiceControlError::NotFound) => Ok(()),
        Err(error) => Err(error),
    }
}

/// Host-facing concrete engine state. The controller thread is the sole owner
/// of timers, durable lease claims, outbox execution, and service scheduling.
/// HTTP handlers can only submit bounded commands and await a bounded reply.
pub(crate) struct ServiceEngine {
    dashboard_url: String,
    statuses: Arc<RwLock<Vec<RuntimeServiceStatus>>>,
    required_startup_services: BTreeSet<String>,
    commands: SyncSender<ControllerCommand>,
    shutdown_released_leases: Arc<AtomicBool>,
    service_acquire_timeouts: Arc<BTreeMap<String, ServiceAcquireTimeouts>>,
    controller: Mutex<Option<JoinHandle<Result<(), String>>>>,
    worker_environments: Mutex<Option<TrustedWorkerEnvironmentSet>>,
    ready_published: Arc<AtomicBool>,
    shutdown: Arc<ShutdownCoordinator>,
}

impl ServiceEngine {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn prepare(
        mode: RuntimeMode,
        registry: &Registry,
        store: &Arc<JobStore>,
        paths: &RuntimePaths,
        config_root: &TrustedDirectoryPin,
        generation: CurrentGenerationMembership,
        dashboard_control: DashboardControlEnvironment,
        shutdown: Arc<ShutdownCoordinator>,
    ) -> Result<Self, ServiceEngineError> {
        let (endpoints, endpoint_reservations) = allocate_service_endpoints()?;
        let dashboard_url = format!(
            "http://127.0.0.1:{}",
            endpoints.port_for(TrustedServiceEnvironmentSource::Dashboard)
        );
        let os_environment = TrustedOsEnvironment::capture_electron_gated()?;
        let environments = TrustedServiceEnvironmentSet::load(
            mode,
            paths,
            config_root,
            &endpoints,
            dashboard_control,
            os_environment,
        )?;
        let worker_environments = TrustedWorkerEnvironmentSet::from_service_environments(
            mode,
            &environments,
            paths,
            os_environment,
        );
        let statuses = Arc::new(RwLock::new(Vec::new()));
        let ready_published = Arc::new(AtomicBool::new(false));
        let required_startup_services = required_startup_service_ids(registry)?;
        let service_acquire_timeouts = Arc::new(service_acquire_timeout_map(registry)?);
        let mut controller = ServiceController::new(
            mode,
            registry.clone(),
            Arc::clone(store),
            paths.clone(),
            generation,
            endpoints,
            endpoint_reservations,
            environments,
            required_startup_services.clone(),
            Arc::clone(&statuses),
            Arc::clone(&ready_published),
            Arc::clone(&shutdown),
        )?;
        if let Err(error) = controller.bootstrap() {
            shutdown.request_shutdown();
            let _ = controller.shutdown_bounded();
            return Err(error);
        }

        let (command_tx, command_rx) = mpsc::sync_channel(COMMAND_CAPACITY);
        let shutdown_released_leases = Arc::clone(&controller.shutdown_released_leases);
        // The controller itself is handed over only after the OS thread exists.
        // A thread-creation failure therefore leaves the full controller here,
        // where its already-started process trees can still be drained.
        let (handoff_tx, handoff_rx) = mpsc::sync_channel::<ServiceController>(0);
        let handle = match thread::Builder::new()
            .name("breadboard-service-controller".into())
            .spawn(move || {
                let mut controller = handoff_rx
                    .recv()
                    .map_err(|_| "service-controller authority handoff failed".to_owned())?;
                let run = catch_unwind(AssertUnwindSafe(|| controller.run(command_rx)));
                // This is the thread's process-authority finally boundary. A
                // panic must close the host admission/listener gate just like
                // an ordinary controller error, and the retained controller
                // still gets one bounded drain attempt before the thread exits.
                // A successful run can only return after `shutdown_bounded`
                // proved every tree exited, so replaying that durable shutdown
                // here would mutate and drive already-terminal generations a
                // second time.
                controller.shutdown.request_shutdown();
                let cleanup = controller_cleanup_after_run(&run, || controller.shutdown_bounded());
                finish_controller_thread(run, cleanup)
            }) {
            Ok(handle) => handle,
            Err(error) => {
                shutdown.request_shutdown();
                let _ = controller.shutdown_bounded();
                return Err(ServiceEngineError::ControllerThread(error));
            }
        };
        if let Err(error) = handoff_tx.send(controller) {
            let mut controller = error.0;
            shutdown.request_shutdown();
            let _ = controller.shutdown_bounded();
            let _ = handle.join();
            return Err(ServiceEngineError::ControllerHandoff);
        }

        Ok(Self {
            dashboard_url,
            statuses,
            required_startup_services,
            commands: command_tx,
            shutdown_released_leases,
            service_acquire_timeouts,
            controller: Mutex::new(Some(handle)),
            worker_environments: Mutex::new(Some(worker_environments)),
            ready_published,
            shutdown,
        })
    }

    pub(crate) fn dashboard_url(&self) -> &str {
        &self.dashboard_url
    }

    /// This is an in-memory copy published by the controller. It performs no
    /// health polling, SQLite read, timer advance, or process mutation.
    pub(crate) fn service_statuses(&self) -> Vec<RuntimeServiceStatus> {
        self.statuses
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(crate) fn take_worker_environments(
        &self,
    ) -> Result<TrustedWorkerEnvironmentSet, ServiceEngineError> {
        self.worker_environments
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .ok_or(ServiceEngineError::Invariant(
                "worker environment authority was already transferred",
            ))
    }

    pub(crate) fn worker_service_dependencies(&self) -> WorkerServiceDependencyControl {
        WorkerServiceDependencyControl {
            commands: self.commands.clone(),
            shutdown_released_leases: Arc::clone(&self.shutdown_released_leases),
            service_acquire_timeouts: Arc::clone(&self.service_acquire_timeouts),
        }
    }

    pub(crate) fn mark_ready_published(&self) -> Result<(), ServiceEngineError> {
        self.ready_published.store(true, Ordering::Release);
        if required_startup_services_are_ready(&self.statuses, &self.required_startup_services) {
            open_runtime_admission_if_running(&self.shutdown)?;
        }
        Ok(())
    }

    pub(crate) fn shutdown(&mut self) -> Result<(), String> {
        self.shutdown.request_shutdown();
        match self.commands.try_send(ControllerCommand::Shutdown) {
            Ok(()) | Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {}
        }
        let handle = self
            .controller
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        match handle {
            Some(handle) => handle
                .join()
                .map_err(|_| "service-controller thread panicked".to_owned())?,
            None => Ok(()),
        }
    }

    fn submit_command<R>(
        &self,
        command: ControllerCommand,
        response: Receiver<R>,
    ) -> Result<R, RuntimeServiceControlError> {
        self.submit_command_with_timeout(command, response, CONTROL_RESPONSE_TIMEOUT)
    }

    fn submit_command_with_timeout<R>(
        &self,
        command: ControllerCommand,
        response: Receiver<R>,
        timeout: Duration,
    ) -> Result<R, RuntimeServiceControlError> {
        match self.commands.try_send(command) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => return Err(RuntimeServiceControlError::Unavailable),
            Err(TrySendError::Disconnected(_)) => {
                return Err(RuntimeServiceControlError::Unavailable);
            }
        }
        response
            .recv_timeout(timeout)
            .map_err(|_| RuntimeServiceControlError::Unavailable)
    }
}

impl RuntimeServiceControl for ServiceEngine {
    fn service_lease_contract(
        &self,
        service_id: &str,
    ) -> Result<RuntimeServiceLeaseContractResponse, RuntimeServiceControlError> {
        let timeouts = self
            .service_acquire_timeouts
            .get(service_id)
            .ok_or(RuntimeServiceControlError::NotFound)?;
        let acquire_timeout_ms = u64::try_from(timeouts.response.as_millis())
            .map_err(|_| RuntimeServiceControlError::Internal)?;
        let response = RuntimeServiceLeaseContractResponse {
            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
            service_id: service_id.to_owned(),
            acquire_timeout_ms,
        };
        response
            .validate()
            .map_err(|_| RuntimeServiceControlError::Internal)?;
        Ok(response)
    }

    fn acquire_service_lease(
        &self,
        service_id: &str,
        _reason: &str,
    ) -> Result<RuntimeServiceLeaseAcquireResponse, RuntimeServiceControlError> {
        let response_timeout = self
            .service_acquire_timeouts
            .get(service_id)
            .ok_or(RuntimeServiceControlError::NotFound)?
            .response;
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command_with_timeout(
            ControllerCommand::Acquire {
                service_id: service_id.to_owned(),
                reply: reply_tx,
            },
            reply_rx,
            response_timeout,
        )?
    }

    fn release_service_lease(
        &self,
        lease_id: &str,
    ) -> Result<RuntimeServiceLeaseReleaseResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::Release {
                lease_id: lease_id.to_owned(),
                reply: reply_tx,
            },
            reply_rx,
        )?
    }

    fn retry_service(
        &self,
        service_id: &str,
    ) -> Result<RuntimeServiceRetryResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::Retry {
                service_id: service_id.to_owned(),
                reply: reply_tx,
            },
            reply_rx,
        )?
    }

    fn reconcile_gateway(
        &self,
        context: &AuthenticatedJobContext,
        gateway: RuntimeGatewayId,
        desired_state: RuntimeDesiredState,
    ) -> Result<RuntimeGatewayReconcileResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::ReconcileGateway {
                context: context.clone(),
                gateway,
                desired_state,
                reply: reply_tx,
            },
            reply_rx,
        )?
    }

    fn reconcile_schedule(
        &self,
        context: &AuthenticatedJobContext,
        schedule_id: &str,
        desired_state: RuntimeDesiredState,
    ) -> Result<RuntimeScheduleReconcileResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::ReconcileSchedule {
                context: context.clone(),
                schedule_id: schedule_id.to_owned(),
                desired_state,
                reply: reply_tx,
            },
            reply_rx,
        )?
    }

    fn schedule_status(
        &self,
        context: &AuthenticatedJobContext,
        schedule_id: &str,
    ) -> Result<RuntimeScheduleStatusResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::ScheduleStatus {
                context: context.clone(),
                schedule_id: schedule_id.to_owned(),
                reply: reply_tx,
            },
            reply_rx,
        )?
    }

    fn reconcile_recall(
        &self,
        context: &AuthenticatedJobContext,
        request: RuntimeRecallReconcileRequest,
    ) -> Result<RuntimeRecallReconcileResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::ReconcileRecall {
                context: context.clone(),
                request,
                reply: reply_tx,
            },
            reply_rx,
        )?
    }

    fn recall_status(
        &self,
        context: &AuthenticatedJobContext,
    ) -> Result<RuntimeRecallStatusResponse, RuntimeServiceControlError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.submit_command(
            ControllerCommand::RecallStatus {
                context: context.clone(),
                reply: reply_tx,
            },
            reply_rx,
        )?
    }
}

impl Drop for ServiceEngine {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

fn required_startup_service_ids(
    registry: &Registry,
) -> Result<BTreeSet<String>, ServiceEngineError> {
    let mut required = BTreeSet::new();
    for service_id in registry.service_ids_in_dependency_order() {
        let definition = registry.service(service_id)?;
        if definition.requirement.is_required()
            && definition.startup_policy == ServiceStartupPolicy::Eager
        {
            required.insert(service_id.to_owned());
        }
    }
    if required.is_empty() {
        Err(ServiceEngineError::Invariant(
            "manifest has no required eager startup service",
        ))
    } else {
        Ok(required)
    }
}

fn service_acquire_timeout_map(
    registry: &Registry,
) -> Result<BTreeMap<String, ServiceAcquireTimeouts>, ServiceEngineError> {
    let mut timeouts = BTreeMap::new();
    for service_id in registry.service_ids_in_dependency_order() {
        let definition = registry.service(service_id)?;
        timeouts.insert(
            service_id.to_owned(),
            service_acquire_timeouts(definition.readiness.startup_timeout_ms, definition.graceful_shutdown_ms),
        );
    }
    Ok(timeouts)
}

fn required_startup_services_are_ready(
    statuses: &RwLock<Vec<RuntimeServiceStatus>>,
    required_startup_services: &BTreeSet<String>,
) -> bool {
    let statuses = statuses
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    !required_startup_services.is_empty()
        && required_startup_services.iter().all(|service_id| {
            statuses.iter().any(|status| {
                status.id == *service_id
                    && status.required
                    && status.startup_policy == ServiceStartupPolicy::Eager
                    && matches!(
                        status.state,
                        RuntimeServiceState::Ready | RuntimeServiceState::Busy
                    )
            })
        })
}

fn open_runtime_admission_if_running(
    shutdown: &ShutdownCoordinator,
) -> Result<(), ServiceEngineError> {
    match shutdown.open_admission() {
        // Shutdown can win while ready is being published or while a controller
        // tick is finishing. The coordinator keeps the gate closed in both cases.
        Ok(()) | Err(AdmissionOpenError::ShutdownRequested) => Ok(()),
        Err(AdmissionOpenError::Unavailable) => Err(ServiceEngineError::Controller(
            "runtime admission stayed closed".into(),
        )),
    }
}

enum ControllerCommand {
    Acquire {
        service_id: String,
        reply: SyncSender<AcquireReply>,
    },
    AcquireWorkerDependency {
        dependency: WorkerServiceDependencyAdmission,
        worker_instance_id: String,
        reply: SyncSender<WorkerDependencyAcquireReply>,
    },
    Release {
        lease_id: String,
        reply: SyncSender<ReleaseReply>,
    },
    ReleaseWorkerDependency {
        lease_id: String,
        reply: SyncSender<ReleaseReply>,
    },
    Retry {
        service_id: String,
        reply: SyncSender<RetryReply>,
    },
    ReconcileGateway {
        context: AuthenticatedJobContext,
        gateway: RuntimeGatewayId,
        desired_state: RuntimeDesiredState,
        reply: SyncSender<GatewayReconcileReply>,
    },
    ReconcileSchedule {
        context: AuthenticatedJobContext,
        schedule_id: String,
        desired_state: RuntimeDesiredState,
        reply: SyncSender<ScheduleReconcileReply>,
    },
    ScheduleStatus {
        context: AuthenticatedJobContext,
        schedule_id: String,
        reply: SyncSender<ScheduleStatusReply>,
    },
    ReconcileRecall {
        context: AuthenticatedJobContext,
        request: RuntimeRecallReconcileRequest,
        reply: SyncSender<RecallReconcileReply>,
    },
    RecallStatus {
        context: AuthenticatedJobContext,
        reply: SyncSender<RecallStatusReply>,
    },
    Shutdown,
}

struct ServiceBinding {
    registration: DurableServiceRegistration,
    admission: DurableServiceAdmissionProfile,
}

struct HeldLease {
    claim: DurableServiceLeaseClaim,
    owner: HeldLeaseOwner,
    pending_release: Option<PendingLeaseRelease>,
    pending_reply: Option<AcquireReplySender>,
    pending_deadline: Option<Instant>,
    pending_worker_dependency: Option<WorkerServiceDependencyAdmission>,
    retryable_cold_start_exit: bool,
    cold_start_restart: Option<DurableServiceRestartSchedule>,
    cold_start_reacquire_used: bool,
}

enum PendingLeaseRelease {
    Explicit(SyncSender<ReleaseReply>),
    Disconnect,
}

struct PendingServiceRetry {
    reply: SyncSender<RetryReply>,
    deadline: Instant,
    next_attempt: Instant,
}

struct PendingServiceAcquire {
    authority: OwnedServiceAcquireAuthority,
    owner: HeldLeaseOwner,
    reply: AcquireReplySender,
    deadline: Instant,
    wait: ServiceAcquireWait,
    cold_start_reacquire_used: bool,
}

#[derive(Clone, Copy)]
enum ServiceAcquireWait {
    IdleStop(u64),
    Recovery {
        eligible_at_ms: u64,
        deadline_error: RuntimeServiceControlError,
    },
}

impl ServiceAcquireWait {
    fn deadline_error(self) -> RuntimeServiceControlError {
        match self {
            Self::IdleStop(_) => RuntimeServiceControlError::Unavailable,
            Self::Recovery { deadline_error, .. } => deadline_error,
        }
    }
}

#[derive(Clone)]
enum AcquireReplySender {
    Standard(SyncSender<AcquireReply>),
    WorkerDependency(SyncSender<WorkerDependencyAcquireReply>),
}

impl AcquireReplySender {
    fn send_control(&self, reply: AcquireReply) -> bool {
        match self {
            Self::Standard(sender) => sender.send(reply).is_ok(),
            Self::WorkerDependency(sender) => sender
                .send(reply.map_err(WorkerServiceDependencyAcquireError::Control))
                .is_ok(),
        }
    }

    fn send_owner_lost(&self) -> bool {
        match self {
            Self::WorkerDependency(sender) => sender
                .send(Err(WorkerServiceDependencyAcquireError::OwnerLost))
                .is_ok(),
            Self::Standard(sender) => sender
                .send(Err(RuntimeServiceControlError::Internal))
                .is_ok(),
        }
    }
}

enum OwnedServiceAcquireAuthority {
    Independent(String),
    WorkerDependency(WorkerServiceDependencyAdmission),
}

impl OwnedServiceAcquireAuthority {
    fn service_id(&self) -> &str {
        match self {
            Self::Independent(service_id) => service_id,
            Self::WorkerDependency(dependency) => dependency.service_id(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HeldLeaseOwner {
    DashboardGeneration(u64),
    RuntimeGateway {
        schedule_id: String,
        decision_epoch: u64,
    },
    WorkerInstance {
        job_id: String,
        worker_instance_id: String,
    },
    RuntimeServiceIntent {
        service_id: String,
        decision_epoch: u64,
    },
}

enum PendingReconcileReply {
    Gateway {
        gateway: RuntimeGatewayId,
        desired_state: RuntimeDesiredState,
        reply: SyncSender<GatewayReconcileReply>,
    },
    Schedule {
        desired_state: RuntimeDesiredState,
        reply: SyncSender<ScheduleReconcileReply>,
    },
}

struct PendingGatewayAcquire {
    gateway: RuntimeGatewayId,
    desired_state: RuntimeDesiredState,
    decision_epoch: u64,
    receiver: Receiver<AcquireReply>,
    reply: Option<SyncSender<GatewayReconcileReply>>,
    superseded: bool,
}

struct PendingRecallAcquire {
    decision_epoch: u64,
    receiver: Receiver<AcquireReply>,
    superseded: bool,
}

struct PendingRecallReconcile {
    desired_state: RuntimeDesiredState,
    decision_epoch: u64,
    reply: SyncSender<RecallReconcileReply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackgroundResultIdentity {
    job_id: String,
    attempt: u32,
    worker_instance_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackgroundResultEnvelope {
    protocol_version: u32,
    identity: BackgroundResultIdentity,
    completion_sequence: u64,
    result: BackgroundReconcileResult,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum BackgroundReconcileResult {
    #[serde(rename_all = "camelCase")]
    RuntimeServiceReconciliation {
        service_id: String,
        gateway: RuntimeGatewayId,
        decision_epoch: u64,
        desired_state: RuntimeDesiredState,
        owner_user_id: Option<u64>,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    RuntimeScheduleReconciliation {
        schedule_id: String,
        decision_epoch: u64,
        desired_state: RuntimeDesiredState,
        owner_user_id: Option<u64>,
        initial_delay_ms: u64,
        interval_ms: u64,
        reason: String,
    },
}

impl BackgroundReconcileResult {
    // A worker can finish and seal the event stream even when the version
    // of its result is incompatible. Check every field before changing
    // desired state or resolving an authenticated request.
    fn matches_schedule(&self, snapshot: &RuntimeScheduleSnapshot) -> bool {
        let (id, epoch, state, owner, reason) = match self {
            Self::RuntimeServiceReconciliation {
                service_id,
                gateway,
                decision_epoch,
                desired_state,
                owner_user_id,
                reason,
            } => {
                if snapshot.kind != RuntimeScheduleKind::Gateway
                    || gateway.service_id() != service_id
                {
                    return false;
                }
                (
                    service_id,
                    decision_epoch,
                    desired_state,
                    owner_user_id,
                    reason,
                )
            }
            Self::RuntimeScheduleReconciliation {
                schedule_id,
                decision_epoch,
                desired_state,
                owner_user_id,
                initial_delay_ms,
                interval_ms,
                reason,
            } => {
                if snapshot.kind != RuntimeScheduleKind::Dynamic
                    || *initial_delay_ms > MAX_TIMEOUT_MS
                    || !(1..=MAX_TIMEOUT_MS).contains(interval_ms)
                {
                    return false;
                }
                (
                    schedule_id,
                    decision_epoch,
                    desired_state,
                    owner_user_id,
                    reason,
                )
            }
        };
        if snapshot.schedule_id != *id
            || snapshot.decision_epoch != *epoch
            || reason.trim().is_empty()
            || reason.len() > 8_192
            || owner.is_some_and(|id| id == 0 || id > MAX_JSON_SAFE_INTEGER)
            || (*state == RuntimeDesiredState::Running
                && (snapshot.kind == RuntimeScheduleKind::Gateway || id == "email-poll")
                && owner.is_none())
        {
            return false;
        }
        match snapshot.reconcile_trigger {
            Some(RuntimeReconcileTrigger::Startup) => true,
            Some(RuntimeReconcileTrigger::Explicit) => {
                owner.is_some()
                    && *owner == snapshot.reconcile_owner_user_id
                    && snapshot.reconcile_requested_state == Some(schedule_desired_state(*state))
            }
            None => false,
        }
    }
}

struct StopProgress {
    started_at: Instant,
    force_sent: bool,
}

enum HeldServiceIntent {
    Claim(DurableServiceOutboxClaim),
    Launch(DurableServiceOutboxClaim, ServiceLaunchRequest),
}

impl HeldServiceIntent {
    fn claim(&self) -> &DurableServiceOutboxClaim {
        match self {
            Self::Claim(claim) | Self::Launch(claim, _) => claim,
        }
    }
}

struct ServiceController {
    mode: RuntimeMode,
    registry: Registry,
    store: Arc<JobStore>,
    paths: RuntimePaths,
    generation: CurrentGenerationMembership,
    endpoints: ServiceEndpointMap,
    endpoint_reservations: EndpointReservations,
    environments: TrustedServiceEnvironmentSet,
    required_startup_services: BTreeSet<String>,
    scheduler_authority: RuntimeSchedulerAuthority,
    scheduler_context: AuthenticatedJobContext,
    bindings: BTreeMap<String, ServiceBinding>,
    held_leases: BTreeMap<String, HeldLease>,
    pending_service_acquires: VecDeque<PendingServiceAcquire>,
    pending_service_retries: BTreeMap<String, PendingServiceRetry>,
    gateway_lease_ids: BTreeMap<String, String>,
    pending_gateway_acquires: BTreeMap<String, PendingGatewayAcquire>,
    recall_lease_id: Option<String>,
    pending_recall_acquire: Option<PendingRecallAcquire>,
    pending_recall_reconcile: Option<PendingRecallReconcile>,
    recall_restart_barrier_epoch: Option<u64>,
    next_recall_attempt_ms: u64,
    recall_recovery: RecallRecovery,
    recall_storage: RecallStorage,
    pending_reconcile_replies: BTreeMap<(String, u64), PendingReconcileReply>,
    startup_reconcile_due_ms: BTreeMap<String, u64>,
    schedule_drive_active: bool,
    release_tombstones: BTreeMap<String, u64>,
    release_tombstone_order: VecDeque<String>,
    next_readiness_probe: BTreeMap<ServiceKey, Instant>,
    next_eager_attempt_ms: BTreeMap<String, u64>,
    launch_retry_attempted: BTreeSet<ServiceKey>,
    pending_terminals: BTreeMap<ServiceKey, ProcessOwnerTerminal>,
    pending_supervision_losses: BTreeSet<ServiceKey>,
    stops: BTreeMap<ServiceKey, StopProgress>,
    bootstrap_critical_services: BTreeSet<String>,
    bootstrap_generation_failures: BTreeSet<ServiceKey>,
    endpoint_blocked_services: BTreeSet<String>,
    deferred_intent: Option<HeldServiceIntent>,
    quarantined_intent: Option<HeldServiceIntent>,
    shutdown_released_leases: Arc<AtomicBool>,
    statuses: Arc<RwLock<Vec<RuntimeServiceStatus>>>,
    ready_published: Arc<AtomicBool>,
    shutdown: Arc<ShutdownCoordinator>,
    clock: ClampedRuntimeClock,
    next_timer_sweep: Instant,
    timer_writer_busy: bool,
}

type ServiceSnapshots = BTreeMap<String, DurableServiceSnapshot>;

// Local to drive_once. Never carry a view across a command or a timer tick.
#[derive(Default)]
struct ServiceSnapshotPass {
    revision: Option<(u64, i64)>,
    snapshots: ServiceSnapshots,
}

impl ServiceSnapshotPass {
    fn read(&mut self, controller: &ServiceController) -> Result<&ServiceSnapshots, ServiceEngineError> {
        let revision = JobStore::service_batching_enabled()
            .then(|| controller.store.service_snapshot_revision())
            .transpose()?;
        if revision.is_none() || revision != self.revision {
            self.snapshots = controller.refresh_snapshots()?;
            self.revision = revision;
        }
        Ok(&self.snapshots)
    }
}

impl ServiceController {
    #[allow(clippy::too_many_arguments)]
    fn new(
        mode: RuntimeMode,
        registry: Registry,
        store: Arc<JobStore>,
        paths: RuntimePaths,
        generation: CurrentGenerationMembership,
        endpoints: ServiceEndpointMap,
        endpoint_reservations: EndpointReservations,
        environments: TrustedServiceEnvironmentSet,
        required_startup_services: BTreeSet<String>,
        statuses: Arc<RwLock<Vec<RuntimeServiceStatus>>>,
        ready_published: Arc<AtomicBool>,
        shutdown: Arc<ShutdownCoordinator>,
    ) -> Result<Self, ServiceEngineError> {
        let mut bindings = BTreeMap::new();
        for service_id in registry.service_ids_in_dependency_order() {
            bindings.insert(
                service_id.to_owned(),
                ServiceBinding {
                    registration: registry.durable_service_registration(service_id)?,
                    admission: registry.durable_service_admission_profile(service_id)?,
                },
            );
        }
        let scheduler_authority = RuntimeSchedulerAuthority::from_current_generation(&generation);
        let scheduler_context = scheduler_authority
            .trusted_internal_context("runtime-scheduler")
            .map_err(|_| {
                ServiceEngineError::Invariant("runtime scheduler authority was invalid")
            })?;
        Ok(Self {
            mode,
            registry,
            store,
            paths,
            generation,
            endpoints,
            endpoint_reservations,
            environments,
            required_startup_services,
            scheduler_authority,
            scheduler_context,
            bindings,
            held_leases: BTreeMap::new(),
            pending_service_acquires: VecDeque::new(),
            pending_service_retries: BTreeMap::new(),
            gateway_lease_ids: BTreeMap::new(),
            pending_gateway_acquires: BTreeMap::new(),
            recall_lease_id: None,
            pending_recall_acquire: None,
            pending_recall_reconcile: None,
            recall_restart_barrier_epoch: None,
            next_recall_attempt_ms: 0,
            recall_recovery: RecallRecovery::default(),
            recall_storage: RecallStorage::default(),
            pending_reconcile_replies: BTreeMap::new(),
            startup_reconcile_due_ms: BTreeMap::new(),
            schedule_drive_active: false,
            release_tombstones: BTreeMap::new(),
            release_tombstone_order: VecDeque::new(),
            next_readiness_probe: BTreeMap::new(),
            next_eager_attempt_ms: BTreeMap::new(),
            launch_retry_attempted: BTreeSet::new(),
            pending_terminals: BTreeMap::new(),
            pending_supervision_losses: BTreeSet::new(),
            stops: BTreeMap::new(),
            bootstrap_critical_services: BTreeSet::new(),
            bootstrap_generation_failures: BTreeSet::new(),
            endpoint_blocked_services: BTreeSet::new(),
            deferred_intent: None,
            quarantined_intent: None,
            shutdown_released_leases: Arc::new(AtomicBool::new(false)),
            statuses,
            ready_published,
            shutdown,
            clock: ClampedRuntimeClock::new(),
            next_timer_sweep: Instant::now(),
            timer_writer_busy: false,
        })
    }

    fn bootstrap(&mut self) -> Result<(), ServiceEngineError> {
        let service_ids = self.service_ids();
        let now_ms = self.clock.now_ms();
        for service_id in &service_ids {
            let binding = self
                .bindings
                .get(service_id)
                .ok_or(ServiceEngineError::Invariant("service binding disappeared"))?;
            self.store
                .register_durable_service(&binding.registration, now_ms)?;
        }
        self.register_runtime_schedules(now_ms)?;
        self.refresh_and_reconcile()?;

        let bootstrap_wait_services = self.bootstrap_wait_services()?;
        self.bootstrap_critical_services = bootstrap_wait_services.clone();
        for service_id in service_ids {
            if self.shutdown.is_requested() {
                return Err(ServiceEngineError::Controller(
                    "shutdown was requested during service bootstrap".to_owned(),
                ));
            }
            let (startup_policy, restart_policy, startup_timeout_ms) = {
                let definition = self.registry.service(&service_id)?;
                (
                    definition.startup_policy,
                    definition.restart_policy,
                    definition.readiness.startup_timeout_ms,
                )
            };
            if startup_policy != ServiceStartupPolicy::Eager {
                continue;
            }
            let must_wait = bootstrap_wait_services.contains(&service_id);
            if let Err(error) = self.require_dependencies_ready(&service_id) {
                if matches!(&error, ServiceEngineError::RequiredServiceUnavailable(_)) {
                    continue;
                }
                return Err(error);
            }
            let mut start = self.begin_eager_start(&service_id, must_wait);
            if start.as_ref().err().is_some_and(|error| {
                eager_start_requires_fresh_host_retry(error, &service_id, restart_policy)
            }) {
                // A non-retryable terminal is intentionally sticky for the
                // lifetime of one Runtime host. Starting the application again
                // is a new explicit lifecycle-authority attempt; without this
                // narrow rearm, one resource-limit or preparation failure would
                // permanently prevent every later ready handshake.
                self.store
                    .reset_durable_service_for_explicit_retry(&service_id, self.clock.now_ms())?;
                start = self.begin_eager_start(&service_id, must_wait);
            }
            if let Err(error) = start {
                if matches!(&error, ServiceEngineError::RequiredServiceUnavailable(_)) {
                    continue;
                }
                return Err(error);
            }
            if !must_wait {
                continue;
            }
            let deadline = Instant::now()
                .checked_add(
                    Duration::from_millis(startup_timeout_ms).saturating_add(CONTROLLER_TICK),
                )
                .ok_or(ServiceEngineError::BootstrapTimeout)?;
            let mut cleanup_deadline = None;
            loop {
                if self.shutdown.is_requested() {
                    return Err(ServiceEngineError::Controller(
                        "shutdown was requested during service bootstrap".to_owned(),
                    ));
                }
                self.drive_once(false)?;
                let snapshot = self.store.durable_service_snapshot(&service_id)?;
                if matches!(
                    snapshot.status.state,
                    RuntimeServiceState::Ready | RuntimeServiceState::Busy
                ) {
                    break;
                }
                let generation_key = (service_id.clone(), snapshot.generation);
                if self.bootstrap_generation_failures.contains(&generation_key) {
                    if !matches!(
                        snapshot.status.state,
                        RuntimeServiceState::Starting
                            | RuntimeServiceState::Ready
                            | RuntimeServiceState::Busy
                            | RuntimeServiceState::Stopping
                    ) {
                        self.bootstrap_generation_failures.remove(&generation_key);
                        break;
                    }
                    let cleanup_deadline = cleanup_deadline.get_or_insert_with(|| {
                        Instant::now()
                            .checked_add(SHUTDOWN_TIMEOUT)
                            .unwrap_or_else(Instant::now)
                    });
                    if Instant::now() >= *cleanup_deadline {
                        break;
                    }
                    thread::sleep(CONTROLLER_TICK);
                    continue;
                }
                if Instant::now() >= deadline {
                    break;
                }
                thread::sleep(CONTROLLER_TICK);
            }
        }
        self.refresh_and_reconcile()?;
        self.bootstrap_critical_services.clear();
        self.bootstrap_generation_failures.clear();
        Ok(())
    }

    fn register_runtime_schedules(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        for registration in [
            RuntimeScheduleRegistration::fixed("hermes-abandoned-run-recovery", 0, 60_000),
            RuntimeScheduleRegistration::fixed("learn-recovery", 0, 60_000),
            RuntimeScheduleRegistration::fixed("scheduled-chats", 5_000, 30_000),
            RuntimeScheduleRegistration::fixed("memory-autofetch", 20 * 60_000, 20 * 60_000),
            RuntimeScheduleRegistration::fixed("review-scheduler", 10_000, 30_000),
            RuntimeScheduleRegistration::fixed("caldav-sync", 20_000, 60_000),
            // Once a minute: the reminders are "20 minutes before" and "now",
            // and a coarser tick would make both land visibly late.
            RuntimeScheduleRegistration::fixed("calendar-reminders", 15_000, 60_000),
            RuntimeScheduleRegistration::dynamic("skills-catalog-refresh"),
            RuntimeScheduleRegistration::dynamic("email-poll"),
            RuntimeScheduleRegistration::dynamic("ifixai-maintenance"),
            RuntimeScheduleRegistration::gateway("telegram-gateway"),
            RuntimeScheduleRegistration::gateway("whatsapp-gateway"),
            RuntimeScheduleRegistration::service("recall"),
        ] {
            self.store
                .register_runtime_schedule(&registration, now_ms)?;
        }
        for schedule_id in ["skills-catalog-refresh", "email-poll", "ifixai-maintenance"] {
            self.startup_reconcile_due_ms
                .insert(schedule_id.to_owned(), now_ms);
        }
        for schedule_id in ["telegram-gateway", "whatsapp-gateway"] {
            self.startup_reconcile_due_ms.insert(
                schedule_id.to_owned(),
                now_ms.saturating_add(STARTUP_GATEWAY_RECONCILE_DELAY_MS),
            );
        }
        Ok(())
    }

    fn bootstrap_wait_services(&self) -> Result<BTreeSet<String>, ServiceEngineError> {
        let mut pending = self
            .required_startup_services
            .iter()
            .cloned()
            .collect::<Vec<_>>();
        let mut required = BTreeSet::new();
        while let Some(service_id) = pending.pop() {
            if !required.insert(service_id.clone()) {
                continue;
            }
            pending.extend(
                self.registry
                    .service(&service_id)?
                    .dependencies
                    .iter()
                    .cloned(),
            );
        }
        Ok(required)
    }

    fn run(&mut self, commands: Receiver<ControllerCommand>) -> Result<(), String> {
        loop {
            if self.shutdown.is_requested() {
                return self.shutdown_bounded().map_err(|error| controller_error(&error, ControllerOperation::ShutdownDrain));
            }
            match commands.recv_timeout(CONTROLLER_TICK) {
                Ok(ControllerCommand::Acquire { service_id, reply }) => {
                    if let Err(error) = self.handle_acquire(service_id, reply) {
                        return self.drain_after_error(error, ControllerOperation::Acquire);
                    }
                }
                Ok(ControllerCommand::AcquireWorkerDependency {
                    dependency,
                    worker_instance_id,
                    reply,
                }) => {
                    if let Err(error) =
                        self.handle_worker_dependency_acquire(dependency, worker_instance_id, reply)
                    {
                        return self.drain_after_error(error, ControllerOperation::WorkerDependencyAcquire);
                    }
                }
                Ok(ControllerCommand::Release { lease_id, reply }) => {
                    if let Err(error) = self.handle_release(lease_id, reply) {
                        return self.drain_after_error(error, ControllerOperation::Release);
                    }
                }
                Ok(ControllerCommand::ReleaseWorkerDependency { lease_id, reply }) => {
                    if let Err(error) = self.handle_release(lease_id, reply) {
                        return self.drain_after_error(error, ControllerOperation::WorkerDependencyRelease);
                    }
                }
                Ok(ControllerCommand::Retry { service_id, reply }) => {
                    if self.pending_service_retries.contains_key(&service_id) {
                        let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
                    } else if let Err(error) = self.handle_retry(service_id, reply, Instant::now() + Duration::from_secs(1)) {
                        return self.drain_after_error(error, ControllerOperation::Retry);
                    }
                }
                Ok(ControllerCommand::ReconcileGateway {
                    context,
                    gateway,
                    desired_state,
                    reply,
                }) => {
                    self.handle_gateway_reconcile(context, gateway, desired_state, reply);
                }
                Ok(ControllerCommand::ReconcileSchedule {
                    context,
                    schedule_id,
                    desired_state,
                    reply,
                }) => {
                    self.handle_schedule_reconcile(context, schedule_id, desired_state, reply);
                }
                Ok(ControllerCommand::ScheduleStatus {
                    context,
                    schedule_id,
                    reply,
                }) => {
                    self.handle_schedule_status(context, schedule_id, reply);
                }
                Ok(ControllerCommand::ReconcileRecall {
                    context,
                    request,
                    reply,
                }) => {
                    self.handle_recall_reconcile(context, request, reply);
                }
                Ok(ControllerCommand::RecallStatus { context, reply }) => {
                    self.handle_recall_status(context, reply);
                }
                Ok(ControllerCommand::Shutdown) => {
                    self.shutdown.request_shutdown();
                    return self.shutdown_bounded().map_err(|error| controller_error(&error, ControllerOperation::ShutdownDrain));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.shutdown.request_shutdown();
                    return self.shutdown_bounded().map_err(|error| controller_error(&error, ControllerOperation::ShutdownDrain));
                }
            }
            if let Err(error) = self.advance_service_retries() {
                return self.drain_after_error(error, ControllerOperation::Retry);
            }
            if let Err(error) = self.drive_once(false) {
                return self.drain_after_error(error, ControllerOperation::Drive);
            }
        }
    }

    fn drain_after_error(
        &mut self,
        error: ServiceEngineError,
        operation: ControllerOperation,
    ) -> Result<(), String> {
        // A lifecycle request closes the store while a controller tick can still
        // be admitting work. The first requester is recorded under the gate lock.
        let already_shutting_down = !self.shutdown.request_shutdown();
        if !already_shutting_down {
            breadboard_runtime_core::runtime_fault::RuntimeFault::ServiceController.capture();
        }
        let cleanup = self.shutdown_bounded();
        finish_controller_drain(error, operation, already_shutting_down, cleanup)
    }

    fn handle_acquire(
        &mut self,
        service_id: String,
        reply: SyncSender<AcquireReply>,
    ) -> Result<(), ServiceEngineError> {
        if service_id == "recall" {
            let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
            return Ok(());
        }
        let dashboard_id =
            breadboard_runtime_core::TrustedServiceEnvironmentProfile::Dashboard.service_id();
        let dashboard = self.store.durable_service_snapshot(dashboard_id)?;
        if !dashboard_generation_can_own_lease(
            dashboard.generation,
            dashboard.status.state,
            dashboard.generation,
        ) {
            let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
            return Ok(());
        }
        self.begin_owned_acquire(
            OwnedServiceAcquireAuthority::Independent(service_id),
            HeldLeaseOwner::DashboardGeneration(dashboard.generation),
            AcquireReplySender::Standard(reply),
        )
    }

    fn handle_worker_dependency_acquire(
        &mut self,
        dependency: WorkerServiceDependencyAdmission,
        worker_instance_id: String,
        reply: SyncSender<WorkerDependencyAcquireReply>,
    ) -> Result<(), ServiceEngineError> {
        if breadboard_runtime_protocol::validate_identifier("workerInstanceId", &worker_instance_id)
            .is_err()
        {
            let _ = reply.send(Err(WorkerServiceDependencyAcquireError::Control(
                RuntimeServiceControlError::InvalidRequest,
            )));
            return Ok(());
        }
        let job_id = dependency.job_id().to_owned();
        self.begin_owned_acquire(
            OwnedServiceAcquireAuthority::WorkerDependency(dependency),
            HeldLeaseOwner::WorkerInstance {
                job_id,
                worker_instance_id,
            },
            AcquireReplySender::WorkerDependency(reply),
        )
    }

    fn begin_owned_acquire(
        &mut self,
        authority: OwnedServiceAcquireAuthority,
        owner: HeldLeaseOwner,
        reply: AcquireReplySender,
    ) -> Result<(), ServiceEngineError> {
        self.begin_owned_acquire_with_deadline(authority, owner, reply, None, false, true)
    }

    fn begin_owned_acquire_with_deadline(
        &mut self,
        authority: OwnedServiceAcquireAuthority,
        owner: HeldLeaseOwner,
        reply: AcquireReplySender,
        pending_deadline_override: Option<Instant>,
        cold_start_reacquire_used: bool,
        drive_after_acquire: bool,
    ) -> Result<(), ServiceEngineError> {
        if pending_deadline_override.is_some_and(|deadline| Instant::now() >= deadline) {
            let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            return Ok(());
        }
        let service_id = authority.service_id().to_owned();
        // Runtime-owned gateway/worker leases are renewed by this controller;
        // dashboard leases remain generation-fenced and wire-compatible.
        let (lease_duration_ms, timeouts) = match self.registry.service(&service_id) {
            Ok(definition) => (
                definition.maximum_lease_ms,
                service_acquire_timeouts(definition.readiness.startup_timeout_ms, definition.graceful_shutdown_ms),
            ),
            Err(RegistryError::UnknownService(_)) => {
                let _ = reply.send_control(Err(RuntimeServiceControlError::NotFound));
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        if self
            .held_leases
            .len()
            .saturating_add(self.pending_service_acquires.len())
            >= MAX_HELD_LEASES
        {
            let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            return Ok(());
        }
        let pending_deadline = pending_deadline_override.unwrap_or_else(|| {
            Instant::now()
                .checked_add(timeouts.pending)
                .unwrap_or_else(Instant::now)
        });
        if let Err(error) = self.require_dependencies_ready(&service_id) {
            if let ServiceEngineError::RequiredServiceUnavailable(dependency) = &error {
                let dependency = self.store.durable_service_snapshot(dependency)?;
                if dependency.status.state == RuntimeServiceState::ResourceBlocked
                    || dependency.status.state == RuntimeServiceState::Starting
                    || snapshot_awaits_bounded_restart(&dependency)
                {
                    let eligible_at_ms = self.clock.now_ms().saturating_add(SERVICE_RESOURCE_RECHECK_MS);
                    self.defer_service_acquire(PendingServiceAcquire {
                        authority,
                        owner,
                        reply,
                        deadline: pending_deadline,
                        wait: ServiceAcquireWait::Recovery {
                            eligible_at_ms,
                            deadline_error: RuntimeServiceControlError::Unavailable,
                        },
                        cold_start_reacquire_used,
                    });
                } else {
                    let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
                }
                return Ok(());
            }
            let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            return Err(error);
        }
        let service = self.store.durable_service_snapshot(&service_id)?;
        if (service_state_requires_endpoint_reservation(service.status.state)
            || snapshot_awaits_bounded_restart(&service))
            && !self.try_retain_endpoint_reservation(&service_id)?
        {
            let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            return Ok(());
        }
        let binding = self
            .bindings
            .get(&service_id)
            .ok_or(ServiceEngineError::Invariant("service binding disappeared"))?;
        let lease_id = self.fresh_lease_id()?;
        let now_ms = self.clock.now_ms();
        let result = match &authority {
            OwnedServiceAcquireAuthority::Independent(_) => {
                AdmissionGovernor::for_runtime_mode(&self.store, self.mode)
                    .begin_durable_service_acquire(
                        &binding.registration,
                        &binding.admission,
                        &lease_id,
                        lease_duration_ms,
                        now_ms,
                    )
                    .map(DurableWorkerServiceAcquireResult::Evaluated)
            }
            OwnedServiceAcquireAuthority::WorkerDependency(dependency) => {
                AdmissionGovernor::for_runtime_mode(&self.store, self.mode)
                    .begin_durable_worker_service_dependency_acquire(
                        &binding.registration,
                        &binding.admission,
                        dependency,
                        &lease_id,
                        lease_duration_ms,
                        now_ms,
                    )
            }
        };
        let acquired = match result {
            Ok(DurableWorkerServiceAcquireResult::OwnerLost) => {
                let _ = reply.send_owner_lost();
                return Ok(());
            }
            Ok(DurableWorkerServiceAcquireResult::Evaluated(
                DurableServiceAcquireResult::Acquired(claim),
            )) => claim,
            Ok(DurableWorkerServiceAcquireResult::Evaluated(
                DurableServiceAcquireResult::RestartDeferred(schedule),
            )) => {
                self.defer_service_acquire(PendingServiceAcquire {
                    authority,
                    owner,
                    reply,
                    deadline: pending_deadline,
                    wait: ServiceAcquireWait::Recovery {
                        eligible_at_ms: schedule.eligible_at_ms,
                        deadline_error: RuntimeServiceControlError::Unavailable,
                    },
                    cold_start_reacquire_used,
                });
                return Ok(());
            }
            Ok(DurableWorkerServiceAcquireResult::Evaluated(
                DurableServiceAcquireResult::Denied(denial),
            )) => {
                let deadline_error = RuntimeServiceControlError::ResourceExhausted {
                    required_headroom_mb: denial.required_headroom_mb,
                    available_headroom_mb: denial.available_headroom_mb,
                };
                // Return the unstarted document to its durable queue immediately so
                // the scheduler can use its reservation for other work while it waits.
                if matches!(&authority, OwnedServiceAcquireAuthority::WorkerDependency(_))
                    && service_id == "vlm-ocr"
                    && matches!(denial.resource.as_str(), "windows_commit" | "windows_commit_critical")
                {
                    let _ = reply.send_control(Err(deadline_error));
                    return Ok(());
                }
                if matches!(
                    denial.resource.as_str(),
                    "windows_commit" | "windows_commit_critical" | "heavyweight_concurrency"
                ) {
                    self.defer_service_acquire(PendingServiceAcquire {
                        authority,
                        owner,
                        reply,
                        deadline: pending_deadline,
                        wait: ServiceAcquireWait::Recovery {
                            eligible_at_ms: now_ms.saturating_add(SERVICE_RESOURCE_RECHECK_MS),
                            deadline_error,
                        },
                        cold_start_reacquire_used,
                    });
                } else {
                    let _ = reply.send_control(Err(deadline_error));
                }
                return Ok(());
            }
            Err(error) => {
                if error.is_database_busy() {
                    // Retain the original deadline and ownership checks. No
                    // lease or process has been handed to this waiter.
                    self.defer_service_acquire(PendingServiceAcquire {
                        authority,
                        owner,
                        reply,
                        deadline: pending_deadline,
                        wait: ServiceAcquireWait::Recovery {
                            eligible_at_ms: now_ms.saturating_add(CONTROLLER_TICK.as_millis() as u64),
                            deadline_error: RuntimeServiceControlError::Unavailable,
                        },
                        cold_start_reacquire_used,
                    });
                    return Ok(());
                }
                if let DurableServiceStoreError::IdleStopPending { generation, .. } = &error {
                    let deadline = pending_deadline_override.unwrap_or_else(|| {
                        Instant::now()
                            .checked_add(timeouts.idle_pending)
                            .unwrap_or_else(Instant::now)
                    });
                    self.defer_service_acquire(PendingServiceAcquire {
                        authority,
                        owner,
                        reply,
                        deadline,
                        wait: ServiceAcquireWait::IdleStop(*generation),
                        cold_start_reacquire_used,
                    });
                    return Ok(());
                }
                if let Some(control_error) = expected_acquire_error(&error) {
                    let _ = reply.send_control(Err(control_error));
                    return Ok(());
                }
                let _ = reply.send_control(Err(RuntimeServiceControlError::Internal));
                return Err(error.into());
            }
        };
        let pending = acquired.state() == ServiceLeaseClaimState::Pending;
        let pending_worker_dependency = if pending {
            match authority {
                OwnedServiceAcquireAuthority::WorkerDependency(dependency) => Some(dependency),
                OwnedServiceAcquireAuthority::Independent(_) => None,
            }
        } else {
            None
        };
        let held = HeldLease {
            claim: acquired,
            owner,
            pending_release: None,
            pending_reply: pending.then_some(reply.clone()),
            pending_deadline: pending.then_some(pending_deadline),
            pending_worker_dependency,
            retryable_cold_start_exit: false,
            cold_start_restart: None,
            cold_start_reacquire_used,
        };
        self.held_leases.insert(lease_id.clone(), held);
        if !pending {
            self.deliver_acquired_lease(&lease_id, reply)?;
        }
        if drive_after_acquire {
            self.drive_once(false)
        } else {
            Ok(())
        }
    }

    fn handle_gateway_reconcile(
        &mut self,
        context: AuthenticatedJobContext,
        gateway: RuntimeGatewayId,
        desired_state: RuntimeDesiredState,
        reply: SyncSender<GatewayReconcileReply>,
    ) {
        let Some(user_id) = context
            .user_id()
            .and_then(|value| u64::try_from(value).ok())
        else {
            let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
            return;
        };
        let schedule_id = gateway.service_id();
        let epoch = match self.store.begin_runtime_schedule_reconciliation(
            schedule_id,
            RuntimeReconcileTrigger::Explicit,
            Some(schedule_desired_state(desired_state)),
            Some(user_id),
            self.clock.now_ms(),
        ) {
            Ok(epoch) => epoch,
            Err(error) if error.is_database_busy() => {
                let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
                return;
            }
            Err(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
                return;
            }
        };
        self.supersede_older_reconciliations(schedule_id);
        self.pending_reconcile_replies.insert(
            (schedule_id.to_owned(), epoch),
            PendingReconcileReply::Gateway {
                gateway,
                desired_state,
                reply,
            },
        );
    }

    fn handle_schedule_reconcile(
        &mut self,
        context: AuthenticatedJobContext,
        schedule_id: String,
        desired_state: RuntimeDesiredState,
        reply: SyncSender<ScheduleReconcileReply>,
    ) {
        if schedule_id != "email-poll" {
            let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
            return;
        }
        let Some(user_id) = context
            .user_id()
            .and_then(|value| u64::try_from(value).ok())
        else {
            let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
            return;
        };
        let epoch = match self.store.begin_runtime_schedule_reconciliation(
            &schedule_id,
            RuntimeReconcileTrigger::Explicit,
            Some(schedule_desired_state(desired_state)),
            Some(user_id),
            self.clock.now_ms(),
        ) {
            Ok(epoch) => epoch,
            Err(error) if error.is_database_busy() => {
                let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
                return;
            }
            Err(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
                return;
            }
        };
        self.supersede_older_reconciliations(&schedule_id);
        self.pending_reconcile_replies.insert(
            (schedule_id, epoch),
            PendingReconcileReply::Schedule {
                desired_state,
                reply,
            },
        );
    }

    fn handle_schedule_status(
        &mut self,
        context: AuthenticatedJobContext,
        schedule_id: String,
        reply: SyncSender<ScheduleStatusReply>,
    ) {
        if schedule_id != "email-poll" {
            let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
            return;
        }
        let Some(user_id) = context
            .user_id()
            .and_then(|value| u64::try_from(value).ok())
        else {
            let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
            return;
        };
        let snapshot = match self.store.runtime_schedule_snapshot(&schedule_id) {
            Ok(Some(snapshot)) => snapshot,
            Ok(None) => {
                let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
                return;
            }
            Err(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::Internal));
                return;
            }
        };
        if snapshot.owner_user_id.is_some_and(|owner| owner != user_id) {
            let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
            return;
        }
        let _ = reply.send(Ok(RuntimeScheduleStatusResponse {
            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
            ok: true,
            schedule_id,
            enabled: snapshot.desired_state == RuntimeScheduleDesiredState::Running,
        }));
    }

    fn handle_recall_reconcile(
        &mut self,
        context: AuthenticatedJobContext,
        request: RuntimeRecallReconcileRequest,
        reply: SyncSender<RecallReconcileReply>,
    ) {
        let Some(user_id) = context
            .user_id()
            .and_then(|value| u64::try_from(value).ok())
        else {
            let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
            return;
        };
        if request.validate().is_err() {
            let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
            return;
        }
        let desired_state = request.desired_state;
        let configuration = request.configuration.as_ref();
        let snapshot = match self.store.apply_runtime_service_intent(
            "recall",
            schedule_desired_state(desired_state),
            user_id,
            configuration,
            self.clock.now_ms(),
        ) {
            Ok(Some(snapshot)) => snapshot,
            Ok(None) => {
                let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
                return;
            }
            Err(StoreError::InvalidInput(_)) => {
                let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
                return;
            }
            Err(error) if error.is_database_busy() => {
                let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
                return;
            }
            Err(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::Internal));
                return;
            }
        };
        if let Some(previous) = self.pending_recall_reconcile.take() {
            let _ = previous
                .reply
                .send(Err(RuntimeServiceControlError::Conflict));
        }
        if let Some(pending) = self.pending_recall_acquire.as_mut() {
            if pending.decision_epoch != snapshot.decision_epoch {
                pending.superseded = true;
            }
        }
        if desired_state == RuntimeDesiredState::Running && self.recall_storage.issue().is_none() {
            let reset = self.store.durable_service_snapshot("recall").and_then(|service| {
                if service.status.state == RuntimeServiceState::Failed {
                    self.store.reset_durable_service_for_explicit_retry("recall", self.clock.now_ms())?;
                }
                Ok(())
            });
            if reset.is_err() {
                let _ = reply.send(Err(RuntimeServiceControlError::Internal));
                return;
            }
        }
        self.next_recall_attempt_ms = 0;
        self.pending_recall_reconcile = Some(PendingRecallReconcile {
            desired_state,
            decision_epoch: snapshot.decision_epoch,
            reply,
        });
    }

    fn handle_recall_status(
        &mut self,
        context: AuthenticatedJobContext,
        reply: SyncSender<RecallStatusReply>,
    ) {
        let Some(user_id) = context
            .user_id()
            .and_then(|value| u64::try_from(value).ok())
        else {
            let _ = reply.send(Err(RuntimeServiceControlError::InvalidRequest));
            return;
        };
        let intent = match self.store.runtime_schedule_snapshot("recall") {
            Ok(Some(snapshot)) if snapshot.kind == RuntimeScheduleKind::Service => snapshot,
            Ok(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
                return;
            }
            Err(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::Internal));
                return;
            }
        };
        let service = match self.store.durable_service_snapshot("recall") {
            Ok(snapshot) => snapshot,
            Err(_) => {
                let _ = reply.send(Err(RuntimeServiceControlError::Internal));
                return;
            }
        };
        let log_tail = recall_log_tail(&self.paths).unwrap_or_default();
        let response = RuntimeRecallStatusResponse {
            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
            ok: true,
            service_id: "recall".into(),
            desired_state: runtime_desired_state(intent.desired_state),
            service_state: service.status.state,
            owned_by_requester: intent.owner_user_id == Some(user_id),
            storage_issue: self.recall_storage.issue(),
            log_tail,
        };
        let _ = reply.send(Ok(response));
    }

    fn advance_service_retries(&mut self) -> Result<(), ServiceEngineError> {
        let now = Instant::now();
        let due = self.pending_service_retries.iter().filter_map(|(id, pending)| {
            (now >= pending.next_attempt || now >= pending.deadline).then(|| id.clone())
        }).collect::<Vec<_>>();
        for id in due {
            if let Some(pending) = self.pending_service_retries.remove(&id) {
                self.handle_retry(id, pending.reply, pending.deadline)?;
            }
        }
        Ok(())
    }

    fn handle_retry(
        &mut self,
        service_id: String,
        reply: SyncSender<RetryReply>,
        deadline: Instant,
    ) -> Result<(), ServiceEngineError> {
        if self.shutdown.is_requested() || Instant::now() >= deadline {
            let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
            return Ok(());
        }
        let definition = match self.registry.service(&service_id) {
            Ok(definition) => definition,
            Err(RegistryError::UnknownService(_)) => {
                let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        let startup_policy = definition.startup_policy;
        if !matches!(startup_policy, ServiceStartupPolicy::Eager | ServiceStartupPolicy::OnDemand) {
            let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
            return Ok(());
        }
        let before = self.store.durable_service_snapshot(&service_id)?;
        let retryable = matches!(
            before.status.state,
            RuntimeServiceState::AvailableButStopped
                | RuntimeServiceState::ResourceBlocked
                | RuntimeServiceState::InstallationUnavailable
                | RuntimeServiceState::Failed
        );
        if retryable {
            if let Err(error) = self.store.poll_durable_service_retry(&service_id, self.clock.now_ms()) {
                if error.is_database_busy() {
                    // Retain at most one request per registered service. Recheck
                    // its current state before retrying inside the UI deadline.
                    self.pending_service_retries.insert(service_id, PendingServiceRetry {
                        reply, deadline, next_attempt: Instant::now() + CONTROLLER_TICK,
                    });
                    return Ok(());
                }
                return Err(error.into());
            }
            // An on-demand retry clears the terminal failure only. Its next
            // real lease must still pass the ordinary dependency, installation,
            // and resource admission checks before creating a new process.
            if startup_policy == ServiceStartupPolicy::Eager {
                self.next_eager_attempt_ms.insert(service_id.clone(), self.clock.now_ms());
                self.drive_once(false)?;
            }
        }
        self.refresh_and_reconcile()?;
        let state = self
            .store
            .durable_service_snapshot(&service_id)?
            .status
            .state;
        let _ = reply.send(Ok(RuntimeServiceRetryResponse {
            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
            ok: true,
            service_id,
            accepted: retryable,
            state,
        }));
        Ok(())
    }

    fn handle_release(
        &mut self,
        lease_id: String,
        reply: SyncSender<ReleaseReply>,
    ) -> Result<(), ServiceEngineError> {
        let now_ms = self.clock.now_ms();
        self.prune_tombstones(now_ms);
        if self.try_release_held_lease(lease_id, PendingLeaseRelease::Explicit(reply), now_ms)? {
            self.drive_once(false)?;
        }
        Ok(())
    }

    fn try_release_held_lease(
        &mut self,
        lease_id: String,
        request: PendingLeaseRelease,
        now_ms: u64,
    ) -> Result<bool, ServiceEngineError> {
        let Some(mut held) = self.held_leases.remove(&lease_id) else {
            let PendingLeaseRelease::Explicit(reply) = request else {
                return Err(ServiceEngineError::Invariant("revoked service lease disappeared"));
            };
            if self.release_tombstones.contains_key(&lease_id) {
                let _ = reply.send(Ok(RuntimeServiceLeaseReleaseResponse {
                    ok: true,
                    released: false,
                }));
            } else {
                let _ = reply.send(Err(RuntimeServiceControlError::NotFound));
            }
            return Ok(false);
        };
        if held.pending_release.is_some() {
            self.held_leases.insert(lease_id, held);
            if let PendingLeaseRelease::Explicit(reply) = request {
                let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
            }
            return Ok(false);
        }
        let reason = match &request {
            PendingLeaseRelease::Explicit(_) => ServiceLeaseReleaseReason::Explicit,
            PendingLeaseRelease::Disconnect => ServiceLeaseReleaseReason::Disconnect,
        };
        let released = match self.store.release_durable_service_lease(&held.claim, reason, now_ms) {
            Ok(disposition) => disposition == ServiceLeaseReleaseDisposition::Released,
            Err(DurableServiceStoreError::LeaseNotFound(_)) => false,
            Err(error) if error.is_database_busy() => {
                // Keep the exact claim and the original responder. Never tell a
                // worker that its dependency was released before the commit.
                held.pending_release = Some(request);
                self.held_leases.insert(lease_id, held);
                return Ok(false);
            }
            Err(error) => {
                self.held_leases.insert(lease_id, held);
                if let PendingLeaseRelease::Explicit(reply) = request {
                    if let Some(control_error) = expected_release_error(&error) {
                        let _ = reply.send(Err(control_error));
                        return Ok(false);
                    }
                    let _ = reply.send(Err(RuntimeServiceControlError::Internal));
                }
                return Err(error.into());
            }
        };
        self.remember_release(lease_id, now_ms);
        if let Some(reply) = held.pending_reply.take() {
            let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
        }
        if let PendingLeaseRelease::Explicit(reply) = request {
            let _ = reply.send(Ok(RuntimeServiceLeaseReleaseResponse { ok: true, released }));
        }
        Ok(true)
    }

    fn begin_eager_start(
        &mut self,
        service_id: &str,
        bootstrap: bool,
    ) -> Result<(), ServiceEngineError> {
        let now_ms = self.clock.now_ms();
        let snapshot = self.store.durable_service_snapshot(service_id)?;
        if (service_state_requires_endpoint_reservation(snapshot.status.state)
            || snapshot_awaits_bounded_restart(&snapshot))
            && !self.try_retain_endpoint_reservation(service_id)?
        {
            self.next_eager_attempt_ms
                .insert(service_id.to_owned(), now_ms.saturating_add(1_000));
            return if bootstrap {
                Err(ServiceEngineError::RequiredServiceUnavailable(
                    service_id.to_owned(),
                ))
            } else {
                Ok(())
            };
        }
        let binding = self
            .bindings
            .get(service_id)
            .ok_or(ServiceEngineError::Invariant("service binding disappeared"))?;
        let start = AdmissionGovernor::for_runtime_mode(&self.store, self.mode)
            .begin_eager_durable_service_start(&binding.registration, &binding.admission, now_ms);
        if !bootstrap && matches!(&start, Err(error) if error.is_database_busy()) {
            self.next_eager_attempt_ms.insert(service_id.to_owned(), now_ms.saturating_add(1_000));
            return Ok(());
        }
        match start? {
            DurableServiceStartResult::Queued
            | DurableServiceStartResult::AlreadyStartingOrReady => {
                self.next_eager_attempt_ms.remove(service_id);
                Ok(())
            }
            DurableServiceStartResult::RestartDeferred(schedule) => {
                self.next_eager_attempt_ms
                    .insert(service_id.to_owned(), schedule.eligible_at_ms);
                Ok(())
            }
            DurableServiceStartResult::Denied(denial) => {
                // The store has durably projected this exact generation-less
                // denial as resource-blocked. It is non-retryable, so discard
                // any earlier local failure-backoff hint instead of turning a
                // status/controller tick into a one-second admission loop.
                self.next_eager_attempt_ms.remove(service_id);
                if bootstrap {
                    Err(ServiceEngineError::RequiredServiceUnavailable(
                        service_id.to_owned(),
                    ))
                } else {
                    let _bounded_evidence =
                        (denial.required_headroom_mb, denial.available_headroom_mb);
                    Ok(())
                }
            }
        }
    }

    fn drive_once(&mut self, draining: bool) -> Result<(), ServiceEngineError> {
        let now_ms = self.clock.now_ms();
        if !draining && Instant::now() >= self.next_timer_sweep {
            let ids = self.service_ids();
            let sweep = if JobStore::service_batching_enabled() {
                self.store.advance_durable_service_timers(&ids, now_ms)
            } else {
                ids.iter().try_for_each(|id| {
                    self.store.advance_durable_service_time(id, now_ms).map(|_| ())
                })
            };
            // A timer transaction can be retried from fresh snapshots. Do
            // not stop the controller or hold up polling supervised processes.
            match sweep {
                Ok(()) => self.timer_writer_busy = false,
                Err(error) if error.is_database_busy() => {
                    if !self.timer_writer_busy {
                        breadboard_runtime_core::runtime_log!(
                            "[runtime-services] service timer sweep deferred: database busy"
                        );
                        self.timer_writer_busy = true;
                    }
                }
                Err(error) => return Err(error.into()),
            }
            self.next_timer_sweep = Instant::now()
                .checked_add(SERVICE_TIMER_INTERVAL)
                .unwrap_or_else(Instant::now);
        }

        let writable = self.process_outbox(now_ms, draining)?;
        if writable && !draining {
            self.renew_runtime_owned_leases(now_ms)?;
        }
        let mut pass = ServiceSnapshotPass::default();
        let snapshots = pass.read(self)?;
        for service_id in self.service_ids() {
            let snapshot = snapshots
                .get(&service_id)
                .ok_or(ServiceEngineError::Invariant(
                    "dependency-ordered service snapshot disappeared",
                ))?;
            // Still observe running processes and drive an already-authorized
            // stop. Leave new start/ready transactions for a writable tick.
            if writable || matches!(snapshot.status.state,
                RuntimeServiceState::Ready | RuntimeServiceState::Busy | RuntimeServiceState::Stopping)
            {
                self.drive_retained_generation(&service_id, snapshot, now_ms)?;
            }
        }
        if !writable || !self.process_outbox(now_ms, draining)? {
            return Ok(());
        }
        if !draining {
            self.schedule_eager_restarts(now_ms, pass.read(self)?)?;
            // Eager admission takes its own fresh timestamp. Finishing a
            // failed preparation with the older tick timestamp would fail
            // the ledger's monotonicity check and quarantine the whole host.
            let admitted_at_ms = self.clock.now_ms();
            if !self.process_outbox(admitted_at_ms, false)? {
                return Ok(());
            }
        }
        self.reconcile_snapshots(pass.read(self)?)?;
        if !draining {
            self.advance_pending_service_acquires()?;
        }
        if !draining && self.shutdown.is_accepting_work() && !self.schedule_drive_active {
            self.schedule_drive_active = true;
            let schedule_now_ms = self.clock.now_ms();
            let schedule_result = self.drive_runtime_schedules(schedule_now_ms);
            self.schedule_drive_active = false;
            schedule_result?;
        }
        self.prune_tombstones(now_ms);
        Ok(())
    }

    fn defer_service_acquire(&mut self, pending: PendingServiceAcquire) {
        if self.pending_service_acquires.len() >= MAX_PENDING_SERVICE_ACQUIRES
            || !service_acquire_wait_fits_deadline(pending.wait, self.clock.now_ms(), Instant::now(), pending.deadline)
        {
            let _ = pending.reply.send_control(Err(pending.wait.deadline_error()));
            return;
        }
        self.pending_service_acquires.push_back(pending);
    }

    fn advance_pending_service_acquires(&mut self) -> Result<(), ServiceEngineError> {
        // Recheck a bounded slice without blocking this controller or holding
        // a store mutex during recovery. Using the original authority makes
        // every new acquisition pass the same ownership and admission checks.
        let now_ms = self.clock.now_ms();
        let count = self.pending_service_acquires.len().min(MAX_SERVICE_ACQUIRE_RECHECKS_PER_TICK);
        for _ in 0..count {
            let pending = self.pending_service_acquires.pop_front().expect("counted service waiter");
            if self.shutdown.is_requested() {
                let _ = pending.reply.send_control(Err(RuntimeServiceControlError::Unavailable));
                continue;
            }
            if Instant::now() >= pending.deadline {
                let _ = pending.reply.send_control(Err(pending.wait.deadline_error()));
                continue;
            }
            if matches!(pending.wait, ServiceAcquireWait::Recovery { eligible_at_ms, .. } if now_ms < eligible_at_ms) {
                self.pending_service_acquires.push_back(pending);
                continue;
            }
            let owner_current = match &pending.owner {
                HeldLeaseOwner::DashboardGeneration(generation) => {
                    let dashboard = self.store.durable_service_snapshot("dashboard")?;
                    dashboard_generation_can_own_lease(dashboard.generation, dashboard.status.state, *generation)
                }
                HeldLeaseOwner::RuntimeGateway { schedule_id, decision_epoch } => self.store
                    .runtime_schedule_snapshot(schedule_id)?.is_some_and(|schedule| {
                        schedule.kind == RuntimeScheduleKind::Gateway
                            && schedule.decision_epoch == *decision_epoch
                            && schedule.desired_state == RuntimeScheduleDesiredState::Running
                    }),
                HeldLeaseOwner::RuntimeServiceIntent { service_id, decision_epoch } => self.store
                    .runtime_schedule_snapshot(service_id)?.is_some_and(|schedule| {
                        schedule.kind == RuntimeScheduleKind::Service
                            && schedule.decision_epoch == *decision_epoch
                            && schedule.desired_state == RuntimeScheduleDesiredState::Running
                    }),
                HeldLeaseOwner::WorkerInstance { .. } => true, // Revalidated in the acquisition transaction below.
            };
            if !owner_current {
                let _ = pending.reply.send_control(Err(RuntimeServiceControlError::Unavailable));
                continue;
            }
            if let ServiceAcquireWait::IdleStop(stopping_generation) = pending.wait {
                let service = self.store.durable_service_snapshot(pending.authority.service_id())?;
                if service.status.state == RuntimeServiceState::Stopping && service.generation != stopping_generation {
                    let _ = pending.reply.send_control(Err(RuntimeServiceControlError::Unavailable));
                    continue;
                }
            }
            self.begin_owned_acquire_with_deadline(
                pending.authority, pending.owner, pending.reply, Some(pending.deadline),
                pending.cold_start_reacquire_used, false,
            )?;
        }
        Ok(())
    }

    fn drive_runtime_schedules(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        // A writer can arrive after the outbox poll. Re-read the durable
        // bindings next tick. Both submission keys are stable across a
        // failed bind (decision epoch or pending due time). Do not retry
        // the acquisition/release side effects below through this path.
        let progress = self
            .start_due_reconciliations(now_ms)
            .and_then(|()| self.advance_reconciliations(now_ms))
            .and_then(|()| self.advance_fixed_occurrences(now_ms));
        match progress {
            Ok(()) => {}
            Err(ServiceEngineError::JobStore(error)) if error.is_database_busy() => return Ok(()),
            Err(error) => return Err(error),
        }
        self.reconcile_gateway_desired_leases(now_ms)?;
        self.advance_pending_gateway_acquires(now_ms)?;
        self.reconcile_recall_desired_lease(now_ms)?;
        self.advance_pending_recall_acquire(now_ms)?;
        Ok(())
    }

    fn start_due_reconciliations(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        let due = self
            .startup_reconcile_due_ms
            .iter()
            .filter(|(_, due)| now_ms >= **due)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for schedule_id in due {
            self.store.begin_runtime_schedule_reconciliation(
                &schedule_id,
                RuntimeReconcileTrigger::Startup,
                None,
                None,
                now_ms,
            )?;
            self.startup_reconcile_due_ms.remove(&schedule_id);
        }
        Ok(())
    }

    fn advance_reconciliations(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        let snapshots = self.store.runtime_schedule_snapshots()?;
        let mut advanced = 0usize;
        for snapshot in snapshots {
            if advanced >= MAX_SCHEDULE_ACTIONS_PER_TICK {
                break;
            }
            let (Some(trigger), Some(epoch)) = (
                snapshot.reconcile_trigger,
                (snapshot.reconcile_trigger.is_some()).then_some(snapshot.decision_epoch),
            ) else {
                continue;
            };
            let context = match trigger {
                RuntimeReconcileTrigger::Startup => self.scheduler_context.clone(),
                RuntimeReconcileTrigger::Explicit => {
                    let Some(user_id) = snapshot.reconcile_owner_user_id else {
                        return Err(ServiceEngineError::Invariant(
                            "explicit schedule reconciliation lost its owner",
                        ));
                    };
                    let user_id = i64::try_from(user_id).map_err(|_| {
                        ServiceEngineError::Invariant("schedule owner exceeded authenticated range")
                    })?;
                    self.scheduler_authority
                        .trusted_user_context(user_id)
                        .map_err(|_| ServiceEngineError::Invariant("schedule owner was invalid"))?
                }
            };
            let job_id = if let Some(job_id) = snapshot.reconcile_job_id.clone() {
                job_id
            } else {
                let payload = reconciliation_payload(&snapshot)?;
                let Some(job) = admitted_schedule_job(self.registry.submit_runtime_job(
                    &self.store,
                    &self.paths,
                    &self.scheduler_authority,
                    &context,
                    &payload,
                ))?
                else {
                    return Ok(());
                };
                self.store.bind_runtime_schedule_reconciliation_job(
                    &snapshot.schedule_id,
                    epoch,
                    &job.job_id,
                    now_ms,
                )?;
                advanced += 1;
                job.job_id
            };
            let replay = self
                .store
                .replay_job_events_snapshot(&context, &job_id, 0, 1)?;
            if !replay.job.state.is_terminal() || !replay.public_event_stream_sealed {
                continue;
            }
            advanced += 1;
            if replay.job.state == JobState::Succeeded {
                let result = match self.registry.read_runtime_job_result(
                    &self.paths,
                    &self.scheduler_authority,
                    &context,
                    &replay.job,
                    MAX_BACKGROUND_RESULT_BYTES,
                ) {
                    Ok(bytes) => serde_json::from_slice::<BackgroundResultEnvelope>(&bytes)
                        .ok()
                        .filter(|envelope| envelope.matches_job(&replay.job))
                        .map(|envelope| envelope.result)
                        .filter(|result| result.matches_schedule(&snapshot)),
                    Err(RegistryError::Path(error)) if invalid_result_file(&error) => None,
                    Err(error) => return Err(error.into()),
                };
                if let Some(result) = result {
                    self.apply_reconciliation_result(result, now_ms)?;
                    continue;
                }
            }
            // Preserve the last applied decision. Only the exact failed
            // attempt can clear its binding and schedule a fresh read.
            let current = self.store.fail_runtime_schedule_reconciliation(
                &snapshot.schedule_id,
                epoch,
                &job_id,
                now_ms,
            )?;
            self.fail_reconcile_reply(&snapshot.schedule_id, epoch);
            if current {
                if replay.job.state == JobState::Succeeded {
                    breadboard_runtime_core::runtime_log!(
                        "[runtime-services] schedule={} epoch={} rejected invalid worker result",
                        snapshot.schedule_id,
                        epoch
                    );
                }
                self.startup_reconcile_due_ms
                    .insert(snapshot.schedule_id, now_ms.saturating_add(60_000));
            }
        }
        Ok(())
    }

    fn apply_reconciliation_result(
        &mut self,
        result: BackgroundReconcileResult,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        match result {
            BackgroundReconcileResult::RuntimeServiceReconciliation {
                service_id,
                gateway,
                decision_epoch,
                desired_state,
                owner_user_id,
                reason: _,
            } => {
                let applied = self.store.apply_runtime_schedule_reconciliation(
                    &service_id,
                    decision_epoch,
                    schedule_desired_state(desired_state),
                    owner_user_id,
                    None,
                    None,
                    now_ms,
                )?;
                if !applied {
                    self.fail_reconcile_reply(&service_id, decision_epoch);
                    return Ok(());
                }
                if desired_state == RuntimeDesiredState::Stopped {
                    self.stop_gateway_lease(&service_id)?;
                    if let Some(PendingReconcileReply::Gateway { reply, .. }) = self
                        .pending_reconcile_replies
                        .remove(&(service_id.clone(), decision_epoch))
                    {
                        let _ = reply.send(Ok(RuntimeGatewayReconcileResponse {
                            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
                            ok: true,
                            gateway,
                            desired_state,
                            service_state: RuntimeGatewayServiceState::Stopped,
                        }));
                    }
                }
            }
            BackgroundReconcileResult::RuntimeScheduleReconciliation {
                schedule_id,
                decision_epoch,
                desired_state,
                owner_user_id,
                initial_delay_ms,
                interval_ms,
                reason: _,
            } => {
                let applied = self.store.apply_runtime_schedule_reconciliation(
                    &schedule_id,
                    decision_epoch,
                    schedule_desired_state(desired_state),
                    owner_user_id,
                    Some(initial_delay_ms),
                    Some(interval_ms),
                    now_ms,
                )?;
                if !applied {
                    self.fail_reconcile_reply(&schedule_id, decision_epoch);
                    return Ok(());
                }
                if let Some(PendingReconcileReply::Schedule {
                    desired_state: requested,
                    reply,
                }) = self
                    .pending_reconcile_replies
                    .remove(&(schedule_id.clone(), decision_epoch))
                {
                    if requested != desired_state {
                        let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
                    } else {
                        let _ = reply.send(Ok(RuntimeScheduleReconcileResponse {
                            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
                            ok: true,
                            schedule_id,
                            desired_state,
                            schedule_state: match desired_state {
                                RuntimeDesiredState::Running => {
                                    RuntimeScheduleControlState::Enabled
                                }
                                RuntimeDesiredState::Stopped => {
                                    RuntimeScheduleControlState::Disabled
                                }
                            },
                        }));
                    }
                }
            }
        }
        Ok(())
    }

    fn advance_fixed_occurrences(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        let snapshots = self.store.runtime_schedule_snapshots()?;
        let mut advanced = 0usize;
        for snapshot in snapshots.iter().filter(|snapshot| {
            snapshot.kind != RuntimeScheduleKind::Gateway && snapshot.inflight_job_id.is_some()
        }) {
            if advanced >= MAX_SCHEDULE_ACTIONS_PER_TICK {
                return Ok(());
            }
            let job_id = snapshot
                .inflight_job_id
                .as_deref()
                .expect("filtered inflight job");
            let replay =
                self.store
                    .replay_job_events_snapshot(&self.scheduler_context, job_id, 0, 1)?;
            if replay.job.state.is_terminal() && replay.public_event_stream_sealed {
                self.store.complete_runtime_schedule_occurrence(
                    &snapshot.schedule_id,
                    job_id,
                    now_ms,
                )?;
                advanced += 1;
            }
        }
        while advanced < MAX_SCHEDULE_ACTIONS_PER_TICK {
            let Some(occurrence) = self.store.claim_due_runtime_schedule(now_ms)? else {
                break;
            };
            let payload = occurrence_payload(&occurrence)?;
            let submission = if occurrence.schedule_id == "learn-recovery" {
                self.registry.submit_job(
                    &self.store,
                    &self.paths,
                    &self.scheduler_context,
                    &payload,
                )
            } else {
                self.registry.submit_runtime_job(
                    &self.store,
                    &self.paths,
                    &self.scheduler_authority,
                    &self.scheduler_context,
                    &payload,
                )
            };
            let Some(job) = admitted_schedule_job(submission)? else { return Ok(()); };
            self.store
                .bind_runtime_schedule_occurrence_job(&occurrence, &job.job_id, now_ms)?;
            advanced += 1;
        }
        Ok(())
    }

    fn reconcile_gateway_desired_leases(&mut self, _now_ms: u64) -> Result<(), ServiceEngineError> {
        for snapshot in self
            .store
            .runtime_schedule_snapshots()?
            .into_iter()
            .filter(|snapshot| snapshot.kind == RuntimeScheduleKind::Gateway)
        {
            if let Some(lease_id) = self.gateway_lease_ids.get(&snapshot.schedule_id) {
                if !self.held_leases.contains_key(lease_id) {
                    self.gateway_lease_ids.remove(&snapshot.schedule_id);
                }
            }
            match snapshot.desired_state {
                RuntimeScheduleDesiredState::Stopped => {
                    self.stop_gateway_lease(&snapshot.schedule_id)?;
                }
                RuntimeScheduleDesiredState::Running => {
                    // The last applied state belongs to the previous epoch
                    // until this worker validates the new owner's request.
                    if snapshot.reconcile_trigger.is_none()
                        && !self.gateway_lease_ids.contains_key(&snapshot.schedule_id)
                        && !self
                            .pending_gateway_acquires
                            .contains_key(&snapshot.schedule_id)
                    {
                        let gateway = gateway_for_schedule(&snapshot.schedule_id)?;
                        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
                        self.begin_owned_acquire(
                            OwnedServiceAcquireAuthority::Independent(snapshot.schedule_id.clone()),
                            HeldLeaseOwner::RuntimeGateway {
                                schedule_id: snapshot.schedule_id.clone(),
                                decision_epoch: snapshot.decision_epoch,
                            },
                            AcquireReplySender::Standard(reply_tx),
                        )?;
                        let explicit_reply = self
                            .pending_reconcile_replies
                            .remove(&(snapshot.schedule_id.clone(), snapshot.decision_epoch))
                            .and_then(|pending| match pending {
                                PendingReconcileReply::Gateway {
                                    gateway: expected_gateway,
                                    desired_state,
                                    reply,
                                } if expected_gateway == gateway
                                    && desired_state == RuntimeDesiredState::Running =>
                                {
                                    Some(reply)
                                }
                                other => {
                                    self.pending_reconcile_replies.insert(
                                        (snapshot.schedule_id.clone(), snapshot.decision_epoch),
                                        other,
                                    );
                                    None
                                }
                            });
                        self.pending_gateway_acquires.insert(
                            snapshot.schedule_id.clone(),
                            PendingGatewayAcquire {
                                gateway,
                                desired_state: RuntimeDesiredState::Running,
                                decision_epoch: snapshot.decision_epoch,
                                receiver: reply_rx,
                                reply: explicit_reply,
                                superseded: false,
                            },
                        );
                    }
                }
            }
        }
        Ok(())
    }

    fn advance_pending_gateway_acquires(&mut self, _now_ms: u64) -> Result<(), ServiceEngineError> {
        let schedule_ids = self
            .pending_gateway_acquires
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        for schedule_id in schedule_ids {
            let result = {
                let pending = self
                    .pending_gateway_acquires
                    .get(&schedule_id)
                    .expect("observed pending acquire remains present");
                pending.receiver.try_recv()
            };
            let result = match result {
                Ok(result) => result,
                Err(mpsc::TryRecvError::Empty) => continue,
                Err(mpsc::TryRecvError::Disconnected) => {
                    Err(RuntimeServiceControlError::Unavailable)
                }
            };
            let mut pending = self
                .pending_gateway_acquires
                .remove(&schedule_id)
                .expect("observed pending acquire remains present");
            let snapshot = self.store.runtime_schedule_snapshot(&schedule_id)?.ok_or(
                ServiceEngineError::Invariant("gateway schedule disappeared"),
            )?;
            match result {
                Ok(acquired)
                    if !pending.superseded
                        && snapshot.decision_epoch == pending.decision_epoch
                        && snapshot.desired_state == RuntimeScheduleDesiredState::Running =>
                {
                    self.gateway_lease_ids
                        .insert(schedule_id.clone(), acquired.lease_id);
                    if let Some(reply) = pending.reply.take() {
                        let _ = reply.send(Ok(RuntimeGatewayReconcileResponse {
                            protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
                            ok: true,
                            gateway: pending.gateway,
                            desired_state: pending.desired_state,
                            service_state: RuntimeGatewayServiceState::Healthy,
                        }));
                    }
                }
                Ok(acquired) => {
                    let (reply_tx, _reply_rx) = mpsc::sync_channel(1);
                    self.handle_release(acquired.lease_id, reply_tx)?;
                    if let Some(reply) = pending.reply.take() {
                        let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
                    }
                }
                Err(error) => {
                    if let Some(reply) = pending.reply.take() {
                        let _ = reply.send(Err(error));
                    }
                }
            }
        }
        Ok(())
    }

    fn stop_gateway_lease(&mut self, schedule_id: &str) -> Result<(), ServiceEngineError> {
        if let Some(pending) = self.pending_gateway_acquires.get_mut(schedule_id) {
            pending.superseded = true;
            if let Some(reply) = pending.reply.take() {
                let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
            }
        }
        if let Some(lease_id) = self.gateway_lease_ids.remove(schedule_id) {
            let (reply_tx, _reply_rx) = mpsc::sync_channel(1);
            self.handle_release(lease_id, reply_tx)?;
        }
        Ok(())
    }

    fn reconcile_recall_desired_lease(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        let intent = self.store.runtime_schedule_snapshot("recall")?.ok_or(
            ServiceEngineError::Invariant("Recall service intent disappeared"),
        )?;
        if intent.kind != RuntimeScheduleKind::Service {
            return Err(ServiceEngineError::Invariant(
                "Recall desired state was not registered as a service intent",
            ));
        }
        if self
            .recall_lease_id
            .as_ref()
            .is_some_and(|lease_id| !self.held_leases.contains_key(lease_id))
        {
            self.recall_lease_id = None;
        }
        let held_epoch = self.recall_lease_id.as_ref().and_then(|lease_id| {
            self.held_leases
                .get(lease_id)
                .and_then(|held| match &held.owner {
                    HeldLeaseOwner::RuntimeServiceIntent {
                        service_id,
                        decision_epoch,
                    } if service_id == "recall" => Some(*decision_epoch),
                    _ => None,
                })
        });
        if held_epoch.is_some_and(|epoch| epoch != intent.decision_epoch) {
            self.recall_restart_barrier_epoch = Some(intent.decision_epoch);
            self.stop_recall_lease()?;
        }
        if self
            .pending_recall_acquire
            .as_ref()
            .is_some_and(|pending| pending.decision_epoch != intent.decision_epoch)
        {
            self.recall_restart_barrier_epoch = Some(intent.decision_epoch);
            if let Some(pending) = self.pending_recall_acquire.as_mut() {
                pending.superseded = true;
            }
            self.stop_recall_lease()?;
        }

        match intent.desired_state {
            RuntimeScheduleDesiredState::Stopped => {
                self.recall_restart_barrier_epoch = None;
                self.stop_recall_lease()?;
                let snapshot = self.store.durable_service_snapshot("recall")?;
                if recall_service_has_no_resident_tree(snapshot.status.state) {
                    if let Some(pending) = self.pending_recall_reconcile.take() {
                        if pending.decision_epoch == intent.decision_epoch
                            && pending.desired_state == RuntimeDesiredState::Stopped
                        {
                            let _ = pending.reply.send(Ok(RuntimeRecallReconcileResponse {
                                protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
                                ok: true,
                                service_id: "recall".into(),
                                desired_state: RuntimeDesiredState::Stopped,
                                service_state: RuntimeRecallReconcileServiceState::Stopped,
                            }));
                        } else {
                            let _ = pending
                                .reply
                                .send(Err(RuntimeServiceControlError::Conflict));
                        }
                    }
                }
            }
            RuntimeScheduleDesiredState::Running => {
                if intent.launch_configuration.is_none()
                    || intent.configuration_fingerprint.is_none()
                {
                    return Err(ServiceEngineError::Invariant(
                        "Recall running intent lost its launch policy",
                    ));
                }
                let snapshot = self.store.durable_service_snapshot("recall")?;
                let previous_issue = self.recall_storage.issue();
                let offline = recall_service_has_no_resident_tree(snapshot.status.state);
                self.recall_storage.tick(
                    &self.paths,
                    now_ms,
                    matches!(snapshot.status.state, RuntimeServiceState::Ready | RuntimeServiceState::Busy),
                    offline,
                );
                if self.recall_storage.issue().is_some() {
                    self.stop_recall_lease()?;
                    if let Some(pending) = self.pending_recall_reconcile.take() {
                        let _ = pending.reply.send(Err(RuntimeServiceControlError::Unavailable));
                    }
                    return Ok(());
                }
                if previous_issue.is_some() {
                    if snapshot.status.state == RuntimeServiceState::Failed {
                        self.store.reset_durable_service_for_explicit_retry("recall", now_ms)?;
                    }
                    self.next_recall_attempt_ms = 0;
                }
                // Recording is durable user intent. A failed generation (most
                // often a launch refused or killed under Windows commit
                // pressure) must not leave capture off until someone presses
                // Start: retry with a doubling backoff, reset once healthy.
                match snapshot.status.state {
                    RuntimeServiceState::Ready | RuntimeServiceState::Busy => {
                        self.recall_recovery = RecallRecovery::default();
                    }
                    RuntimeServiceState::Failed => {
                        if self.recall_recovery.due_ms == 0 {
                            self.recall_recovery.schedule(now_ms);
                        } else if now_ms >= self.recall_recovery.due_ms {
                            match self.store.reset_durable_service_for_explicit_retry("recall", now_ms) {
                                Ok(_) => self.next_recall_attempt_ms = 0,
                                Err(error) => {
                                    breadboard_runtime_core::runtime_log!("[recall] automatic retry deferred: {error}");
                                }
                            }
                            self.recall_recovery.due_ms = 0;
                            self.recall_recovery.backoff();
                        }
                    }
                    _ => {}
                }
                if !advance_recall_restart_barrier(
                    &mut self.recall_restart_barrier_epoch,
                    intent.decision_epoch,
                    snapshot.status.state,
                ) {
                    return Ok(());
                }
                if self.recall_lease_id.is_some()
                    && matches!(
                        snapshot.status.state,
                        RuntimeServiceState::Ready | RuntimeServiceState::Busy
                    )
                {
                    if let Some(pending) = self.pending_recall_reconcile.take() {
                        if pending.decision_epoch == intent.decision_epoch
                            && pending.desired_state == RuntimeDesiredState::Running
                        {
                            let _ = pending.reply.send(Ok(RuntimeRecallReconcileResponse {
                                protocol_version: RUNTIME_CONTROL_PROTOCOL_VERSION,
                                ok: true,
                                service_id: "recall".into(),
                                desired_state: RuntimeDesiredState::Running,
                                service_state: RuntimeRecallReconcileServiceState::Healthy,
                            }));
                        } else {
                            let _ = pending
                                .reply
                                .send(Err(RuntimeServiceControlError::Conflict));
                        }
                    }
                } else if self.recall_lease_id.is_none()
                    && self.pending_recall_acquire.is_none()
                    && now_ms >= self.next_recall_attempt_ms
                    && snapshot.status.state != RuntimeServiceState::Stopping
                {
                    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
                    self.begin_owned_acquire(
                        OwnedServiceAcquireAuthority::Independent("recall".into()),
                        HeldLeaseOwner::RuntimeServiceIntent {
                            service_id: "recall".into(),
                            decision_epoch: intent.decision_epoch,
                        },
                        AcquireReplySender::Standard(reply_tx),
                    )?;
                    self.pending_recall_acquire = Some(PendingRecallAcquire {
                        decision_epoch: intent.decision_epoch,
                        receiver: reply_rx,
                        superseded: false,
                    });
                }
            }
        }
        Ok(())
    }

    fn advance_pending_recall_acquire(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        let Some(pending) = self.pending_recall_acquire.as_ref() else {
            return Ok(());
        };
        let result = match pending.receiver.try_recv() {
            Ok(result) => result,
            Err(mpsc::TryRecvError::Empty) => return Ok(()),
            Err(mpsc::TryRecvError::Disconnected) => Err(RuntimeServiceControlError::Unavailable),
        };
        let pending = self
            .pending_recall_acquire
            .take()
            .expect("observed Recall acquire remains pending");
        let intent = self.store.runtime_schedule_snapshot("recall")?.ok_or(
            ServiceEngineError::Invariant("Recall service intent disappeared"),
        )?;
        match result {
            Ok(acquired)
                if !pending.superseded
                    && intent.desired_state == RuntimeScheduleDesiredState::Running
                    && intent.decision_epoch == pending.decision_epoch =>
            {
                self.recall_lease_id = Some(acquired.lease_id);
                self.next_recall_attempt_ms = 0;
            }
            Ok(acquired) => {
                let (reply_tx, _reply_rx) = mpsc::sync_channel(1);
                self.handle_release(acquired.lease_id, reply_tx)?;
            }
            Err(error) => {
                self.next_recall_attempt_ms = now_ms.saturating_add(30_000);
                if let Some(pending_reply) = self.pending_recall_reconcile.take() {
                    if pending_reply.decision_epoch == pending.decision_epoch {
                        let _ = pending_reply.reply.send(Err(error));
                    } else {
                        self.pending_recall_reconcile = Some(pending_reply);
                    }
                }
            }
        }
        Ok(())
    }

    fn stop_recall_lease(&mut self) -> Result<(), ServiceEngineError> {
        if let Some(pending) = self.pending_recall_acquire.as_mut() {
            pending.superseded = true;
        }
        let mut lease_ids = self
            .held_leases
            .iter()
            .filter_map(|(lease_id, held)| match &held.owner {
                HeldLeaseOwner::RuntimeServiceIntent { service_id, .. }
                    if service_id == "recall" =>
                {
                    Some(lease_id.clone())
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        if let Some(lease_id) = self.recall_lease_id.take() {
            if !lease_ids.contains(&lease_id) {
                lease_ids.push(lease_id);
            }
        }
        for lease_id in lease_ids {
            if self.held_leases.contains_key(&lease_id) {
                let (reply_tx, _reply_rx) = mpsc::sync_channel(1);
                self.handle_release(lease_id, reply_tx)?;
            }
        }
        Ok(())
    }

    fn renew_runtime_owned_leases(&mut self, now_ms: u64) -> Result<(), ServiceEngineError> {
        let lease_ids = self
            .held_leases
            .iter()
            .filter(|(_, held)| held.pending_release.is_none()
                && !matches!(held.owner, HeldLeaseOwner::DashboardGeneration(_)))
            .map(|(lease_id, _)| lease_id.clone())
            .collect::<Vec<_>>();
        for lease_id in lease_ids {
            let Some(held) = self.held_leases.get_mut(&lease_id) else {
                continue;
            };
            let maximum_lease_ms = self
                .registry
                .service(held.claim.service_id())?
                .maximum_lease_ms;
            let renewal_lead_ms = (maximum_lease_ms / 2).max(1);
            if held.claim.expires_at_ms().saturating_sub(now_ms) > renewal_lead_ms {
                continue;
            }
            match self.store.renew_durable_service_lease(&mut held.claim, now_ms) {
                Ok(_) => {}
                Err(error) if error.is_database_busy() => break,
                // The ledger already released it (its process exited). A
                // released lease is not renewable, and treating that as fatal
                // shut the whole runtime down (exit 70) three times on
                // 2026-11-18. Drop it; the owner's reconcile re-acquires.
                Err(DurableServiceStoreError::LeaseNotFound(_)) => {
                    if let Some(mut held) = self.held_leases.remove(&lease_id) {
                        if let Some(reply) = held.pending_reply.take() {
                            let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
                        }
                    }
                    self.remember_release(lease_id, now_ms);
                }
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    fn fail_reconcile_reply(&mut self, schedule_id: &str, epoch: u64) {
        if let Some(pending) = self
            .pending_reconcile_replies
            .remove(&(schedule_id.to_owned(), epoch))
        {
            match pending {
                PendingReconcileReply::Gateway { reply, .. } => {
                    let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
                }
                PendingReconcileReply::Schedule { reply, .. } => {
                    let _ = reply.send(Err(RuntimeServiceControlError::Unavailable));
                }
            }
        }
    }

    fn supersede_older_reconciliations(&mut self, schedule_id: &str) {
        // Only a committed explicit decision can cancel an earlier reply
        // or a scheduled startup read. A refused write changes neither.
        self.startup_reconcile_due_ms.remove(schedule_id);
        if let Some(pending) = self.pending_gateway_acquires.get_mut(schedule_id) {
            pending.superseded = true;
            if let Some(reply) = pending.reply.take() {
                let _ = reply.send(Err(RuntimeServiceControlError::Conflict));
            }
        }
        let keys = self
            .pending_reconcile_replies
            .keys()
            .filter(|(candidate, _)| candidate == schedule_id)
            .cloned()
            .collect::<Vec<_>>();
        for (candidate, epoch) in keys {
            self.fail_reconcile_reply(&candidate, epoch);
        }
    }

    // False defers new work until SQLite is writable. After claiming, only
    // transitions which return the complete unacknowledged request may wait.
    // Once a process can exist the core retains its generation instead.
    fn process_outbox(&mut self, now_ms: u64, draining: bool) -> Result<bool, ServiceEngineError> {
        if self.quarantined_intent.is_some() {
            return Err(ServiceEngineError::Invariant(
                "a quarantined service intent remains unresolved",
            ));
        }
        for _ in 0..MAX_INTENTS_PER_TICK {
            let mut prepared = None;
            let claimed = if let Some(waiting) = self.deferred_intent.take() {
                match self.store.poll_unacknowledged_service_intent(waiting.claim(), now_ms) {
                    Ok(false) => continue, // Expired or superseded by shutdown.
                    Ok(true) => {}
                    Err(error) if error.is_database_busy() => {
                        self.deferred_intent = Some(waiting);
                        return Ok(false);
                    }
                    Err(error) => {
                        self.quarantined_intent = Some(waiting);
                        return Err(error.into());
                    }
                }
                match waiting {
                    HeldServiceIntent::Launch(claim, request) => {
                        prepared = Some(request);
                        Some(claim)
                    }
                    HeldServiceIntent::Claim(claim) => {
                        if let ServiceLeaseAction::StartTree { service_id, generation } = claim.action().clone() {
                            // Preparation already failed. Only its atomic
                            // disposition is outstanding, never a launch.
                            self.finish_start_preparation_failure(claim, &service_id, generation, now_ms)?;
                            continue;
                        }
                        Some(claim)
                    }
                }
            } else if draining {
                self.store.claim_next_durable_service_intent(OUTBOX_CLAIM_TTL_MS, now_ms)?
            } else {
                match self.store.poll_next_durable_service_intent(OUTBOX_CLAIM_TTL_MS, now_ms) {
                    Err(error) if error.is_database_busy() => return Ok(false),
                    result => result?,
                }
            };
            let Some(claim) = claimed else {
                return Ok(true);
            };
            match claim.action().clone() {
                ServiceLeaseAction::StartTree {
                    service_id,
                    generation,
                } => {
                    if draining {
                        self.quarantined_intent = Some(HeldServiceIntent::Claim(claim));
                        return Err(ServiceEngineError::Invariant(
                            "shutdown observed an unsuperseded service start intent",
                        ));
                    }
                    let preparation = prepared.map(Ok).unwrap_or_else(|| self.prepare_launch(&service_id));
                    if self.clock.now_ms() >= claim.claim_expires_at_ms() {
                        // Slow file checks can outlive a claim. Only a fresh
                        // epoch may authorize a launch on the next tick.
                        return Ok(false);
                    }
                    let request = match preparation {
                        Ok(request) => request,
                        Err(error) => {
                            // The durable row only records that prerequisites
                            // were unavailable; the reason lives here so a
                            // failed dependency is attributable from the log.
                            breadboard_runtime_core::runtime_log!(
                                "[runtime-services] service={service_id} generation={generation} \
                                 launch preparation failed: {error}{}",
                                self.describe_missing_install_probes(&service_id),
                            );
                            self.finish_start_preparation_failure(
                                claim,
                                &service_id,
                                generation,
                                now_ms,
                            )?;
                            continue;
                        }
                    };
                    if let Err(error) = self.release_endpoint_for_launch(&service_id) {
                        breadboard_runtime_core::runtime_log!(
                            "[runtime-services] service={service_id} generation={generation} \
                             loopback endpoint release failed: {error}",
                        );
                        drop(request);
                        self.finish_start_preparation_failure(
                            claim,
                            &service_id,
                            generation,
                            now_ms,
                        )?;
                        continue;
                    }
                    match self.store.acknowledge_and_launch_durable_service_start(
                        claim,
                        now_ms,
                        &self.generation,
                        request,
                    ) {
                        Ok(ServiceLaunchRetentionDisposition::Retained) => {
                            self.next_readiness_probe
                                .insert((service_id, generation), Instant::now());
                        }
                        Ok(ServiceLaunchRetentionDisposition::DuplicateQuarantined) => {
                            return Err(ServiceEngineError::Invariant(
                                "duplicate service process authority was quarantined",
                            ));
                        }
                        Err(error) => {
                            let (claim, request, source) = error.into_parts();
                            if source.is_database_busy() {
                                self.deferred_intent = Some(HeldServiceIntent::Launch(claim, request));
                                let _reserved = self.try_retain_endpoint_reservation(&service_id)?;
                                return Ok(false);
                            }
                            self.quarantined_intent =
                                Some(HeldServiceIntent::Launch(claim, request));
                            return Err(source.into());
                        }
                    }
                }
                ServiceLeaseAction::StopTree {
                    service_id,
                    generation,
                    ..
                } => {
                    match self
                        .store
                        .acknowledge_and_bind_retained_durable_service_stop(claim, now_ms, false)
                    {
                        Ok((_, RetainedServiceStopProgress::DuplicateQuarantined)) => {
                            return Err(ServiceEngineError::Invariant(
                                "duplicate service stop authority was quarantined",
                            ));
                        }
                        Ok((_, _)) => {
                            self.stops
                                .entry((service_id, generation))
                                .or_insert(StopProgress {
                                    started_at: Instant::now(),
                                    force_sent: false,
                                });
                        }
                        Err(error) => {
                            let (claim, source) = error.into_parts();
                            if source.is_database_busy() {
                                self.deferred_intent = Some(HeldServiceIntent::Claim(claim));
                                return Ok(false);
                            }
                            self.quarantined_intent = Some(HeldServiceIntent::Claim(claim));
                            return Err(source.into());
                        }
                    }
                }
            }
        }
        Ok(self.deferred_intent.is_none())
    }

    fn prepare_launch(&self, service_id: &str) -> Result<ServiceLaunchRequest, ServiceEngineError> {
        if service_id == "recall" && self.recall_storage.issue().is_some() {
            return Err(ServiceEngineError::RequiredServiceUnavailable(service_id.into()));
        }
        let definition = self.registry.service(service_id)?;
        let profile = definition
            .launch_profile(self.mode)
            .ok_or(ServiceEngineError::Invariant(
                "validated service mode lost its launch profile",
            ))?;
        self.environments
            .validate_service_installation(service_id, &self.paths)?;
        let environment = self
            .environments
            .prepare_for_launch_profile(service_id, profile)?;
        let port = self.endpoints.port_for(profile.environment_source).get();
        let recall_configuration = if service_id == "recall" {
            let intent = self.store.runtime_schedule_snapshot("recall")?.ok_or(
                ServiceEngineError::Invariant("Recall service intent disappeared before launch"),
            )?;
            if intent.kind != RuntimeScheduleKind::Service
                || intent.desired_state != RuntimeScheduleDesiredState::Running
            {
                return Err(ServiceEngineError::Invariant(
                    "Recall launch was not backed by running durable intent",
                ));
            }
            Some(
                intent
                    .launch_configuration
                    .ok_or(ServiceEngineError::Invariant(
                        "Recall running intent lost its typed launch configuration",
                    ))?,
            )
        } else {
            None
        };
        let request = self.registry.prepare_service_launch(
            &self.paths,
            &self.scheduler_authority,
            service_id,
            port,
            environment,
            recall_configuration.as_ref(),
        )?;
        if service_id == "recall" {
            prepare_new_recall_database(&self.paths).map_err(|error| {
                ServiceEngineError::Controller(format!("preparing Recall storage: {error}"))
            })?;
        }
        Ok(request)
    }

    /// Best-effort diagnostic naming the manifest install probes that are not
    /// regular files on disk. Preparation itself stays authoritative; this only
    /// makes its closed failure message attributable in the runtime log.
    fn describe_missing_install_probes(&self, service_id: &str) -> String {
        let Ok(definition) = self.registry.service(service_id) else {
            return String::new();
        };
        let Some(profile) = definition.launch_profile(self.mode) else {
            return String::new();
        };
        let mut missing = Vec::new();
        for probe in profile.install_probe.files() {
            let (authority, resolved) = match probe.authority {
                ServiceInstallProbeAuthority::RuntimeRoot => {
                    ("runtime-root", self.paths.resolve_runtime(&probe.path))
                }
                ServiceInstallProbeAuthority::AppRoot => {
                    ("app-root", self.paths.resolve_app(&probe.path))
                }
                ServiceInstallProbeAuthority::DataRoot => {
                    ("managed-data-root", self.paths.resolve_service_data(&probe.path))
                }
            };
            match resolved {
                Ok(path) if path.absolute().is_file() => {}
                Ok(path) => missing.push(format!("{authority}:{}", path.absolute().display())),
                Err(_) => missing.push(format!("{authority}:{}", probe.path)),
            }
        }
        if missing.is_empty() {
            String::new()
        } else {
            format!("; missing install probes: {}", missing.join(", "))
        }
    }

    fn finish_start_preparation_failure(
        &mut self,
        claim: DurableServiceOutboxClaim,
        service_id: &str,
        generation: u64,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        match self
            .store
            .finish_claimed_durable_service_start_preparation_failure(claim, now_ms)
        {
            Ok(_) => {
                if self.bootstrap_critical_services.contains(service_id) {
                    self.bootstrap_generation_failures
                        .insert((service_id.to_owned(), generation));
                }
                // The generation ended before a process existed. Waiters must
                // hear that now: with a bounded retry pending the service
                // projects as `starting`, and nothing restarts an on-demand
                // service except a fresh acquire, so an unanswered acquire
                // would otherwise sit out its whole startup budget. That cost
                // every chat turn ~2 minutes while mem0 could not launch.
                self.fail_pending_acquires_for_generation(service_id, generation, now_ms);
                let _reserved = self.try_retain_endpoint_reservation(service_id)?;
                Ok(())
            }
            Err(error) => {
                let (claim, source) = error.into_parts();
                if source.is_database_busy() {
                    self.deferred_intent = Some(HeldServiceIntent::Claim(claim));
                    return Ok(());
                }
                self.quarantined_intent = Some(HeldServiceIntent::Claim(claim));
                Err(source.into())
            }
        }
    }

    fn service_environment_source(
        &self,
        service_id: &str,
    ) -> Result<TrustedServiceEnvironmentSource, ServiceEngineError> {
        self.registry
            .service(service_id)?
            .launch_profile(self.mode)
            .map(|profile| profile.environment_source)
            .ok_or(ServiceEngineError::Invariant(
                "validated service mode lost its launch profile",
            ))
    }

    /// Keeps the exact published endpoint unavailable to unrelated processes
    /// whenever its service owns no tree. A bind failure blocks only this
    /// service; a later real acquire or bounded eager retry may prove that the
    /// exact endpoint has become reservable again.
    fn try_retain_endpoint_reservation(
        &mut self,
        service_id: &str,
    ) -> Result<bool, ServiceEngineError> {
        let source = self.service_environment_source(service_id)?;
        match self.endpoint_reservations.reserve(source, &self.endpoints) {
            Ok(()) => {
                self.endpoint_blocked_services.remove(service_id);
                Ok(true)
            }
            Err(_) => {
                self.endpoint_blocked_services.insert(service_id.to_owned());
                Ok(false)
            }
        }
    }

    fn release_endpoint_for_launch(&mut self, service_id: &str) -> Result<(), ServiceEngineError> {
        let source = self.service_environment_source(service_id)?;
        if !self.endpoint_reservations.release(source) {
            self.endpoint_blocked_services.insert(service_id.to_owned());
            return Err(ServiceEngineError::Invariant(
                "service launch had no exact endpoint reservation",
            ));
        }
        self.endpoint_blocked_services.remove(service_id);
        Ok(())
    }

    fn drive_retained_generation(
        &mut self,
        service_id: &str,
        snapshot: &DurableServiceSnapshot,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        if snapshot.generation == 0 {
            return Ok(());
        }
        let key = (service_id.to_owned(), snapshot.generation);
        if self.pending_terminals.contains_key(&key) {
            return self.finish_pending_terminal(&key, now_ms);
        }
        if self.pending_supervision_losses.contains(&key) {
            return self.finish_supervision_lost(&key, now_ms);
        }
        let phase = match self
            .store
            .retained_durable_service_authority_phase(service_id, snapshot.generation)
        {
            Ok(phase) => phase,
            Err(DurableServiceStoreError::RetainedLaunchNotFound { .. }) => {
                if matches!(
                    snapshot.status.state,
                    RuntimeServiceState::Ready
                        | RuntimeServiceState::Busy
                        | RuntimeServiceState::Stopping
                ) {
                    return Err(ServiceEngineError::Invariant(
                        "durable live service has no retained process authority",
                    ));
                }
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        if snapshot.status.state == RuntimeServiceState::Stopping
            && matches!(
                phase,
                Some(
                    RetainedServiceAuthorityPhase::Claimed
                        | RetainedServiceAuthorityPhase::Residency
                        | RetainedServiceAuthorityPhase::Starting
                        | RetainedServiceAuthorityPhase::ReadyProof
                        | RetainedServiceAuthorityPhase::Resident
                )
            )
        {
            let tracker = self.stops.entry(key.clone()).or_insert(StopProgress {
                started_at: Instant::now(),
                force_sent: false,
            });
            let graceful =
                Duration::from_millis(self.registry.service(service_id)?.graceful_shutdown_ms)
                    .saturating_add(FORCE_STOP_PADDING);
            let force = tracker.force_sent || tracker.started_at.elapsed() >= graceful;
            let progress = self.store.retry_retained_durable_service_stop(
                service_id,
                snapshot.generation,
                force,
            )?;
            if force {
                tracker.force_sent = true;
            }
            return match progress {
                RetainedServiceStopProgress::DuplicateQuarantined => {
                    Err(ServiceEngineError::Invariant(
                        "duplicate deferred service stop was quarantined",
                    ))
                }
                RetainedServiceStopProgress::Bound
                | RetainedServiceStopProgress::AlreadyStopping
                | RetainedServiceStopProgress::Deferred { .. } => Ok(()),
            };
        }
        match phase {
            Some(RetainedServiceAuthorityPhase::Claimed) => match self
                .poll_process_event(&key, now_ms)?
            {
                Some(ProcessOwnerEvent::Lifecycle(_)) => {
                    let (_, root_pid) = self
                        .store
                        .retained_durable_service_launch_pids(service_id, snapshot.generation)?;
                    if root_pid.is_some() {
                        retained_service_step(self.store.settle_retained_durable_service_residency(
                            service_id,
                            snapshot.generation,
                            now_ms,
                        ))?;
                    }
                }
                Some(ProcessOwnerEvent::Terminal(terminal)) => {
                    self.retain_terminal_and_finish(key, terminal, now_ms)?;
                }
                Some(ProcessOwnerEvent::Worker(_) | ProcessOwnerEvent::WorkerProtocolFault(_)) => {
                    return Err(ServiceEngineError::Invariant(
                        "service process emitted a finite-worker protocol event",
                    ));
                }
                None => {}
            },
            Some(RetainedServiceAuthorityPhase::Residency) => {
                retained_service_step(self.store.settle_retained_durable_service_residency(
                    service_id,
                    snapshot.generation,
                    now_ms,
                ))?;
            }
            Some(RetainedServiceAuthorityPhase::Starting)
            | Some(RetainedServiceAuthorityPhase::ReadyProof) => {
                let due = self
                    .next_readiness_probe
                    .get(&key)
                    .is_none_or(|deadline| Instant::now() >= *deadline);
                if due {
                    let Some(progress) = retained_service_step(self.store.advance_retained_durable_service_readiness(
                        service_id,
                        snapshot.generation,
                        now_ms,
                    ))? else { return Ok(()); };
                    match progress {
                        RetainedServiceReadinessProgress::Pending { retry_after, .. } => {
                            let deadline = Instant::now()
                                .checked_add(retry_after)
                                .unwrap_or_else(Instant::now);
                            self.next_readiness_probe.insert(key, deadline);
                        }
                        RetainedServiceReadinessProgress::Ready
                        | RetainedServiceReadinessProgress::AlreadyReady => {
                            self.next_readiness_probe.remove(&key);
                        }
                        RetainedServiceReadinessProgress::ProcessExited => {
                            if let Some(ProcessOwnerEvent::Terminal(terminal)) =
                                self.poll_process_event(&key, now_ms)?
                            {
                                self.retain_terminal_and_finish(key, terminal, now_ms)?;
                            }
                        }
                        RetainedServiceReadinessProgress::TimedOut => {
                            // The durable transition has already fenced this
                            // generation, released its leases, and published
                            // the single failure StopTree intent. Keep driving
                            // that exact tree to a proven exit. Only bootstrap
                            // decides whether this service is critical enough
                            // to fail host preparation; an optional service
                            // timing out must not take unrelated capabilities
                            // or the authoritative runtime down with it.
                            if self.bootstrap_critical_services.contains(service_id) {
                                self.bootstrap_generation_failures.insert(key);
                            }
                        }
                    }
                }
            }
            Some(RetainedServiceAuthorityPhase::Resident) => {
                if let Some(event) = self.poll_process_event(&key, now_ms)? {
                    match event {
                        ProcessOwnerEvent::Terminal(terminal) => {
                            self.retain_terminal_and_finish(key, terminal, now_ms)?;
                        }
                        ProcessOwnerEvent::Lifecycle(_) => {}
                        ProcessOwnerEvent::Worker(_)
                        | ProcessOwnerEvent::WorkerProtocolFault(_) => {
                            return Err(ServiceEngineError::Invariant(
                                "service process emitted a finite-worker protocol event",
                            ));
                        }
                    }
                }
            }
            Some(RetainedServiceAuthorityPhase::Stopping) => {
                self.advance_stop(&key)?;
                if let Some(event) = self.poll_process_event(&key, now_ms)? {
                    match event {
                        ProcessOwnerEvent::Terminal(terminal) => {
                            self.retain_terminal_and_finish(key, terminal, now_ms)?;
                        }
                        ProcessOwnerEvent::Lifecycle(_) => {}
                        ProcessOwnerEvent::Worker(_)
                        | ProcessOwnerEvent::WorkerProtocolFault(_) => {
                            return Err(ServiceEngineError::Invariant(
                                "stopping service emitted a finite-worker protocol event",
                            ));
                        }
                    }
                }
            }
            Some(RetainedServiceAuthorityPhase::NotCreated) => {
                if self.launch_retry_attempted.insert(key.clone()) {
                    if !self.try_retain_endpoint_reservation(service_id)? {
                        let Some(_) = retained_service_step(self.store.finish_retained_durable_service_not_created(
                            service_id,
                            snapshot.generation,
                            now_ms,
                        ))? else { return Ok(()); };
                        self.fail_pending_acquires_for_generation(
                            service_id,
                            snapshot.generation,
                            now_ms,
                        );
                        self.clear_generation_tracking(&key);
                        return Ok(());
                    }
                    self.release_endpoint_for_launch(service_id)?;
                    match self.store.retry_retained_durable_service_launch(
                        service_id,
                        snapshot.generation,
                        &self.generation,
                    )? {
                        ServiceLaunchRetentionDisposition::Retained => {}
                        ServiceLaunchRetentionDisposition::DuplicateQuarantined => {
                            return Err(ServiceEngineError::Invariant(
                                "duplicate retried service authority was quarantined",
                            ));
                        }
                    }
                } else {
                    let Some(_) = retained_service_step(self.store.finish_retained_durable_service_not_created(
                        service_id,
                        snapshot.generation,
                        now_ms,
                    ))? else { return Ok(()); };
                    self.fail_pending_acquires_for_generation(
                        service_id,
                        snapshot.generation,
                        now_ms,
                    );
                    let _reserved = self.try_retain_endpoint_reservation(service_id)?;
                    self.clear_generation_tracking(&key);
                }
            }
            Some(RetainedServiceAuthorityPhase::CreationUncertain) => {
                self.store
                    .request_retained_durable_service_emergency_shutdown(
                        service_id,
                        snapshot.generation,
                    )?;
                return Err(ServiceEngineError::Invariant(
                    "service process creation became uncertain",
                ));
            }
            Some(RetainedServiceAuthorityPhase::ExitProof) => {
                return Err(ServiceEngineError::Invariant(
                    "service exit proof lost its retained terminal receipt",
                ));
            }
            None => {
                return Err(ServiceEngineError::Invariant(
                    "service authority table entry temporarily had no phase",
                ));
            }
        }
        Ok(())
    }

    fn poll_process_event(
        &mut self,
        key: &ServiceKey,
        now_ms: u64,
    ) -> Result<Option<ProcessOwnerEvent>, ServiceEngineError> {
        match self
            .store
            .read_retained_durable_service_launch_event(&key.0, key.1, Duration::ZERO)
        {
            Ok(event) => Ok(Some(event)),
            Err(DurableServiceStoreError::ProcessOwner(ProcessOwnerError::EventWaitTimeout)) => {
                Ok(None)
            }
            // The supervisor's event stream ended without a terminal record.
            // Its Job Object dies with it, so this is one service's casualty,
            // not evidence that the runtime lost track of live processes.
            Err(DurableServiceStoreError::ProcessOwner(
                ProcessOwnerError::MissingTerminalReceipt,
            )) => {
                self.pending_supervision_losses.insert(key.clone());
                self.finish_supervision_lost(key, now_ms)?;
                Ok(None)
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Finalizes the generation whose supervisor was lost, leaving the rest of
    /// the runtime running. The receipt is classified as a supervision failure,
    /// so the service lands in `failed` with its bounded restart still owed and
    /// recovers the way any crashed service does.
    fn finish_supervision_lost(
        &mut self,
        key: &ServiceKey,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        match self
            .store
            .finish_retained_durable_service_supervision_lost(&key.0, key.1, now_ms)
        {
            Ok(_) => {}
            // The supervisor process has not been reaped yet. The live owner is
            // retained across this bounded check, so the next tick retries.
            Err(DurableServiceStoreError::ProcessOwner(
                ProcessOwnerError::SupervisorExitTimeout | ProcessOwnerError::EventWaitTimeout,
            )) => return Ok(()),
            // The core retained the exact exit proof. The event stream can
            // never supply a normal terminal receipt for this generation.
            Err(error) if error.is_database_busy() => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        if self.registry.service(&key.0)?.startup_policy == ServiceStartupPolicy::OnDemand {
            self.fail_pending_acquires_for_generation_unless_reacquiring(&key.0, key.1, now_ms);
        }
        let _reserved = self.try_retain_endpoint_reservation(&key.0)?;
        self.clear_generation_tracking(key);
        Ok(())
    }

    fn retain_terminal_and_finish(
        &mut self,
        key: ServiceKey,
        terminal: ProcessOwnerTerminal,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        self.pending_terminals.insert(key.clone(), terminal);
        self.finish_pending_terminal(&key, now_ms)
    }

    fn finish_pending_terminal(
        &mut self,
        key: &ServiceKey,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        let terminal = self
            .pending_terminals
            .get(key)
            .ok_or(ServiceEngineError::Invariant(
                "pending terminal receipt disappeared",
            ))?;
        let cold_start_exit = service_cold_start_can_retry(terminal.classification());
        match self
            .store
            .confirm_and_finish_retained_durable_service_exit(&key.0, key.1, terminal, now_ms)
        {
            Ok(_) => {
                if cold_start_exit {
                    for held in self.held_leases.values_mut().filter(|held| {
                        held.claim.service_id() == key.0
                            && held.claim.generation() == key.1
                            && held.pending_reply.is_some()
                            && !held.cold_start_reacquire_used
                    }) {
                        held.retryable_cold_start_exit = true;
                    }
                }
                // An on-demand service restarts only through a fresh acquire,
                // so a waiter on the generation that just exited can never be
                // satisfied by it; the bounded retry projects the service as
                // `starting` and the waiter would otherwise sit out its whole
                // startup budget. Acquires flagged above keep their bounded
                // re-acquire; eager and scheduled services are restarted by
                // the controller.
                if self.registry.service(&key.0)?.startup_policy == ServiceStartupPolicy::OnDemand {
                    self.fail_pending_acquires_for_generation_unless_reacquiring(
                        &key.0, key.1, now_ms,
                    );
                }
                let _reserved = self.try_retain_endpoint_reservation(&key.0)?;
                self.clear_generation_tracking(key);
                Ok(())
            }
            // Both are bounded checks that retain the live owner and its sole
            // terminal receipt, so the next tick retries this finalization
            // rather than taking the runtime down over a slow reap.
            Err(DurableServiceStoreError::ProcessOwner(
                ProcessOwnerError::EventWaitTimeout | ProcessOwnerError::SupervisorExitTimeout,
            )) => Ok(()),
            // The store retained the exact exit proof. The controller still
            // owns the terminal receipt and retries it on the next tick.
            Err(error) if error.is_database_busy() => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn advance_stop(&mut self, key: &ServiceKey) -> Result<(), ServiceEngineError> {
        let tracker = self.stops.entry(key.clone()).or_insert(StopProgress {
            started_at: Instant::now(),
            force_sent: false,
        });
        let definition = self.registry.service(&key.0)?;
        let graceful = Duration::from_millis(definition.graceful_shutdown_ms)
            .saturating_add(FORCE_STOP_PADDING);
        if !tracker.force_sent && tracker.started_at.elapsed() >= graceful {
            self.store
                .request_retained_durable_service_stop(&key.0, key.1, true)?;
            tracker.force_sent = true;
        }
        Ok(())
    }

    fn schedule_eager_restarts(
        &mut self,
        now_ms: u64,
        snapshots: &ServiceSnapshots,
    ) -> Result<(), ServiceEngineError> {
        for service_id in self.service_ids() {
            let snapshot = snapshots
                .get(&service_id)
                .ok_or(ServiceEngineError::Invariant(
                    "eager restart snapshot disappeared",
                ))?;
            // A bounded retry pending after a crash projects the service as
            // `starting` (it will start on its next attempt), so the public
            // state alone would skip exactly the services this loop exists
            // to restart: the dashboard killed for exceeding its commit cap
            // sat at `failed, retry due in 1 s` for twenty minutes while the
            // desktop showed it as starting.
            if self.registry.service(&service_id)?.startup_policy != ServiceStartupPolicy::Eager {
                continue;
            }
            // A memory denial is durable and never retried by the store, so a
            // required eager service (the dashboard) turned away during a
            // transient commit dip stayed down for the life of the runtime even
            // after gigabytes came free (2026-11-19). Re-ask admission on a slow
            // cadence instead of a one-second loop.
            if snapshot.status.state == RuntimeServiceState::ResourceBlocked {
                let due = self.next_eager_attempt_ms.get(&service_id).copied();
                if !resource_blocked_eager_recheck_due(now_ms, due) {
                    continue;
                }
                if self.require_dependencies_ready(&service_id).is_ok() {
                    // A blocked `failed` generation can be out of restarts;
                    // that lease verdict stands and must not stop the controller.
                    match self.begin_eager_start(&service_id, false) {
                        Err(ServiceEngineError::Store(DurableServiceStoreError::Lease(_))) | Ok(()) => {}
                        Err(error) => return Err(error),
                    }
                }
                if self.store.durable_service_snapshot(&service_id)?.status.state
                    == RuntimeServiceState::ResourceBlocked
                {
                    self.next_eager_attempt_ms.insert(
                        service_id,
                        now_ms.saturating_add(SERVICE_RESOURCE_RECHECK_MS),
                    );
                }
                continue;
            }
            let local_due = self.next_eager_attempt_ms.get(&service_id).copied();
            let due = if snapshot.status.state == RuntimeServiceState::AvailableButStopped {
                // Only an explicit retry or a deferred initial start creates
                // this obligation. A stopped service alone never starts a tree.
                local_due
            } else if service_state_allows_automatic_eager_restart(snapshot.status.state)
                || snapshot_awaits_bounded_restart(snapshot)
            {
                snapshot.restart.next_attempt_at_ms().map(|due| due.max(local_due.unwrap_or(due)))
            } else {
                None
            };
            if due.is_some_and(|due| now_ms >= due) {
                if let Err(error) = self.require_dependencies_ready(&service_id) {
                    if matches!(&error, ServiceEngineError::RequiredServiceUnavailable(_)) {
                        self.next_eager_attempt_ms
                            .insert(service_id, now_ms.saturating_add(1_000));
                        continue;
                    }
                    return Err(error);
                }
                self.begin_eager_start(&service_id, false)?;
            }
        }
        Ok(())
    }

    fn require_dependencies_ready(&self, service_id: &str) -> Result<(), ServiceEngineError> {
        for dependency in &self.registry.service(service_id)?.dependencies {
            let snapshot = self.store.durable_service_snapshot(dependency)?;
            if !matches!(
                snapshot.status.state,
                RuntimeServiceState::Ready | RuntimeServiceState::Busy
            ) {
                return Err(ServiceEngineError::RequiredServiceUnavailable(
                    dependency.clone(),
                ));
            }
        }
        Ok(())
    }

    fn refresh_snapshots(
        &self,
    ) -> Result<BTreeMap<String, DurableServiceSnapshot>, ServiceEngineError> {
        let mut snapshots = self
            .store
            .durable_service_snapshots()?
            .into_iter()
            .map(|snapshot| (snapshot.status.id.clone(), snapshot))
            .collect::<BTreeMap<_, _>>();
        let mut ordered = BTreeMap::new();
        for service_id in self.registry.service_ids_in_dependency_order() {
            let snapshot = snapshots
                .remove(service_id)
                .ok_or(ServiceEngineError::Invariant(
                    "registered service snapshot disappeared",
                ))?;
            ordered.insert(service_id.to_owned(), snapshot);
        }
        // A service removed from the manifests (GBrain, 2026-11-28) keeps its
        // durable row: history is never deleted. A stopped one with no leases
        // is inert, so it is left out of the engine instead of refusing to
        // start; one still running or leased remains a real invariant fault.
        if snapshots.values().any(unregistered_service_is_live) {
            return Err(ServiceEngineError::Invariant(
                "durable store contained an unregistered service",
            ));
        }
        Ok(ordered)
    }

    fn refresh_and_reconcile(&mut self) -> Result<(), ServiceEngineError> {
        let snapshots = self.refresh_snapshots()?;
        self.reconcile_snapshots(&snapshots)
    }

    fn reconcile_snapshots(&mut self, snapshots: &ServiceSnapshots) -> Result<(), ServiceEngineError> {
        let mut statuses = Vec::with_capacity(snapshots.len());
        for service_id in self.registry.service_ids_in_dependency_order() {
            let snapshot = snapshots
                .get(service_id)
                .ok_or(ServiceEngineError::Invariant(
                    "ordered service snapshot disappeared",
                ))?;
            statuses.push(snapshot.status.clone());
        }
        *self
            .statuses
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = statuses;
        if self.ready_published.load(Ordering::Acquire)
            && required_startup_services_are_ready(&self.statuses, &self.required_startup_services)
            && !self.shutdown.is_accepting_work()
        {
            open_runtime_admission_if_running(&self.shutdown)?;
        }
        self.reconcile_held_leases(snapshots)
    }

    fn reconcile_held_leases(
        &mut self,
        snapshots: &BTreeMap<String, DurableServiceSnapshot>,
    ) -> Result<(), ServiceEngineError> {
        let dashboard_id =
            breadboard_runtime_core::TrustedServiceEnvironmentProfile::Dashboard.service_id();
        let dashboard = snapshots
            .get(dashboard_id)
            .ok_or(ServiceEngineError::Invariant(
                "dashboard service snapshot disappeared",
            ))?;
        let lease_ids = self.held_leases.keys().cloned().collect::<Vec<_>>();
        for lease_id in lease_ids {
            // Another waiter for this same service may just have reacquired
            // or disconnected. Its transaction advanced last_observed_at.
            let now_ms = self.clock.now_ms();
            let now = Instant::now();
            let Some(held) = self.held_leases.get_mut(&lease_id) else {
                continue;
            };
            if let Some(request) = held.pending_release.take() {
                self.try_release_held_lease(lease_id, request, now_ms)?;
                continue;
            }
            let pending_deadline_expired = held
                .pending_deadline
                .is_some_and(|deadline| now >= deadline);
            let pending_deadline = held.pending_deadline;
            let claim_expired = held.claim.expires_at_ms() <= now_ms;
            let owner = held.owner.clone();
            let service_id = held.claim.service_id().to_owned();
            let service_generation = held.claim.generation();
            let pending_reply = held.pending_reply.is_some();
            let retryable_cold_start_exit = held.retryable_cold_start_exit;
            let cold_start_restart = held.cold_start_restart;
            let cold_start_reacquire_used = held.cold_start_reacquire_used;
            let snapshot = snapshots
                .get(&service_id)
                .ok_or(ServiceEngineError::Invariant(
                    "held lease referenced an unknown service",
                ))?;
            let owner_is_current = match owner {
                HeldLeaseOwner::DashboardGeneration(owner_dashboard_generation) => {
                    dashboard_generation_can_own_lease(
                        dashboard.generation,
                        dashboard.status.state,
                        owner_dashboard_generation,
                    )
                }
                HeldLeaseOwner::RuntimeGateway {
                    schedule_id,
                    decision_epoch,
                } => self
                    .store
                    .runtime_schedule_snapshot(&schedule_id)?
                    .is_some_and(|schedule| {
                        schedule.kind == RuntimeScheduleKind::Gateway
                            && schedule.decision_epoch == decision_epoch
                            && schedule.desired_state == RuntimeScheduleDesiredState::Running
                    }),
                HeldLeaseOwner::RuntimeServiceIntent {
                    service_id,
                    decision_epoch,
                } => self
                    .store
                    .runtime_schedule_snapshot(&service_id)?
                    .is_some_and(|schedule| {
                        schedule.kind == RuntimeScheduleKind::Service
                            && schedule.decision_epoch == decision_epoch
                            && schedule.desired_state == RuntimeScheduleDesiredState::Running
                    }),
                // Worker-instance ownership is released synchronously by the
                // dispatcher only after its authoritative descendant-tree exit
                // receipt. Dashboard lifecycle can never revoke this lease.
                HeldLeaseOwner::WorkerInstance { .. } => true,
            };
            let service_is_live = held_lease_generation_is_live(snapshot, service_generation);

            if pending_deadline_expired || !owner_is_current {
                self.revoke_held_lease(&lease_id, now_ms)?;
                continue;
            }
            if let Some(restart) = cold_start_restart {
                if !self.shutdown.is_accepting_work()
                    || now_ms >= restart.window_ends_at_ms
                    || !cold_start_reacquire_still_permitted(
                        self.registry.service(&service_id)?.startup_policy,
                        self.registry.service(&service_id)?.restart_policy,
                        snapshot,
                        service_generation,
                        restart,
                        now_ms,
                    )
                {
                    self.revoke_held_lease(&lease_id, now_ms)?;
                    continue;
                }
                if now_ms < restart.eligible_at_ms {
                    continue;
                }
                self.reacquire_cold_start_service(&lease_id, now_ms)?;
                continue;
            }
            if !service_is_live {
                let definition = self.registry.service(&service_id)?;
                let restart = cold_start_reacquire_schedule(
                    definition.startup_policy,
                    definition.restart_policy,
                    snapshot,
                    service_generation,
                    pending_reply,
                    retryable_cold_start_exit,
                    cold_start_reacquire_used,
                    self.shutdown.is_accepting_work(),
                );
                let restart_fits_deadline = restart.is_some_and(|schedule| {
                    cold_start_restart_fits_deadline(schedule, now_ms, now, pending_deadline)
                });
                if restart_fits_deadline {
                    let held = self.held_leases.get_mut(&lease_id).ok_or(
                        ServiceEngineError::Invariant(
                            "service lease disappeared before restart deferral",
                        ),
                    )?;
                    held.cold_start_restart = restart;
                    held.cold_start_reacquire_used = true;
                    continue;
                }
                self.revoke_held_lease(&lease_id, now_ms)?;
                continue;
            }
            if claim_expired {
                let mut held = self
                    .held_leases
                    .remove(&lease_id)
                    .expect("observed lease must remain present");
                if let Some(reply) = held.pending_reply.take() {
                    let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
                }
                self.remember_release(lease_id, now_ms);
                continue;
            }
            if !pending_reply {
                continue;
            }
            if matches!(
                snapshot.status.state,
                RuntimeServiceState::Ready | RuntimeServiceState::Busy
            ) {
                let reply = self
                    .held_leases
                    .get_mut(&lease_id)
                    .and_then(|held| {
                        held.pending_deadline = None;
                        held.pending_reply.take()
                    })
                    .ok_or(ServiceEngineError::Invariant(
                        "pending service lease responder disappeared",
                    ))?;
                self.deliver_acquired_lease(&lease_id, reply)?;
            }
        }
        Ok(())
    }

    fn reacquire_cold_start_service(
        &mut self,
        lease_id: &str,
        now_ms: u64,
    ) -> Result<(), ServiceEngineError> {
        let mut held = self
            .held_leases
            .remove(lease_id)
            .ok_or(ServiceEngineError::Invariant(
                "service restart lease disappeared",
            ))?;
        match self.store.release_durable_service_lease(
            &held.claim,
            ServiceLeaseReleaseReason::Disconnect,
            now_ms,
        ) {
            Ok(_) | Err(DurableServiceStoreError::LeaseNotFound(_)) => {}
            Err(error) => {
                self.held_leases.insert(lease_id.to_owned(), held);
                if error.is_database_busy() {
                    return Ok(());
                }
                return Err(error.into());
            }
        }
        let authority = match &held.owner {
            HeldLeaseOwner::WorkerInstance { .. } => {
                OwnedServiceAcquireAuthority::WorkerDependency(
                    held.pending_worker_dependency.take().ok_or(ServiceEngineError::Invariant(
                        "worker dependency restart lost its registry authority",
                    ))?,
                )
            }
            _ => OwnedServiceAcquireAuthority::Independent(held.claim.service_id().to_owned()),
        };
        let reply = held
            .pending_reply
            .take()
            .ok_or(ServiceEngineError::Invariant(
                "service restart lost its pending responder",
            ))?;
        let pending_deadline = held.pending_deadline.ok_or(ServiceEngineError::Invariant(
            "service restart lost its original deadline",
        ))?;
        let owner = held.owner;
        self.remember_release(lease_id.to_owned(), now_ms);
        self.begin_owned_acquire_with_deadline(
            authority,
            owner,
            reply,
            Some(pending_deadline),
            true,
            false,
        )
    }

    /// A generation proven to have created no process can never become ready,
    /// so every acquire still waiting on it is answered now rather than at its
    /// deadline. Before this, a launch the supervisor refused left a worker's
    /// dependency acquire (and the job's other leases) hanging for the full
    /// readiness budget: the bounded restart projects the service as
    /// `starting`, but an on-demand restart only begins with a new acquire.
    /// The store released these lease rows when it finalized the generation;
    /// only the in-memory waiters remain.
    fn fail_pending_acquires_for_generation(
        &mut self,
        service_id: &str,
        generation: u64,
        now_ms: u64,
    ) {
        let waiting: Vec<String> = self
            .held_leases
            .iter()
            .filter(|(_, held)| {
                held.claim.service_id() == service_id
                    && held.claim.generation() == generation
                    && held.pending_reply.is_some()
            })
            .map(|(lease_id, _)| lease_id.clone())
            .collect();
        for lease_id in waiting {
            let Some(mut held) = self.held_leases.remove(&lease_id) else {
                continue;
            };
            if let Some(reply) = held.pending_reply.take() {
                let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            }
            self.remember_release(lease_id, now_ms);
        }
    }

    /// The tree-exit variant of `fail_pending_acquires_for_generation`: a
    /// service acquire that was just marked for a bounded cold-start
    /// re-acquire keeps waiting; every other waiter on the exited generation
    /// is answered now.
    fn fail_pending_acquires_for_generation_unless_reacquiring(
        &mut self,
        service_id: &str,
        generation: u64,
        now_ms: u64,
    ) {
        let waiting: Vec<String> = self
            .held_leases
            .iter()
            .filter(|(_, held)| {
                held.claim.service_id() == service_id
                    && held.claim.generation() == generation
                    && held.pending_reply.is_some()
                    && !held.retryable_cold_start_exit
            })
            .map(|(lease_id, _)| lease_id.clone())
            .collect();
        for lease_id in waiting {
            let Some(mut held) = self.held_leases.remove(&lease_id) else {
                continue;
            };
            if let Some(reply) = held.pending_reply.take() {
                let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            }
            self.remember_release(lease_id, now_ms);
        }
    }

    fn revoke_held_lease(&mut self, lease_id: &str, now_ms: u64) -> Result<(), ServiceEngineError> {
        self.try_release_held_lease(lease_id.to_owned(), PendingLeaseRelease::Disconnect, now_ms)?;
        Ok(())
    }

    fn deliver_acquired_lease(
        &mut self,
        lease_id: &str,
        reply: AcquireReplySender,
    ) -> Result<(), ServiceEngineError> {
        let held = self
            .held_leases
            .get(lease_id)
            .ok_or(ServiceEngineError::Invariant(
                "delivered service lease disappeared",
            ))?;
        let response = RuntimeServiceLeaseAcquireResponse {
            ok: true,
            lease_id: held.claim.lease_id().to_owned(),
            service_id: held.claim.service_id().to_owned(),
        };
        if reply.send_control(Ok(response)) {
            return Ok(());
        }
        // The reply channel closed. Use the same idempotent disconnect path
        // as a superseded owner, retaining the claim on a real store error.
        let now_ms = self.clock.now_ms();
        self.revoke_held_lease(lease_id, now_ms)
    }

    fn fresh_lease_id(&self) -> Result<String, ServiceEngineError> {
        for _ in 0..MAX_IDENTITY_ATTEMPTS {
            let mut random = [0_u8; LEASE_ID_RANDOM_BYTES];
            getrandom::getrandom(&mut random)
                .map_err(|_| ServiceEngineError::IdentityGeneration)?;
            let mut lease_id = String::with_capacity("lease_".len() + random.len() * 2);
            lease_id.push_str("lease_");
            const HEX: &[u8; 16] = b"0123456789abcdef";
            for byte in random {
                lease_id.push(char::from(HEX[usize::from(byte >> 4)]));
                lease_id.push(char::from(HEX[usize::from(byte & 0x0f)]));
            }
            random.fill(0);
            if !self.held_leases.contains_key(&lease_id)
                && !self.release_tombstones.contains_key(&lease_id)
            {
                return Ok(lease_id);
            }
        }
        Err(ServiceEngineError::IdentityGeneration)
    }

    fn remember_release(&mut self, lease_id: String, now_ms: u64) {
        let expires_at = now_ms.saturating_add(RELEASE_TOMBSTONE_TTL_MS);
        if self
            .release_tombstones
            .insert(lease_id.clone(), expires_at)
            .is_none()
        {
            self.release_tombstone_order.push_back(lease_id);
        }
        self.prune_tombstones(now_ms);
    }

    fn prune_tombstones(&mut self, now_ms: u64) {
        while let Some(lease_id) = self.release_tombstone_order.front() {
            let remove = self
                .release_tombstones
                .get(lease_id)
                .is_none_or(|expires_at| {
                    *expires_at <= now_ms || self.release_tombstones.len() > MAX_RELEASE_TOMBSTONES
                });
            if !remove {
                break;
            }
            let lease_id = self
                .release_tombstone_order
                .pop_front()
                .expect("observed release tombstone must remain queued");
            self.release_tombstones.remove(&lease_id);
        }
    }

    fn clear_generation_tracking(&mut self, key: &ServiceKey) {
        self.next_readiness_probe.remove(key);
        self.launch_retry_attempted.remove(key);
        self.pending_terminals.remove(key);
        self.pending_supervision_losses.remove(key);
        self.stops.remove(key);
    }

    fn shutdown_bounded(&mut self) -> Result<(), ServiceEngineError> {
        let now_ms = self.clock.now_ms();
        self.store.begin_durable_service_shutdown(now_ms)?;
        self.shutdown_released_leases.store(true, Ordering::Release);
        // A failed outbox transition returns its complete unacknowledged
        // authority. The shutdown transaction above supersedes that claimed
        // start (which by construction never crossed CreateProcess) or fences
        // the failed stop acknowledgement before this value is released.
        match self.quarantined_intent.take() {
            Some(HeldServiceIntent::Claim(_claim)) => {}
            Some(HeldServiceIntent::Launch(_claim, _request)) => {}
            None => {}
        }
        self.fail_pending_acquires();
        let deadline =
            Instant::now()
                .checked_add(SHUTDOWN_TIMEOUT)
                .ok_or(ServiceEngineError::Controller(
                    "shutdown deadline overflowed".to_owned(),
                ))?;
        let mut first_error = None;
        loop {
            if let Err(error) = self.drive_once(true) {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
            if self.all_services_drained()? {
                return match first_error {
                    Some(error) => Err(error),
                    None => Ok(()),
                };
            }
            if Instant::now() >= deadline {
                return Err(first_error.unwrap_or_else(|| {
                    ServiceEngineError::Controller(
                        "bounded service shutdown did not prove every tree exited".to_owned(),
                    )
                }));
            }
            thread::sleep(CONTROLLER_TICK);
        }
    }

    fn fail_pending_acquires(&mut self) {
        for (_, pending) in std::mem::take(&mut self.pending_service_retries) {
            let _ = pending.reply.send(Err(RuntimeServiceControlError::Unavailable));
        }
        for pending in self.pending_service_acquires.drain(..) {
            let _ = pending.reply.send_control(Err(RuntimeServiceControlError::Unavailable));
        }
        for held in self.held_leases.values_mut() {
            if let Some(reply) = held.pending_reply.take() {
                let _ = reply.send_control(Err(RuntimeServiceControlError::Unavailable));
            }
            held.pending_deadline = None;
        }
        if let Some(pending) = self.pending_recall_reconcile.take() {
            let _ = pending
                .reply
                .send(Err(RuntimeServiceControlError::Unavailable));
        }
        self.pending_recall_acquire = None;
    }

    fn all_services_drained(&self) -> Result<bool, ServiceEngineError> {
        for snapshot in self.refresh_snapshots()?.into_values() {
            if matches!(
                snapshot.status.state,
                RuntimeServiceState::Starting
                    | RuntimeServiceState::Ready
                    | RuntimeServiceState::Busy
                    | RuntimeServiceState::Stopping
            ) {
                return Ok(false);
            }
            if snapshot.generation > 0 {
                match self.store.retained_durable_service_authority_phase(
                    &snapshot.status.id,
                    snapshot.generation,
                ) {
                    Ok(Some(_) | None) => return Ok(false),
                    Err(DurableServiceStoreError::RetainedLaunchNotFound { .. }) => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        Ok(true)
    }

    fn service_ids(&self) -> Vec<String> {
        self.registry
            .service_ids_in_dependency_order()
            .map(str::to_owned)
            .collect()
    }
}

fn schedule_desired_state(state: RuntimeDesiredState) -> RuntimeScheduleDesiredState {
    match state {
        RuntimeDesiredState::Running => RuntimeScheduleDesiredState::Running,
        RuntimeDesiredState::Stopped => RuntimeScheduleDesiredState::Stopped,
    }
}

fn runtime_desired_state(state: RuntimeScheduleDesiredState) -> RuntimeDesiredState {
    match state {
        RuntimeScheduleDesiredState::Running => RuntimeDesiredState::Running,
        RuntimeScheduleDesiredState::Stopped => RuntimeDesiredState::Stopped,
    }
}

fn recall_service_has_no_resident_tree(state: RuntimeServiceState) -> bool {
    matches!(
        state,
        RuntimeServiceState::AvailableButStopped
            | RuntimeServiceState::ResourceBlocked
            | RuntimeServiceState::InstallationUnavailable
            | RuntimeServiceState::Failed
    )
}

const RECALL_RECOVERY_MIN_MS: u64 = 60_000;
const RECALL_RECOVERY_MAX_MS: u64 = 30 * 60_000;

/// Backoff for re-arming a failed Recall generation under a running intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RecallRecovery {
    due_ms: u64,
    delay_ms: u64,
}

impl Default for RecallRecovery {
    fn default() -> Self {
        Self { due_ms: 0, delay_ms: RECALL_RECOVERY_MIN_MS }
    }
}

impl RecallRecovery {
    fn schedule(&mut self, now_ms: u64) {
        self.due_ms = now_ms.saturating_add(self.delay_ms).max(1);
    }

    fn backoff(&mut self) {
        self.delay_ms = self.delay_ms.saturating_mul(2).min(RECALL_RECOVERY_MAX_MS);
    }
}

fn advance_recall_restart_barrier(
    barrier_epoch: &mut Option<u64>,
    intent_epoch: u64,
    state: RuntimeServiceState,
) -> bool {
    if barrier_epoch.is_none() {
        return true;
    }
    *barrier_epoch = Some(intent_epoch);
    if recall_service_has_no_resident_tree(state) {
        *barrier_epoch = None;
        true
    } else {
        false
    }
}

fn recall_log_tail(paths: &RuntimePaths) -> Result<Vec<String>, ServiceEngineError> {
    // The service logger is itself capped, but read a larger bounded window so
    // the public projection can preserve complete final lines before applying
    // its much smaller response limit.
    let bytes = paths.read_bounded_service_log("recall", 512 * 1024)?;
    Ok(bounded_recall_log_tail(&bytes))
}

fn bounded_recall_log_tail(bytes: &[u8]) -> Vec<String> {
    let mut retained = VecDeque::new();
    let mut retained_bytes = 0_usize;
    // A damaged old record must not force lossy decoding of the entire log.
    for line in bytes.rsplit(|byte| *byte == b'\n') {
        if retained.len() >= MAX_RECALL_LOG_LINES || line.len() > MAX_RECALL_LOG_TAIL_BYTES {
            break;
        }
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let redacted = String::from_utf8_lossy(line).replace('\0', "");
        if redacted.is_empty() {
            continue;
        }
        let line_bytes = redacted.len();
        if retained_bytes.saturating_add(line_bytes) > MAX_RECALL_LOG_TAIL_BYTES {
            break;
        }
        retained_bytes = retained_bytes.saturating_add(line_bytes);
        retained.push_front(redacted);
    }
    retained.into_iter().collect()
}

fn desired_state_text(state: RuntimeScheduleDesiredState) -> &'static str {
    match state {
        RuntimeScheduleDesiredState::Running => "running",
        RuntimeScheduleDesiredState::Stopped => "stopped",
    }
}

fn reconcile_trigger_text(trigger: RuntimeReconcileTrigger) -> &'static str {
    match trigger {
        RuntimeReconcileTrigger::Startup => "startup",
        RuntimeReconcileTrigger::Explicit => "explicit",
    }
}

fn gateway_for_schedule(schedule_id: &str) -> Result<RuntimeGatewayId, ServiceEngineError> {
    match schedule_id {
        "telegram-gateway" => Ok(RuntimeGatewayId::Telegram),
        "whatsapp-gateway" => Ok(RuntimeGatewayId::Whatsapp),
        _ => Err(ServiceEngineError::Invariant("unknown gateway schedule")),
    }
}

fn reconciliation_payload(
    snapshot: &RuntimeScheduleSnapshot,
) -> Result<JobSubmissionPayload, ServiceEngineError> {
    let trigger = snapshot
        .reconcile_trigger
        .ok_or(ServiceEngineError::Invariant(
            "reconciliation trigger disappeared",
        ))?;
    let desired_state = snapshot.reconcile_requested_state.map(desired_state_text);
    let request_payload = match snapshot.kind {
        RuntimeScheduleKind::Gateway => serde_json::json!({
            "protocolVersion": 1,
            "operation": "gateway-reconcile",
            "gateway": gateway_for_schedule(&snapshot.schedule_id)?.as_str(),
            "trigger": reconcile_trigger_text(trigger),
            "desiredState": desired_state,
            "decisionEpoch": snapshot.decision_epoch,
        }),
        RuntimeScheduleKind::Dynamic => serde_json::json!({
            "protocolVersion": 1,
            "operation": "schedule-reconcile",
            "schedule": snapshot.schedule_id,
            "trigger": reconcile_trigger_text(trigger),
            "desiredState": desired_state,
            "decisionEpoch": snapshot.decision_epoch,
        }),
        RuntimeScheduleKind::Fixed => {
            return Err(ServiceEngineError::Invariant(
                "fixed schedule requested reconciliation",
            ));
        }
        RuntimeScheduleKind::Service => {
            return Err(ServiceEngineError::Invariant(
                "desired-state service requested worker reconciliation",
            ));
        }
    };
    Ok(JobSubmissionPayload {
        job_type: "background-task".into(),
        garden_id: None,
        conversation_id: None,
        idempotency_key: format!(
            "runtime-reconcile-{}-{}",
            snapshot.schedule_id, snapshot.decision_epoch
        ),
        input_uploads: Vec::new(),
        request_payload,
    })
}

fn occurrence_payload(
    occurrence: &RuntimeScheduleOccurrence,
) -> Result<JobSubmissionPayload, ServiceEngineError> {
    let (job_type, request_payload) = if occurrence.schedule_id == "learn-recovery" {
        ("learn", serde_json::json!({ "operation": "recovery" }))
    } else {
        match occurrence.schedule_id.as_str() {
            "hermes-abandoned-run-recovery"
            | "scheduled-chats"
            | "memory-autofetch"
            | "review-scheduler"
            | "caldav-sync"
            | "calendar-reminders"
            | "skills-catalog-refresh"
            | "email-poll"
            | "ifixai-maintenance" => {}
            _ => return Err(ServiceEngineError::Invariant("unknown finite schedule")),
        }
        (
            "background-task",
            serde_json::json!({
                "protocolVersion": 1,
                "operation": occurrence.schedule_id,
            }),
        )
    };
    Ok(JobSubmissionPayload {
        job_type: job_type.into(),
        garden_id: None,
        conversation_id: None,
        idempotency_key: format!(
            "runtime-schedule-{}-{}",
            occurrence.schedule_id, occurrence.due_at_ms
        ),
        input_uploads: Vec::new(),
        request_payload,
    })
}

impl BackgroundResultEnvelope {
    fn matches_job(&self, job: &JobRecord) -> bool {
        self.protocol_version == 1
            && self.identity.job_id == job.job_id
            && self.identity.attempt == job.attempt
            && Some(self.identity.worker_instance_id.as_str()) == job.worker_instance_id.as_deref()
            && self.completion_sequence != 0
            && self.completion_sequence == job.last_worker_sequence
    }
}

fn invalid_result_file(error: &PathError) -> bool {
    // Never follow a changed link or retry through an untrusted path.
    // Loss of the root authority itself remains a controller error.
    matches!(
        error,
        PathError::Io(_)
            | PathError::FileChanged
            | PathError::NotRegularFile
            | PathError::MultipleHardLinks
            | PathError::ReparsePoint
            | PathError::OversizedFile { .. }
    )
}

fn dashboard_generation_can_own_lease(
    dashboard_generation: u64,
    dashboard_state: RuntimeServiceState,
    owner_generation: u64,
) -> bool {
    owner_generation != 0
        && dashboard_generation == owner_generation
        && matches!(
            dashboard_state,
            RuntimeServiceState::Ready | RuntimeServiceState::Busy
        )
}

fn service_generation_can_own_lease(
    service_generation: u64,
    service_state: RuntimeServiceState,
    lease_generation: u64,
) -> bool {
    lease_generation != 0
        && service_generation == lease_generation
        && matches!(
            service_state,
            RuntimeServiceState::Starting | RuntimeServiceState::Ready | RuntimeServiceState::Busy
        )
}

/// A crashed generation with a bounded restart still owed is projected as
/// `starting` for the public status, but its process is gone. Treating that
/// projection as live kept the dead lease held, so a scheduled gateway (or an
/// on-demand dependency) was never re-acquired and stayed down until the whole
/// runtime restarted: Telegram sat dark for hours on 2026-11-18.
fn held_lease_generation_is_live(snapshot: &DurableServiceSnapshot, lease_generation: u64) -> bool {
    service_generation_can_own_lease(snapshot.generation, snapshot.status.state, lease_generation)
        && !snapshot_awaits_bounded_restart(snapshot)
}

fn service_state_requires_endpoint_reservation(state: RuntimeServiceState) -> bool {
    matches!(
        state,
        RuntimeServiceState::AvailableButStopped
            | RuntimeServiceState::ResourceBlocked
            | RuntimeServiceState::InstallationUnavailable
            | RuntimeServiceState::Failed
    )
}

fn service_cold_start_can_retry(exit: ProcessExitClassification) -> bool {
    matches!(exit, ProcessExitClassification::TargetExit | ProcessExitClassification::ResourceExhausted)
}

#[allow(clippy::too_many_arguments)]
fn cold_start_reacquire_schedule(
    startup_policy: ServiceStartupPolicy,
    restart_policy: RestartPolicy,
    snapshot: &DurableServiceSnapshot,
    lease_generation: u64,
    pending_acquire: bool,
    retryable_exit: bool,
    reacquire_used: bool,
    accepting_work: bool,
) -> Option<DurableServiceRestartSchedule> {
    if startup_policy != ServiceStartupPolicy::OnDemand
        || restart_policy != RestartPolicy::OnFailure
        || !matches!(snapshot.status.state, RuntimeServiceState::Starting | RuntimeServiceState::Failed)
        || snapshot.generation != lease_generation
        || !pending_acquire
        || !retryable_exit
        || reacquire_used
        || !accepting_work
    {
        return None;
    }
    match snapshot.restart {
        DurableServiceRestartStatus::Deferred(schedule)
            if !schedule.window_exhausted
                && schedule.attempts_in_window < schedule.maximum_restarts
                && schedule.eligible_at_ms < schedule.window_ends_at_ms =>
        {
            Some(schedule)
        }
        DurableServiceRestartStatus::Disabled
        | DurableServiceRestartStatus::PolicyBindingRequired
        | DurableServiceRestartStatus::Idle { .. }
        | DurableServiceRestartStatus::Deferred(_) => None,
    }
}

fn cold_start_reacquire_still_permitted(
    startup_policy: ServiceStartupPolicy,
    restart_policy: RestartPolicy,
    snapshot: &DurableServiceSnapshot,
    failed_generation: u64,
    original: DurableServiceRestartSchedule,
    now_ms: u64,
) -> bool {
    if startup_policy != ServiceStartupPolicy::OnDemand
        || restart_policy != RestartPolicy::OnFailure
    {
        return false;
    }
    if matches!(
        snapshot.status.state,
        RuntimeServiceState::Starting | RuntimeServiceState::Failed | RuntimeServiceState::ResourceBlocked
    )
        && snapshot.generation == failed_generation
    {
        return matches!(
            snapshot.restart,
            DurableServiceRestartStatus::Deferred(current)
                if current == original
                    && !current.window_exhausted
                    && current.attempts_in_window < current.maximum_restarts
                    && now_ms < current.window_ends_at_ms
        );
    }
    snapshot.generation > failed_generation
        && matches!(
            snapshot.status.state,
            RuntimeServiceState::Starting | RuntimeServiceState::Ready | RuntimeServiceState::Busy
        )
}

fn cold_start_restart_fits_deadline(
    schedule: DurableServiceRestartSchedule,
    now_ms: u64,
    now: Instant,
    pending_deadline: Option<Instant>,
) -> bool {
    pending_deadline.is_some_and(|deadline| {
        service_acquire_wait_fits_deadline(
            ServiceAcquireWait::Recovery {
                eligible_at_ms: schedule.eligible_at_ms,
                deadline_error: RuntimeServiceControlError::Unavailable,
            },
            now_ms,
            now,
            deadline,
        )
    })
}

fn service_acquire_wait_fits_deadline(
    wait: ServiceAcquireWait,
    now_ms: u64,
    now: Instant,
    deadline: Instant,
) -> bool {
    let delay = match wait {
        ServiceAcquireWait::IdleStop(_) => Duration::ZERO,
        ServiceAcquireWait::Recovery { eligible_at_ms, .. } => {
            Duration::from_millis(eligible_at_ms.saturating_sub(now_ms))
        }
    };
    now.checked_add(delay).is_some_and(|due| due < deadline)
}

/// Only for core transitions that restore the exact process authority on
/// failure. A busy writer leaves the same phase to advance on a later tick.
fn retained_service_step<T>(
    step: Result<T, DurableServiceStoreError>,
) -> Result<Option<T>, ServiceEngineError> {
    match step {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is_database_busy() => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn resource_blocked_eager_recheck_due(now_ms: u64, next_attempt_ms: Option<u64>) -> bool {
    next_attempt_ms.is_none_or(|due| now_ms >= due)
}

fn service_state_allows_automatic_eager_restart(state: RuntimeServiceState) -> bool {
    state == RuntimeServiceState::Failed
}

/// A generation that exited with a bounded restart still owed. The store
/// projects it as `starting` for the public status, so this is read from the
/// durable restart schedule rather than from that projection.
fn snapshot_awaits_bounded_restart(snapshot: &DurableServiceSnapshot) -> bool {
    matches!(snapshot.restart, DurableServiceRestartStatus::Deferred(_))
}

fn unregistered_service_is_live(snapshot: &DurableServiceSnapshot) -> bool {
    if snapshot.active_leases > 0 || snapshot.pending_leases > 0 {
        return true;
    }
    match snapshot.status.state {
        RuntimeServiceState::AvailableButStopped
        | RuntimeServiceState::Failed
        | RuntimeServiceState::InstallationUnavailable
        | RuntimeServiceState::ResourceBlocked => false,
        // Only a failed generation can have a durable deferred restart. Its
        // public "starting" projection does not mean a process exists.
        RuntimeServiceState::Starting => !snapshot_awaits_bounded_restart(snapshot),
        _ => true,
    }
}

fn eager_start_requires_fresh_host_retry(
    error: &ServiceEngineError,
    service_id: &str,
    restart_policy: RestartPolicy,
) -> bool {
    restart_policy == RestartPolicy::OnFailure
        && matches!(
            error,
            ServiceEngineError::Store(DurableServiceStoreError::Lease(
                ServiceLeaseError::RestartForbidden(failed_service)
            )) if failed_service == service_id
        )
}

fn expected_acquire_error(error: &DurableServiceStoreError) -> Option<RuntimeServiceControlError> {
    match error {
        error if error.is_database_busy() => Some(RuntimeServiceControlError::Unavailable),
        DurableServiceStoreError::ServiceNotFound(_) => Some(RuntimeServiceControlError::NotFound),
        DurableServiceStoreError::Lease(
            ServiceLeaseError::LeaseLimitReached { .. }
            | ServiceLeaseError::ServiceStopping(_)
            | ServiceLeaseError::DuplicateLease(_),
        )
        | DurableServiceStoreError::DuplicateLease(_)
        | DurableServiceStoreError::Store(StoreError::InstallationBusy(_)) => Some(RuntimeServiceControlError::Conflict),
        DurableServiceStoreError::Store(StoreError::AdmissionClosed)
        | DurableServiceStoreError::Lease(
            ServiceLeaseError::AcquisitionClosed(_)
            | ServiceLeaseError::RestartForbidden(_)
            | ServiceLeaseError::RestartLimitReached { .. },
        ) => Some(RuntimeServiceControlError::Unavailable),
        _ => None,
    }
}

fn expected_release_error(error: &DurableServiceStoreError) -> Option<RuntimeServiceControlError> {
    match error {
        error if error.is_database_busy() => Some(RuntimeServiceControlError::Unavailable),
        DurableServiceStoreError::LeaseNotFound(_) => Some(RuntimeServiceControlError::NotFound),
        DurableServiceStoreError::Store(StoreError::AdmissionClosed) => {
            Some(RuntimeServiceControlError::Unavailable)
        }
        _ => None,
    }
}

fn finish_controller_thread(
    run: std::thread::Result<Result<(), String>>,
    cleanup: std::thread::Result<Result<(), ServiceEngineError>>,
) -> Result<(), String> {
    let cleanup_error = match cleanup {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(controller_error(&error, ControllerOperation::ThreadCleanup)),
        Err(_) => Some("service-controller cleanup panicked".to_owned()),
    };
    match run {
        Ok(Ok(())) => cleanup_error.map_or(Ok(()), Err),
        Ok(Err(error)) => match cleanup_error {
            Some(cleanup) => Err(format!("{error}; cleanup also failed: {cleanup}")),
            None => Err(error),
        },
        Err(_) => match cleanup_error {
            Some(cleanup) => Err(format!(
                "service-controller thread panicked; cleanup also failed: {cleanup}"
            )),
            None => Err("service-controller thread panicked".to_owned()),
        },
    }
}

fn controller_cleanup_after_run<F>(
    run: &std::thread::Result<Result<(), String>>,
    cleanup: F,
) -> std::thread::Result<Result<(), ServiceEngineError>>
where
    F: FnOnce() -> Result<(), ServiceEngineError>,
{
    if matches!(run, Ok(Ok(()))) {
        // Every successful return from `ServiceController::run` is the result
        // of a successful bounded shutdown. Preserve the finally boundary for
        // errors and panics without replaying completed durable lifecycle work.
        Ok(Ok(()))
    } else {
        catch_unwind(AssertUnwindSafe(cleanup))
    }
}

// A lifecycle pause can close admission after the scheduler selected a due
// occurrence. It stays pending until bound, so the next open tick can submit it.
fn admitted_schedule_job(result: Result<JobRecord, RegistryError>) -> Result<Option<JobRecord>, ServiceEngineError> {
    match result {
        Ok(job) => Ok(Some(job)),
        Err(RegistryError::Store(StoreError::AdmissionClosed)) => Ok(None),
        // A writer may arrive between the last outbox poll and submission.
        // The schedule key contains the same durable decision epoch or due
        // time next tick. No worker starts directly from this call.
        Err(RegistryError::Store(error)) if error.is_database_busy() => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn finish_controller_drain(
    error: ServiceEngineError,
    operation: ControllerOperation,
    already_shutting_down: bool,
    cleanup: Result<(), ServiceEngineError>,
) -> Result<(), String> {
    if already_shutting_down && matches!(
        error,
        ServiceEngineError::JobStore(StoreError::AdmissionClosed)
            | ServiceEngineError::Store(DurableServiceStoreError::Store(StoreError::AdmissionClosed))
    ) {
        return cleanup.map_err(|error| controller_error(&error, ControllerOperation::ShutdownDrain));
    }
    Err(join_controller_errors(error, cleanup.err(), operation))
}

fn join_controller_errors(
    error: ServiceEngineError,
    cleanup: Option<ServiceEngineError>,
    operation: ControllerOperation,
) -> String {
    let message = controller_error(&error, operation);
    match cleanup {
        Some(cleanup) => format!("{message}; cleanup also failed: {}",
            controller_error(&cleanup, ControllerOperation::ShutdownDrain)),
        None => message,
    }
}

struct EndpointReservations {
    slots: [Option<TcpListener>; TrustedServiceEnvironmentSource::COUNT],
    auxiliary_slots: [Option<TcpListener>; ServiceAuxiliaryEndpoint::COUNT],
}

fn auxiliary_endpoints_for(
    source: TrustedServiceEnvironmentSource,
) -> &'static [ServiceAuxiliaryEndpoint] {
    const NONE: &[ServiceAuxiliaryEndpoint] = &[];
    const POSTIZ: &[ServiceAuxiliaryEndpoint] = &[ServiceAuxiliaryEndpoint::PostizWeb];
    const INBOX: &[ServiceAuxiliaryEndpoint] = &[
        ServiceAuxiliaryEndpoint::InboxWeb,
        ServiceAuxiliaryEndpoint::InboxDatabase,
        ServiceAuxiliaryEndpoint::InboxRedis,
        ServiceAuxiliaryEndpoint::InboxRedisHttp,
    ];
    match source {
        TrustedServiceEnvironmentSource::PostizCoordinator => POSTIZ,
        TrustedServiceEnvironmentSource::InboxZeroStack => INBOX,
        _ => NONE,
    }
}

impl EndpointReservations {
    fn release(&mut self, source: TrustedServiceEnvironmentSource) -> bool {
        if self.slots[source.index()].is_none()
            || auxiliary_endpoints_for(source)
                .iter()
                .any(|endpoint| self.auxiliary_slots[endpoint.index()].is_none())
        {
            return false;
        }
        self.slots[source.index()].take();
        for endpoint in auxiliary_endpoints_for(source) {
            self.auxiliary_slots[endpoint.index()].take();
        }
        true
    }

    fn reserve(
        &mut self,
        source: TrustedServiceEnvironmentSource,
        endpoints: &ServiceEndpointMap,
    ) -> io::Result<()> {
        let required_auxiliaries = auxiliary_endpoints_for(source);
        if self.slots[source.index()].is_some()
            && required_auxiliaries
                .iter()
                .all(|endpoint| self.auxiliary_slots[endpoint.index()].is_some())
        {
            return Ok(());
        }
        if self.slots[source.index()].is_some()
            || required_auxiliaries
                .iter()
                .any(|endpoint| self.auxiliary_slots[endpoint.index()].is_some())
        {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "partial service endpoint reservation",
            ));
        }
        let primary = TcpListener::bind(SocketAddrV4::new(
            Ipv4Addr::LOCALHOST,
            endpoints.port_for(source).get(),
        ))?;
        let mut auxiliaries = Vec::with_capacity(required_auxiliaries.len());
        for endpoint in required_auxiliaries {
            auxiliaries.push((
                *endpoint,
                TcpListener::bind(SocketAddrV4::new(
                    Ipv4Addr::LOCALHOST,
                    endpoints.auxiliary_port_for(*endpoint).get(),
                ))?,
            ));
        }
        self.slots[source.index()] = Some(primary);
        for (endpoint, listener) in auxiliaries {
            self.auxiliary_slots[endpoint.index()] = Some(listener);
        }
        Ok(())
    }

    #[cfg(test)]
    fn is_reserved(&self, source: TrustedServiceEnvironmentSource) -> bool {
        self.slots[source.index()].is_some()
            && auxiliary_endpoints_for(source)
                .iter()
                .all(|endpoint| self.auxiliary_slots[endpoint.index()].is_some())
    }
}

fn allocate_service_endpoints(
) -> Result<(ServiceEndpointMap, EndpointReservations), ServiceEngineError> {
    let bind = || {
        TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(ServiceEngineError::EndpointAllocation)
    };
    let mut ports = [0u16; TrustedServiceEnvironmentSource::COUNT];
    let mut slots = std::array::from_fn(|_| None);
    for source in TrustedServiceEnvironmentSource::ALL {
        let listener = bind()?;
        ports[source.index()] = listener
            .local_addr()
            .map_err(ServiceEngineError::EndpointAllocation)?
            .port();
        slots[source.index()] = Some(listener);
    }
    let mut auxiliary_ports = [0u16; ServiceAuxiliaryEndpoint::COUNT];
    let mut auxiliary_slots = std::array::from_fn(|_| None);
    for endpoint in ServiceAuxiliaryEndpoint::ALL {
        let listener = bind()?;
        auxiliary_ports[endpoint.index()] = listener
            .local_addr()
            .map_err(ServiceEngineError::EndpointAllocation)?
            .port();
        auxiliary_slots[endpoint.index()] = Some(listener);
    }
    Ok((
        ServiceEndpointMap::new(ports, auxiliary_ports)?,
        EndpointReservations {
            slots,
            auxiliary_slots,
        },
    ))
}

struct ClampedRuntimeClock {
    base_wall_ms: u64,
    base_instant: Instant,
    last_ms: u64,
}

impl ClampedRuntimeClock {
    fn new() -> Self {
        let wall_ms = system_time_ms();
        Self {
            base_wall_ms: wall_ms,
            base_instant: Instant::now(),
            last_ms: wall_ms,
        }
    }

    fn now_ms(&mut self) -> u64 {
        let elapsed_ms = u64::try_from(self.base_instant.elapsed().as_millis()).unwrap_or(u64::MAX);
        let monotonic_wall = self.base_wall_ms.saturating_add(elapsed_ms);
        self.last_ms = self
            .last_ms
            .max(monotonic_wall)
            .max(system_time_ms())
            .min(i64::MAX as u64);
        self.last_ms
    }
}

fn system_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
        .min(i64::MAX as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending_schedule(id: &str, kind: RuntimeScheduleKind) -> RuntimeScheduleSnapshot {
        RuntimeScheduleSnapshot {
            schedule_id: id.into(),
            kind,
            desired_state: RuntimeScheduleDesiredState::Stopped,
            decision_epoch: 3,
            owner_user_id: None,
            initial_delay_ms: None,
            interval_ms: None,
            next_fire_at_ms: None,
            pending_due_at_ms: None,
            inflight_job_id: None,
            reconcile_trigger: Some(RuntimeReconcileTrigger::Startup),
            reconcile_requested_state: None,
            reconcile_owner_user_id: None,
            reconcile_job_id: Some("job3".into()),
            launch_configuration: None,
            configuration_fingerprint: None,
        }
    }

    #[test]
    fn worker_decision_requires_matching_binding_valid_timing_and_mailbox_owner() {
        let mut schedule = pending_schedule("email-poll", RuntimeScheduleKind::Dynamic);
        let valid = serde_json::json!({
            "kind": "runtime-schedule-reconciliation",
            "scheduleId": "email-poll",
            "decisionEpoch": 3,
            "desiredState": "running",
            "ownerUserId": 7,
            "initialDelayMs": 0,
            "intervalMs": MAX_TIMEOUT_MS,
            "reason": "configured",
        });
        let accepts = |value, snapshot: &RuntimeScheduleSnapshot| {
            serde_json::from_value::<BackgroundReconcileResult>(value)
                .is_ok_and(|result| result.matches_schedule(snapshot))
        };
        assert!(accepts(valid.clone(), &schedule));
        for (field, invalid) in [
            ("kind", serde_json::json!("unrecognized")),
            ("scheduleId", serde_json::json!("skills-catalog-refresh")),
            ("decisionEpoch", serde_json::json!(2)),
            ("initialDelayMs", serde_json::json!(MAX_TIMEOUT_MS + 1)),
            ("intervalMs", serde_json::json!(0)),
            ("intervalMs", serde_json::json!(MAX_TIMEOUT_MS + 1)),
            ("ownerUserId", serde_json::json!(0)),
            ("ownerUserId", serde_json::json!(MAX_JSON_SAFE_INTEGER + 1)),
            ("ownerUserId", serde_json::json!(null)),
            ("reason", serde_json::json!("   ")),
            ("reason", serde_json::json!("x".repeat(8193))),
        ] {
            let mut value = valid.clone();
            value[field] = invalid;
            assert!(!accepts(value, &schedule), "{field}");
        }
        let mut anonymous = valid.clone();
        anonymous["ownerUserId"] = serde_json::Value::Null;
        anonymous["desiredState"] = "stopped".into();
        assert!(accepts(anonymous.clone(), &schedule));
        anonymous["scheduleId"] = "skills-catalog-refresh".into();
        anonymous["desiredState"] = "running".into();
        assert!(accepts(
            anonymous,
            &pending_schedule("skills-catalog-refresh", RuntimeScheduleKind::Dynamic)
        ));
        schedule.reconcile_trigger = Some(RuntimeReconcileTrigger::Explicit);
        schedule.reconcile_requested_state = Some(RuntimeScheduleDesiredState::Running);
        schedule.reconcile_owner_user_id = Some(8);
        assert!(!accepts(valid.clone(), &schedule));
        schedule.reconcile_owner_user_id = Some(7);
        assert!(accepts(valid.clone(), &schedule));
        schedule.reconcile_requested_state = Some(RuntimeScheduleDesiredState::Stopped);
        assert!(!accepts(valid.clone(), &schedule));
        schedule.reconcile_trigger = None;
        assert!(!accepts(valid, &schedule));
    }

    #[test]
    fn worker_gateway_decision_cannot_cross_services_epochs_or_owners() {
        let mut schedule = pending_schedule("telegram-gateway", RuntimeScheduleKind::Gateway);
        let mut value = serde_json::json!({
            "kind": "runtime-service-reconciliation",
            "gateway": "telegram",
            "serviceId": "telegram-gateway",
            "decisionEpoch": 3,
            "desiredState": "running",
            "ownerUserId": 7,
            "reason": "configured",
        });
        let accepts = |value, snapshot: &RuntimeScheduleSnapshot| {
            serde_json::from_value::<BackgroundReconcileResult>(value)
                .is_ok_and(|result| result.matches_schedule(snapshot))
        };
        assert!(accepts(value.clone(), &schedule));
        schedule.decision_epoch = 4;
        assert!(!accepts(value.clone(), &schedule));
        schedule.decision_epoch = 3;
        value["gateway"] = "whatsapp".into();
        assert!(!accepts(value.clone(), &schedule));
        value["gateway"] = "telegram".into();
        value["ownerUserId"] = serde_json::Value::Null;
        assert!(!accepts(value.clone(), &schedule));
        value["desiredState"] = "stopped".into();
        assert!(accepts(value, &schedule));
    }

    #[test]
    fn worker_result_refusals_do_not_mask_loss_of_root_authority() {
        assert!(invalid_result_file(&PathError::Io(
            io::ErrorKind::NotFound.into()
        )));
        assert!(invalid_result_file(&PathError::OversizedFile {
            maximum_bytes: 10
        }));
        assert!(invalid_result_file(&PathError::MultipleHardLinks));
        assert!(invalid_result_file(&PathError::FileChanged));
        assert!(invalid_result_file(&PathError::ReparsePoint));
        assert!(!invalid_result_file(&PathError::RootChanged("data")));
        assert!(!invalid_result_file(&PathError::WrongAuthority("data")));
        assert!(!invalid_result_file(&PathError::EscapedRoot("data")));
    }

    #[test]
    fn terminal_service_restart_failures_are_expected_unavailability() {
        for error in [
            DurableServiceStoreError::Lease(ServiceLeaseError::RestartForbidden(
                "mem0-semantic-engine".to_owned(),
            )),
            DurableServiceStoreError::Lease(ServiceLeaseError::RestartLimitReached {
                service_id: "mem0-semantic-engine".to_owned(),
                maximum: 2,
            }),
        ] {
            assert_eq!(
                expected_acquire_error(&error),
                Some(RuntimeServiceControlError::Unavailable),
            );
        }
    }

    #[test]
    fn worker_dependency_reply_preserves_owner_lost_as_a_private_typed_outcome() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let reply = AcquireReplySender::WorkerDependency(sender);
        assert!(reply.send_owner_lost());
        assert_eq!(
            receiver.recv().unwrap(),
            Err(WorkerServiceDependencyAcquireError::OwnerLost)
        );

        let (sender, receiver) = mpsc::sync_channel(1);
        let reply = AcquireReplySender::WorkerDependency(sender);
        assert!(reply.send_control(Err(RuntimeServiceControlError::Unavailable)));
        assert_eq!(
            receiver.recv().unwrap(),
            Err(WorkerServiceDependencyAcquireError::Control(
                RuntimeServiceControlError::Unavailable,
            ))
        );
    }

    #[test]
    fn a_full_controller_queue_does_not_drop_a_live_worker_release() {
        let (commands, receiver) = mpsc::sync_channel(1);
        let control = WorkerServiceDependencyControl {
            commands,
            service_acquire_timeouts: Arc::new(BTreeMap::new()),
            shutdown_released_leases: Arc::new(AtomicBool::new(false)),
        };
        assert!(control.commands.try_send(ControllerCommand::Shutdown).is_ok());
        let worker = control.clone();
        let release = thread::spawn(move || worker.release(WorkerServiceDependencyLease {
            lease_id: "held".into(),
            service_id: "chatmock".into(),
        }));
        thread::sleep(Duration::from_millis(100));
        assert!(!release.is_finished(), "queue pressure lost the release");
        assert!(matches!(receiver.recv(), Ok(ControllerCommand::Shutdown)));
        let ControllerCommand::ReleaseWorkerDependency { lease_id, reply } =
            receiver.recv_timeout(Duration::from_secs(3)).unwrap()
        else {
            panic!("expected the original release");
        };
        assert_eq!(lease_id, "held");
        assert!(!release.is_finished());
        reply.send(Ok(RuntimeServiceLeaseReleaseResponse { ok: true, released: true })).unwrap();
        assert_eq!(release.join().unwrap(), Ok(()));
        assert!(matches!(receiver.try_recv(), Err(mpsc::TryRecvError::Empty)));
    }

    #[test]
    fn worker_release_after_shutdown_requires_a_committed_lease_drain() {
        let (commands, receiver) = mpsc::sync_channel(1);
        let control = WorkerServiceDependencyControl {
            commands,
            service_acquire_timeouts: Arc::new(BTreeMap::new()),
            shutdown_released_leases: Arc::new(AtomicBool::new(false)),
        };
        let lease = WorkerServiceDependencyLease {
            lease_id: "held".into(),
            service_id: "chatmock".into(),
        };
        let worker = control.clone();
        let held = lease.clone();
        let release = thread::spawn(move || worker.release(held));
        let queued = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        // A full queue is not proof of release, even if a shutdown command
        // has already been sent. A deadline still bounds the wait.
        assert!(control.commands.try_send(ControllerCommand::Shutdown).is_ok());
        assert_eq!(
            control.enqueue(ControllerCommand::Shutdown, Instant::now()),
            Err(RuntimeServiceControlError::Unavailable)
        );
        let other = control.clone();
        let blocked = lease.clone();
        let waiting = thread::spawn(move || other.release(blocked));
        thread::sleep(Duration::from_millis(50));
        assert!(!waiting.is_finished());
        control.shutdown_released_leases.store(true, Ordering::Release);
        // The controller can still be draining process trees and holding the
        // queued reply channel open. The worker must not block on that drain.
        assert_eq!(release.join().unwrap(), Ok(()));
        assert_eq!(waiting.join().unwrap(), Ok(()));
        drop(queued);
        drop(receiver);
        assert_eq!(control.release(lease), Ok(()));
    }

    #[test]
    fn recall_tail_bounds_decoding_and_keeps_complete_newest_diagnostics() {
        let mut bytes = vec![0xff; 524_142];
        bytes.extend_from_slice(b"\nkept\0\r\nlast\n");
        assert_eq!(bounded_recall_log_tail(&bytes), ["kept", "last"]);
        let mut expanded = vec![0xff; MAX_RECALL_LOG_TAIL_BYTES];
        expanded.extend_from_slice(b"\nlast");
        assert_eq!(bounded_recall_log_tail(&expanded), ["last"]);
    }

    #[test]
    fn worker_dependency_release_is_idempotent_after_service_revocation() {
        let released = RuntimeServiceLeaseReleaseResponse {
            ok: true,
            released: true,
        };
        assert_eq!(finish_worker_dependency_release(Ok(released)), Ok(()));
        assert_eq!(
            finish_worker_dependency_release(Err(RuntimeServiceControlError::NotFound)),
            Ok(())
        );
        assert_eq!(
            finish_worker_dependency_release(Err(RuntimeServiceControlError::Unavailable)),
            Err(RuntimeServiceControlError::Unavailable)
        );
    }

    #[test]
    fn service_acquire_deadlines_follow_the_manifest_cold_start() {
        let voicebox = service_acquire_timeouts(1_800_000, 60_000);
        assert_eq!(
            voicebox.pending,
            Duration::from_millis(1_800_000 + SERVICE_LEASE_SETTLEMENT_GRACE_MS),
        );
        assert_eq!(
            voicebox.response,
            Duration::from_millis(
                1_800_000 + 60_000 + 2_000 + SERVICE_LEASE_SETTLEMENT_GRACE_MS + SERVICE_LEASE_RESPONSE_GRACE_MS,
            ),
        );
        assert!(voicebox.response > voicebox.pending);
        assert!(voicebox.response > CONTROL_RESPONSE_TIMEOUT);
    }

    #[test]
    fn idle_wait_budget_preserves_startup_and_closed_transport_bounds() {
        let timeouts = service_acquire_timeouts(30_000, 60_000);
        assert_eq!(timeouts.pending, Duration::from_secs(35));
        assert_eq!(timeouts.idle_pending, Duration::from_secs(97));
        assert_eq!(timeouts.response, Duration::from_secs(102));
        // Oversized manifest shutdown values cannot increase the wait beyond
        // the actual process owner's five-minute graceful-stop ceiling.
        let maximum = service_acquire_timeouts(
            breadboard_runtime_protocol::MAX_TIMEOUT_MS,
            breadboard_runtime_protocol::MAX_TIMEOUT_MS,
        );
        assert_eq!(maximum.response.as_millis(),
            u128::from(breadboard_runtime_protocol::MAX_SERVICE_LEASE_ACQUIRE_TIMEOUT_MS));
        assert_eq!((maximum.idle_pending - maximum.pending).as_millis(),
            u128::from(breadboard_runtime_protocol::MAX_SERVICE_IDLE_STOP_WAIT_MS));
    }

    #[test]
    fn idle_wait_is_distinct_from_generic_conflicts_and_failure_stops() {
        assert_eq!(expected_acquire_error(&DurableServiceStoreError::IdleStopPending {
            service_id: "inbox-zero-stack".into(), generation: 8,
        }), None);
        for error in [
            DurableServiceStoreError::Lease(ServiceLeaseError::ServiceStopping("inbox-zero-stack".into())),
            DurableServiceStoreError::Store(StoreError::InstallationBusy("inbox-zero-stack".into())),
            DurableServiceStoreError::DuplicateLease("existing-lease".into()),
        ] {
            assert_eq!(expected_acquire_error(&error), Some(RuntimeServiceControlError::Conflict));
        }
    }

    fn service_status(
        id: &str,
        required: bool,
        startup_policy: ServiceStartupPolicy,
        state: RuntimeServiceState,
    ) -> RuntimeServiceStatus {
        RuntimeServiceStatus {
            id: id.to_owned(),
            display_name: id.to_owned(),
            required,
            startup_policy,
            state,
            last_error: None,
            restarts: 0,
            adopted: false,
        }
    }

    fn failed_service_snapshot(
        generation: u64,
        schedule: DurableServiceRestartSchedule,
    ) -> DurableServiceSnapshot {
        DurableServiceSnapshot {
            status: service_status(
                "gbrain",
                true,
                ServiceStartupPolicy::OnDemand,
                RuntimeServiceState::Failed,
            ),
            admission_denial: None,
            generation,
            pending_leases: 0,
            active_leases: 0,
            acquisition_closed: false,
            next_lease_expiry_ms: None,
            restart: DurableServiceRestartStatus::Deferred(schedule),
        }
    }

    #[test]
    fn cold_start_reacquire_is_bounded_for_process_and_memory_exits() {
        let schedule = DurableServiceRestartSchedule {
            eligible_at_ms: 110,
            window_ends_at_ms: 1_100,
            attempts_in_window: 0,
            maximum_restarts: 2,
            window_exhausted: false,
        };
        let mut snapshot = failed_service_snapshot(7, schedule);
        // The durable store shows "starting" during backoff even though the
        // previous process tree already exited.
        snapshot.status.state = RuntimeServiceState::Starting;
        assert_eq!(
            cold_start_reacquire_schedule(
                ServiceStartupPolicy::OnDemand,
                RestartPolicy::OnFailure,
                &snapshot,
                7,
                true,
                true,
                false,
                true,
            ),
            Some(schedule)
        );
        assert!(service_cold_start_can_retry(ProcessExitClassification::TargetExit));
        assert!(service_cold_start_can_retry(ProcessExitClassification::ResourceExhausted));
        assert!(!service_cold_start_can_retry(ProcessExitClassification::Stopped));

        for (pending_worker, target_exit, used, accepting) in [
            (false, true, false, true),
            (true, false, false, true),
            (true, true, true, true),
            (true, true, false, false),
        ] {
            assert_eq!(
                cold_start_reacquire_schedule(
                    ServiceStartupPolicy::OnDemand,
                    RestartPolicy::OnFailure,
                    &snapshot,
                    7,
                    pending_worker,
                    target_exit,
                    used,
                    accepting,
                ),
                None
            );
        }
        assert_eq!(
            cold_start_reacquire_schedule(
                ServiceStartupPolicy::Eager,
                RestartPolicy::OnFailure,
                &snapshot,
                7,
                true,
                true,
                false,
                true,
            ),
            None
        );
        assert_eq!(
            cold_start_reacquire_schedule(
                ServiceStartupPolicy::OnDemand,
                RestartPolicy::Never,
                &snapshot,
                7,
                true,
                true,
                false,
                true,
            ),
            None
        );

        let mut resource_blocked = snapshot.clone();
        resource_blocked.status.state = RuntimeServiceState::ResourceBlocked;
        assert_eq!(
            cold_start_reacquire_schedule(
                ServiceStartupPolicy::OnDemand,
                RestartPolicy::OnFailure,
                &resource_blocked,
                7,
                true,
                true,
                false,
                true,
            ),
            None
        );

        let exhausted = failed_service_snapshot(
            7,
            DurableServiceRestartSchedule {
                eligible_at_ms: 1_100,
                window_ends_at_ms: 1_100,
                attempts_in_window: 2,
                maximum_restarts: 2,
                window_exhausted: true,
            },
        );
        assert_eq!(
            cold_start_reacquire_schedule(
                ServiceStartupPolicy::OnDemand,
                RestartPolicy::OnFailure,
                &exhausted,
                7,
                true,
                true,
                false,
                true,
            ),
            None
        );
    }

    #[test]
    fn cold_start_reacquire_preserves_schedule_and_original_deadline() {
        let schedule = DurableServiceRestartSchedule {
            eligible_at_ms: 110,
            window_ends_at_ms: 1_100,
            attempts_in_window: 0,
            maximum_restarts: 2,
            window_exhausted: false,
        };
        let snapshot = failed_service_snapshot(7, schedule);
        assert!(cold_start_reacquire_still_permitted(
            ServiceStartupPolicy::OnDemand,
            RestartPolicy::OnFailure,
            &snapshot,
            7,
            schedule,
            109,
        ));
        let mut resource_blocked = snapshot.clone();
        resource_blocked.status.state = RuntimeServiceState::ResourceBlocked;
        assert!(cold_start_reacquire_still_permitted(
            ServiceStartupPolicy::OnDemand,
            RestartPolicy::OnFailure,
            &resource_blocked,
            7,
            schedule,
            109,
        ));

        let mut changed_schedule = snapshot.clone();
        changed_schedule.restart =
            DurableServiceRestartStatus::Deferred(DurableServiceRestartSchedule {
                eligible_at_ms: 120,
                ..schedule
            });
        assert!(!cold_start_reacquire_still_permitted(
            ServiceStartupPolicy::OnDemand,
            RestartPolicy::OnFailure,
            &changed_schedule,
            7,
            schedule,
            120,
        ));

        let now = Instant::now();
        assert!(cold_start_restart_fits_deadline(
            schedule,
            100,
            now,
            now.checked_add(Duration::from_millis(11)),
        ));
        assert!(!cold_start_restart_fits_deadline(
            schedule,
            100,
            now,
            now.checked_add(Duration::from_millis(10)),
        ));
        assert!(!cold_start_restart_fits_deadline(
            schedule, 100, now, None,
        ));
    }

    #[test]
    fn resource_recovery_wait_preserves_the_original_deadline_and_admission_error() {
        let now = Instant::now();
        let denial = RuntimeServiceControlError::ResourceExhausted {
            required_headroom_mb: 4_100,
            available_headroom_mb: 2_000,
        };
        let wait = ServiceAcquireWait::Recovery {
            eligible_at_ms: 1_000 + SERVICE_RESOURCE_RECHECK_MS,
            deadline_error: denial,
        };
        assert_eq!(wait.deadline_error(), denial);
        let exact_delay = Duration::from_millis(SERVICE_RESOURCE_RECHECK_MS);
        assert!(!service_acquire_wait_fits_deadline(wait, 1_000, now, now + exact_delay));
        assert!(service_acquire_wait_fits_deadline(
            wait,
            1_000,
            now,
            now + exact_delay + Duration::from_millis(1),
        ));
    }

    #[test]
    fn required_on_demand_services_do_not_hold_startup_admission_closed() {
        let statuses = RwLock::new(vec![
            service_status(
                "dashboard",
                true,
                ServiceStartupPolicy::Eager,
                RuntimeServiceState::Ready,
            ),
            service_status(
                "gbrain",
                true,
                ServiceStartupPolicy::OnDemand,
                RuntimeServiceState::AvailableButStopped,
            ),
        ]);
        let required_startup_services = BTreeSet::from(["dashboard".to_owned()]);

        assert!(required_startup_services_are_ready(
            &statuses,
            &required_startup_services,
        ));
    }

    #[test]
    fn requested_shutdown_is_not_misclassified_as_an_admission_failure() {
        let shutdown = ShutdownCoordinator::default();
        assert!(shutdown.request_shutdown());

        assert!(open_runtime_admission_if_running(&shutdown).is_ok());
        assert!(!shutdown.is_accepting_work());
    }

    #[test]
    fn unavailable_admission_still_fails_closed_during_reconciliation() {
        let shutdown = ShutdownCoordinator::default();
        let error = open_runtime_admission_if_running(&shutdown).unwrap_err();

        assert_eq!(
            error.to_string(),
            "the service controller failed: runtime admission stayed closed"
        );
        assert!(!shutdown.is_accepting_work());
    }

    #[test]
    fn required_eager_services_remain_fail_closed_until_ready() {
        let required_startup_services = BTreeSet::from(["workspace".to_owned()]);
        for state in [
            RuntimeServiceState::AvailableButStopped,
            RuntimeServiceState::Starting,
            RuntimeServiceState::ResourceBlocked,
            RuntimeServiceState::InstallationUnavailable,
            RuntimeServiceState::Failed,
            RuntimeServiceState::Stopping,
        ] {
            let statuses = RwLock::new(vec![service_status(
                "workspace",
                true,
                ServiceStartupPolicy::Eager,
                state,
            )]);
            assert!(!required_startup_services_are_ready(
                &statuses,
                &required_startup_services,
            ));
        }

        for state in [RuntimeServiceState::Ready, RuntimeServiceState::Busy] {
            let statuses = RwLock::new(vec![service_status(
                "workspace",
                true,
                ServiceStartupPolicy::Eager,
                state,
            )]);
            assert!(required_startup_services_are_ready(
                &statuses,
                &required_startup_services,
            ));
        }
    }

    #[test]
    fn missing_manifest_required_startup_status_remains_fail_closed() {
        let statuses = RwLock::new(vec![service_status(
            "gbrain",
            true,
            ServiceStartupPolicy::OnDemand,
            RuntimeServiceState::AvailableButStopped,
        )]);
        let required_startup_services = BTreeSet::from(["dashboard".to_owned()]);

        assert!(!required_startup_services_are_ready(
            &statuses,
            &required_startup_services,
        ));
    }

    #[test]
    fn dashboard_lease_owner_is_exact_generation_and_ready_state() {
        assert!(dashboard_generation_can_own_lease(
            7,
            RuntimeServiceState::Ready,
            7
        ));
        assert!(!dashboard_generation_can_own_lease(
            7,
            RuntimeServiceState::Ready,
            6
        ));
        assert!(!dashboard_generation_can_own_lease(
            7,
            RuntimeServiceState::Ready,
            0
        ));
        assert!(!dashboard_generation_can_own_lease(
            7,
            RuntimeServiceState::Starting,
            7
        ));
        assert!(!dashboard_generation_can_own_lease(
            7,
            RuntimeServiceState::Failed,
            7
        ));
    }

    #[test]
    fn retired_service_with_a_deferred_retry_cannot_block_a_new_manifest() {
        let mut removed = failed_service_snapshot(7, DurableServiceRestartSchedule {
            eligible_at_ms: 110,
            window_ends_at_ms: 1_100,
            attempts_in_window: 1,
            maximum_restarts: 2,
            window_exhausted: false,
        });
        removed.status.state = RuntimeServiceState::Starting;
        assert!(!unregistered_service_is_live(&removed));
        removed.pending_leases = 1;
        assert!(unregistered_service_is_live(&removed));
        removed.pending_leases = 0;
        removed.active_leases = 1;
        assert!(unregistered_service_is_live(&removed));
        removed.active_leases = 0;
        removed.restart = DurableServiceRestartStatus::Idle {
            attempts_in_window: 0,
            window_ends_at_ms: None,
        };
        for state in [
            RuntimeServiceState::Starting,
            RuntimeServiceState::Ready,
            RuntimeServiceState::Busy,
            RuntimeServiceState::Stopping,
        ] {
            removed.status.state = state;
            assert!(unregistered_service_is_live(&removed));
        }
    }

    #[test]
    fn a_crashed_generation_awaiting_restart_releases_its_held_lease() {
        let schedule = DurableServiceRestartSchedule {
            eligible_at_ms: 110,
            window_ends_at_ms: 1_100,
            attempts_in_window: 1,
            maximum_restarts: 2,
            window_exhausted: false,
        };
        // The store projects this exact shape as `starting`.
        let mut crashed = failed_service_snapshot(7, schedule);
        crashed.status.state = RuntimeServiceState::Starting;
        assert!(!held_lease_generation_is_live(&crashed, 7));

        let mut running = crashed.clone();
        running.restart = DurableServiceRestartStatus::Idle {
            attempts_in_window: 1,
            window_ends_at_ms: Some(1_100),
        };
        for state in [RuntimeServiceState::Starting, RuntimeServiceState::Ready, RuntimeServiceState::Busy] {
            running.status.state = state;
            assert!(held_lease_generation_is_live(&running, 7));
        }
        assert!(!held_lease_generation_is_live(&running, 6));
    }

    #[test]
    fn service_lease_cannot_survive_a_terminal_or_stale_generation() {
        for state in [
            RuntimeServiceState::Starting,
            RuntimeServiceState::Ready,
            RuntimeServiceState::Busy,
        ] {
            assert!(service_generation_can_own_lease(4, state, 4));
        }
        for state in [
            RuntimeServiceState::AvailableButStopped,
            RuntimeServiceState::ResourceBlocked,
            RuntimeServiceState::InstallationUnavailable,
            RuntimeServiceState::Failed,
            RuntimeServiceState::Stopping,
        ] {
            assert!(!service_generation_can_own_lease(4, state, 4));
        }
        assert!(!service_generation_can_own_lease(
            5,
            RuntimeServiceState::Ready,
            4
        ));
    }

    #[test]
    fn resource_blocked_status_is_not_an_automatic_eager_restart_candidate() {
        assert!(service_state_allows_automatic_eager_restart(
            RuntimeServiceState::Failed
        ));
        for state in [
            RuntimeServiceState::AvailableButStopped,
            RuntimeServiceState::Starting,
            RuntimeServiceState::Ready,
            RuntimeServiceState::Busy,
            RuntimeServiceState::ResourceBlocked,
            RuntimeServiceState::InstallationUnavailable,
            RuntimeServiceState::Stopping,
        ] {
            assert!(!service_state_allows_automatic_eager_restart(state));
        }
    }

    #[test]
    fn resource_blocked_eager_service_is_rechecked_on_a_slow_cadence() {
        assert!(resource_blocked_eager_recheck_due(1_000, None));
        assert!(!resource_blocked_eager_recheck_due(
            1_000,
            Some(1_000 + SERVICE_RESOURCE_RECHECK_MS)
        ));
        assert!(resource_blocked_eager_recheck_due(
            1_000 + SERVICE_RESOURCE_RECHECK_MS,
            Some(1_000 + SERVICE_RESOURCE_RECHECK_MS)
        ));
    }

    #[test]
    fn fresh_host_rearms_only_nonretryable_terminal_eager_state() {
        let terminal = ServiceEngineError::Store(DurableServiceStoreError::Lease(
            ServiceLeaseError::RestartForbidden("dashboard".to_owned()),
        ));
        assert!(eager_start_requires_fresh_host_retry(
            &terminal,
            "dashboard",
            RestartPolicy::OnFailure,
        ));
        assert!(!eager_start_requires_fresh_host_retry(
            &terminal,
            "chatmock",
            RestartPolicy::OnFailure,
        ));
        assert!(!eager_start_requires_fresh_host_retry(
            &terminal,
            "dashboard",
            RestartPolicy::Never,
        ));
        assert!(!eager_start_requires_fresh_host_retry(
            &ServiceEngineError::RequiredServiceUnavailable("dashboard".to_owned()),
            "dashboard",
            RestartPolicy::OnFailure,
        ));
    }

    #[test]
    fn failed_recall_retries_with_a_bounded_doubling_backoff() {
        let mut recovery = RecallRecovery::default();
        recovery.schedule(1_000);
        assert_eq!(recovery.due_ms, 61_000);
        let mut delays = Vec::new();
        for _ in 0..8 {
            delays.push(recovery.delay_ms);
            recovery.backoff();
        }
        assert_eq!(
            delays,
            [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000, 1_800_000]
        );
        assert_eq!(RecallRecovery::default().delay_ms, RECALL_RECOVERY_MIN_MS);
    }

    #[test]
    fn recall_configuration_change_waits_for_complete_tree_exit() {
        let mut barrier = Some(8);
        for state in [
            RuntimeServiceState::Starting,
            RuntimeServiceState::Ready,
            RuntimeServiceState::Busy,
            RuntimeServiceState::Stopping,
        ] {
            assert!(!advance_recall_restart_barrier(&mut barrier, 9, state));
            assert_eq!(barrier, Some(9));
        }
        assert!(advance_recall_restart_barrier(
            &mut barrier,
            9,
            RuntimeServiceState::AvailableButStopped,
        ));
        assert_eq!(barrier, None);
        assert!(advance_recall_restart_barrier(
            &mut barrier,
            10,
            RuntimeServiceState::Ready,
        ));
    }

    #[test]
    fn exact_endpoint_can_be_reacquired_and_collision_is_rejected() {
        let (endpoints, mut reservations) = allocate_service_endpoints().unwrap();
        for allocated in TrustedServiceEnvironmentSource::ALL {
            assert!(reservations.is_reserved(allocated));
            assert_ne!(endpoints.port_for(allocated).get(), 0);
        }
        let source = TrustedServiceEnvironmentSource::Hermes;
        let port = endpoints.port_for(source).get();
        assert!(reservations.is_reserved(source));
        assert!(reservations.release(source));
        assert!(!reservations.is_reserved(source));

        let unrelated = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).unwrap();
        assert!(reservations.reserve(source, &endpoints).is_err());
        assert!(!reservations.is_reserved(source));
        drop(unrelated);

        reservations.reserve(source, &endpoints).unwrap();
        assert!(reservations.is_reserved(source));
    }

    #[test]
    fn scheduled_admission_defers_a_closed_gate_but_rejects_bad_requests() {
        assert!(matches!(admitted_schedule_job(Err(RegistryError::Store(StoreError::AdmissionClosed))), Ok(None)));
        let invalid = RegistryError::Store(StoreError::InvalidInput("bad schedule".into()));
        assert!(matches!(admitted_schedule_job(Err(invalid)), Err(ServiceEngineError::Registry(_))));
    }

    #[test]
    fn admission_closed_during_requested_shutdown_still_requires_a_successful_drain() {
        let closed = || ServiceEngineError::JobStore(StoreError::AdmissionClosed);
        let nested = ServiceEngineError::Store(DurableServiceStoreError::Store(StoreError::AdmissionClosed));
        let failure = || ServiceEngineError::Invariant("failed physical drain");
        let operation = ControllerOperation::Drive;
        assert!(finish_controller_drain(closed(), operation, true, Ok(())).is_ok());
        assert!(finish_controller_drain(nested, operation, true, Ok(())).is_ok());
        assert_eq!(finish_controller_drain(closed(), operation, false, Ok(())), Err(closed().to_string()));
        assert_eq!(finish_controller_drain(failure(), operation, true, Ok(())), Err(failure().to_string()));
        assert_eq!(finish_controller_drain(closed(), operation, true, Err(failure())), Err(failure().to_string()));
    }

    #[test]
    fn controller_join_retains_bounded_io_details_and_non_io_cleanup() {
        let error = ServiceEngineError::Path(PathError::Io(io::Error::from_raw_os_error(5)));
        let run_error = join_controller_errors(error, None, ControllerOperation::Drive);
        let joined = finish_controller_thread(
            Ok(Err(run_error)),
            Ok(Err(ServiceEngineError::Invariant("cleanup failed"))),
        ).unwrap_err();
        assert!(joined.contains("operation=drive"));
        assert!(joined.contains("os_code=5"));
        assert!(joined.contains("cleanup also failed: the service controller violated a lifecycle invariant: cleanup failed"));
    }

    #[test]
    fn controller_join_preserves_non_io_error_exactly() {
        let error = ServiceEngineError::Invariant("unchanged failure");
        let original = error.to_string();
        let run_error = join_controller_errors(error, None, ControllerOperation::Acquire);
        assert_eq!(finish_controller_thread(Ok(Err(run_error)), Ok(Ok(()))), Err(original));
    }

    #[test]
    fn controller_thread_outcome_never_hides_run_or_cleanup_failure() {
        assert!(finish_controller_thread(Ok(Ok(())), Ok(Ok(()))).is_ok());
        assert_eq!(
            finish_controller_thread(Ok(Err("run failed".to_owned())), Ok(Ok(()))).unwrap_err(),
            "run failed"
        );
        let joined = finish_controller_thread(
            Ok(Err("run failed".to_owned())),
            Ok(Err(ServiceEngineError::Invariant("cleanup failed"))),
        )
        .unwrap_err();
        assert!(joined.contains("run failed"));
        assert!(joined.contains("cleanup failed"));
    }

    #[test]
    fn successful_controller_run_does_not_replay_completed_shutdown() {
        let cleanup_attempts = std::cell::Cell::new(0_u32);
        let successful_run = Ok(Ok(()));
        let cleanup = controller_cleanup_after_run(&successful_run, || {
            cleanup_attempts.set(cleanup_attempts.get() + 1);
            Ok(())
        });
        assert!(matches!(cleanup, Ok(Ok(()))));
        assert_eq!(cleanup_attempts.get(), 0);

        let failed_run = Ok(Err("run failed".to_owned()));
        let cleanup = controller_cleanup_after_run(&failed_run, || {
            cleanup_attempts.set(cleanup_attempts.get() + 1);
            Ok(())
        });
        assert!(matches!(cleanup, Ok(Ok(()))));
        assert_eq!(cleanup_attempts.get(), 1);
    }
}
