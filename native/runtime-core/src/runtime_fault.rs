//! A handled fatal error can close the Runtime without an OS exception.
//! Keep one local filtered snapshot while the triggering stack still exists.
use crate::RuntimePaths;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RuntimeFault {
    Panic = 1,
    ServiceController = 2,
    WorkerDispatcher = 3,
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, Receiver, SyncSender};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;

    static RECORDER: OnceLock<Recorder> = OnceLock::new();

    struct Recorder {
        sent: AtomicBool,
        request: SyncSender<(u32, RuntimeFault)>,
        done: Mutex<Receiver<bool>>,
    }

    impl Recorder {
        fn start(paths: RuntimePaths) -> std::io::Result<Self> {
            // Reserve the writer before failure. The requesting thread may
            // already be unwinding or holding a store or controller lock.
            let (request, incoming) = mpsc::sync_channel(1);
            let (finished, done) = mpsc::sync_channel(1);
            std::thread::Builder::new()
                .name("runtime-dump-writer".into())
                .spawn(move || {
                    if let Ok((thread_id, reason)) = incoming.recv() {
                        let result = paths.write_runtime_failure_snapshot(thread_id, reason);
                        let _ = finished.send(result.is_ok());
                    }
                })?;
            Ok(Self {
                sent: AtomicBool::new(false),
                request,
                done: Mutex::new(done),
            })
        }

        fn capture(&self, reason: RuntimeFault) -> bool {
            // Never recurse, enter DbgHelp concurrently, or block an exit
            // indefinitely if the writer cannot make progress.
            if self.sent.swap(true, Ordering::AcqRel) {
                return false;
            }
            // SAFETY: GetCurrentThreadId has no arguments or preconditions.
            let thread_id = unsafe { GetCurrentThreadId() };
            if self.request.try_send((thread_id, reason)).is_err() {
                return false;
            }
            self.done
                .try_lock()
                .is_ok_and(|done| done.recv_timeout(Duration::from_secs(2)).unwrap_or(false))
        }
    }

    pub(super) fn arm(paths: &RuntimePaths) {
        if RECORDER.get().is_some() {
            return;
        }
        let Ok(recorder) = Recorder::start(paths.clone()) else {
            return;
        };
        if RECORDER.set(recorder).is_err() {
            return;
        }
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            RuntimeFault::Panic.capture();
            previous(info);
        }));
    }

    pub(super) fn capture(reason: RuntimeFault) {
        if let Some(recorder) = RECORDER.get() {
            recorder.capture(reason);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::fs;

        #[test]
        fn unavailable_or_linked_slot_cannot_modify_another_file() {
            let root = tempfile::tempdir().unwrap();
            let paths = RuntimePaths::new(root.path(), root.path(), root.path()).unwrap();
            let directory = root.path().join("runtime-v2");
            let target = directory.join("last-runtime-fault.dmp");
            let other = root.path().join("other");
            fs::create_dir(&directory).unwrap();
            fs::write(&other, b"preserve").unwrap();
            fs::hard_link(&other, &target).unwrap();
            let recorder = Recorder::start(paths).unwrap();
            assert!(!recorder.capture(RuntimeFault::ServiceController));
            assert_eq!(fs::read(&other).unwrap(), b"preserve");
            assert_eq!(fs::read(&target).unwrap(), b"preserve");
            assert_eq!(fs::read_dir(directory).unwrap().count(), 1);
        }

        #[test]
        fn filtered_runtime_snapshot_is_single_use_and_identifies_the_requesting_thread() {
            let root = tempfile::tempdir().unwrap();
            let paths = RuntimePaths::new(root.path(), root.path(), root.path()).unwrap();
            let file = root.path().join("runtime-v2/last-runtime-fault.dmp");
            let recorder = Recorder::start(paths).unwrap();
            assert!(!file.exists());
            let thread_id = unsafe { GetCurrentThreadId() };
            assert!(recorder.capture(RuntimeFault::WorkerDispatcher));
            assert!(!recorder.capture(RuntimeFault::Panic));
            let bytes = fs::read(file).unwrap();
            assert_eq!(&bytes[..4], b"MDMP");
            let word = |at| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
            assert_eq!(word(24) & 0x000a, 8); // filtered stacks, no full memory
            let mut found = false;
            let mut process = false;
            for index in 0..word(8) as usize {
                let entry = word(12) as usize + index * 12;
                let data = word(entry + 8) as usize;
                match word(entry) {
                    6 => panic!("a handled failure must not invent an exception"),
                    15 => {
                        assert_eq!(word(data + 4) & 3, 3);
                        assert_eq!(word(data + 8), std::process::id());
                        process = true;
                    }
                    0x4242_0001 => {
                        assert_eq!(word(entry + 4), 12);
                        assert_eq!(word(data), 1);
                        assert_eq!(word(data + 4), thread_id);
                        assert_eq!(word(data + 8), RuntimeFault::WorkerDispatcher as u32);
                        found = true;
                    }
                    _ => {}
                }
            }
            assert!(found && process);
        }
    }
}

/// Install once in the authoritative host, after verifying the data root.
/// Storage maintenance, ordinary control requests and child services never
/// install this process-wide hook.
pub fn arm(paths: &RuntimePaths) {
    #[cfg(windows)]
    windows::arm(paths);
    #[cfg(not(windows))]
    let _ = paths;
}

impl RuntimeFault {
    pub fn capture(self) {
        #[cfg(windows)]
        windows::capture(self);
    }
}
