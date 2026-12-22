use std::io;
use std::process::{Command, Stdio};

#[test]
fn losing_the_desktop_log_does_not_change_runtime_exit_codes() {
    let (reader, writer) = io::pipe().unwrap();
    drop(reader);
    // Argument rejection exits before mounting any user data or services.
    let status = Command::new(env!("CARGO_BIN_EXE_breadboard-runtime"))
        .arg("--invalid-test-argument")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(writer)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(64));
}
