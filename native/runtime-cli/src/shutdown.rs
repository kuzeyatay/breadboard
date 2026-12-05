use crate::runtime_diagnostics::{write_shutdown_origin, FirstShutdownOrigin, ShutdownOrigin};
use breadboard_runtime_core::JobStore;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::Duration;

#[derive(Default)]
struct ShutdownState {
    requested: bool,
    first_origin: FirstShutdownOrigin,
    accepting_work: bool,
    quiesced: bool,
    store: Option<Weak<JobStore>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AdmissionOpenError {
    /// The terminal gate won the coordinator lock first. Admission must stay
    /// closed, but this is not evidence that startup admission failed.
    ShutdownRequested,
    /// No live authoritative store could be opened for new work.
    Unavailable,
}

/// One serialized gate coordinates parent disconnect, authenticated shutdown,
/// and the durable admission gate. This avoids a race where admission could be
/// reopened after another thread had already requested shutdown.
pub(crate) struct ShutdownCoordinator {
    state: Mutex<ShutdownState>,
    changed: Condvar,
}

impl Default for ShutdownCoordinator {
    fn default() -> Self {
        Self {
            state: Mutex::new(ShutdownState::default()),
            changed: Condvar::new(),
        }
    }
}

impl ShutdownCoordinator {
    pub(crate) fn attach_store(&self, store: &Arc<JobStore>) {
        let mut state = self.lock();
        if state.requested {
            store.close_for_runtime_shutdown();
        } else {
            store.pause_accepting_work();
        }
        state.store = Some(Arc::downgrade(store));
        state.accepting_work = false;
    }

    pub(crate) fn open_admission(&self) -> Result<(), AdmissionOpenError> {
        self.open_store_admission(false)
    }

    pub(crate) fn resume_admission(&self) -> Result<(), AdmissionOpenError> {
        self.open_store_admission(true)
    }

    fn open_store_admission(&self, resume_quiesced: bool) -> Result<(), AdmissionOpenError> {
        let mut state = self.lock();
        if state.requested {
            return Err(AdmissionOpenError::ShutdownRequested);
        }
        if state.quiesced && !resume_quiesced {
            return Ok(());
        }
        let store = state
            .store
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or(AdmissionOpenError::Unavailable)?;
        store
            .open_accepting_work()
            .map_err(|_| AdmissionOpenError::Unavailable)?;
        state.accepting_work = true;
        state.quiesced = false;
        drop(state);
        self.changed.notify_all();
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn open_admission_for_control_test(&self) {
        let mut state = self.lock();
        assert!(!state.requested, "test admission cannot reopen shutdown");
        assert!(
            state.store.is_none(),
            "test admission must not bypass a store"
        );
        state.accepting_work = true;
    }

    /// Idempotently closes admission before any process-drain work begins.
    pub(crate) fn request_shutdown(&self) -> bool {
        self.request_shutdown_from(ShutdownOrigin::Internal)
    }

    pub(crate) fn request_shutdown_from(&self, origin: ShutdownOrigin) -> bool {
        let mut state = self.lock();
        let first_request = !state.requested;
        let first_origin = if first_request {
            state.first_origin.record(origin);
            state.first_origin.get()
        } else {
            None
        };
        state.requested = true;
        state.accepting_work = false;
        if let Some(store) = state.store.as_ref().and_then(Weak::upgrade) {
            store.close_for_runtime_shutdown();
        }
        drop(state);
        self.changed.notify_all();
        if let Some(origin) = first_origin {
            write_shutdown_origin(std::io::stderr().lock(), origin);
        }
        first_request
    }

    pub(crate) fn is_requested(&self) -> bool {
        self.lock().requested
    }

    pub(crate) fn is_accepting_work(&self) -> bool {
        self.lock().accepting_work
    }

    /// Reversible, lifecycle-only quiet boundary for a tested release switch.
    /// Existing jobs keep running; no new job or service lease can be admitted.
    pub(crate) fn quiesce(&self) -> Result<(u64, u64), AdmissionOpenError> {
        let mut state = self.lock();
        if state.requested { return Err(AdmissionOpenError::ShutdownRequested); }
        let store = state.store.as_ref().and_then(Weak::upgrade)
            .ok_or(AdmissionOpenError::Unavailable)?;
        // Do not transiently deny dependency acquisition to work that is
        // already running. Close only at an observed idle boundary, then
        // recount to cover a submission racing the first observation.
        let activity = store.maintenance_activity().map_err(|_| AdmissionOpenError::Unavailable)?;
        if activity != (0, 0) { return Ok(activity); }
        let was_accepting = state.accepting_work;
        store.pause_accepting_work();
        state.accepting_work = false;
        let activity = store.maintenance_activity().map_err(|_| AdmissionOpenError::Unavailable);
        if activity == Ok((0, 0)) {
            state.quiesced = true;
        } else if was_accepting {
            store.open_accepting_work().map_err(|_| AdmissionOpenError::Unavailable)?;
            state.accepting_work = true;
            self.changed.notify_all();
        }
        activity
    }

    /// Linearizes every worker CreateProcess boundary against shutdown.
    /// Trusted launch preparation may happen before this call, but both the
    /// durable claim and process creation must occur inside `operation`.
    /// `request_shutdown` uses this same mutex, so it either closes acceptance
    /// before the claim exists or waits until the already-authorized launch has
    /// returned a classified authority-bearing outcome.
    pub(crate) fn with_worker_launch_gate<R>(&self, operation: impl FnOnce() -> R) -> Option<R> {
        let state = self.lock();
        if state.requested || !state.accepting_work {
            return None;
        }
        let result = operation();
        drop(state);
        Some(result)
    }

    /// Gives runtime-owned schedulers one bounded, non-spinning wait point.
    /// Admission opening and shutdown both wake the wait immediately; ordinary
    /// job submission is discovered on the bounded timeout because the HTTP
    /// adapter intentionally carries no process-scheduling authority.
    pub(crate) fn wait_for_dispatch_tick(&self, timeout: Duration) -> bool {
        let state = self.lock();
        if state.requested {
            return true;
        }
        let (state, _) = self
            .changed
            .wait_timeout(state, timeout)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.requested
    }

    /// Waits without spinning until shutdown is requested or one bounded
    /// socket-poll interval expires. Unlike the dispatcher wait, unrelated
    /// admission notifications do not end this wait early.
    pub(crate) fn wait_for_shutdown(&self, timeout: Duration) -> bool {
        let state = self.lock();
        if state.requested {
            return true;
        }
        let (state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !state.requested)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.requested
    }

    fn lock(&self) -> MutexGuard<'_, ShutdownState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn first_shutdown_origin_survives_later_cleanup_requests() {
        let coordinator = ShutdownCoordinator::default();
        assert!(coordinator.request_shutdown_from(ShutdownOrigin::AuthenticatedLifecycle));
        assert!(!coordinator.request_shutdown_from(ShutdownOrigin::ParentChannel));
        assert!(!coordinator.request_shutdown());
        assert_eq!(coordinator.lock().first_origin.get(), Some(ShutdownOrigin::AuthenticatedLifecycle));
        assert!(coordinator.is_requested());
        assert_eq!(coordinator.open_admission(), Err(AdmissionOpenError::ShutdownRequested));
    }

    #[test]
    fn internal_failure_origin_is_not_replaced_by_parent_disconnect() {
        let coordinator = ShutdownCoordinator::default();
        assert!(coordinator.request_shutdown());
        assert!(!coordinator.request_shutdown_from(ShutdownOrigin::ParentChannel));
        assert_eq!(coordinator.lock().first_origin.get(), Some(ShutdownOrigin::Internal));
    }

    #[test]
    fn shutdown_is_idempotent_and_cannot_be_reopened() {
        let coordinator = ShutdownCoordinator::default();
        assert!(coordinator.request_shutdown());
        assert!(!coordinator.request_shutdown());
        assert_eq!(
            coordinator.open_admission(),
            Err(AdmissionOpenError::ShutdownRequested)
        );
        assert!(!coordinator.is_accepting_work());
    }

    #[test]
    fn admission_without_a_live_store_remains_unavailable() {
        let coordinator = ShutdownCoordinator::default();
        assert_eq!(
            coordinator.open_admission(),
            Err(AdmissionOpenError::Unavailable)
        );
        assert!(!coordinator.is_accepting_work());
        assert_eq!(coordinator.quiesce(), Err(AdmissionOpenError::Unavailable));
    }

    #[test]
    fn ready_reconciliation_cannot_resume_a_maintenance_pause() {
        let coordinator = ShutdownCoordinator::default();
        coordinator.lock().quiesced = true;
        assert_eq!(coordinator.open_admission(), Ok(()));
        assert!(!coordinator.is_accepting_work());
        assert_eq!(coordinator.resume_admission(), Err(AdmissionOpenError::Unavailable));
        assert!(coordinator.lock().quiesced);
        assert!(coordinator.request_shutdown());
        assert_eq!(coordinator.resume_admission(), Err(AdmissionOpenError::ShutdownRequested));
    }

    #[test]
    fn shutdown_waits_for_an_already_authorized_launch_boundary() {
        let coordinator = Arc::new(ShutdownCoordinator::default());
        coordinator.lock().accepting_work = true;

        let (entered_tx, entered_rx) = mpsc::sync_channel(0);
        let (release_tx, release_rx) = mpsc::sync_channel(0);
        let launch_coordinator = Arc::clone(&coordinator);
        let launch = thread::spawn(move || {
            launch_coordinator.with_worker_launch_gate(|| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                42
            })
        });
        entered_rx.recv().unwrap();

        let (attempting_tx, attempting_rx) = mpsc::sync_channel(0);
        let (closed_tx, closed_rx) = mpsc::sync_channel(0);
        let shutdown_coordinator = Arc::clone(&coordinator);
        let closer = thread::spawn(move || {
            attempting_tx.send(()).unwrap();
            shutdown_coordinator.request_shutdown();
            closed_tx.send(()).unwrap();
        });
        attempting_rx.recv().unwrap();
        assert!(matches!(
            closed_rx.recv_timeout(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));

        release_tx.send(()).unwrap();
        assert_eq!(launch.join().unwrap(), Some(42));
        closed_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        closer.join().unwrap();
        assert!(coordinator.with_worker_launch_gate(|| ()).is_none());
    }
}
