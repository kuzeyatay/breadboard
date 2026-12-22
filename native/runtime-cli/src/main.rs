mod bootstrap;
mod control;
mod durable_job_control;
mod host;
mod retention_pacer;
mod runtime_diagnostics;
mod service_engine;
mod shutdown;
mod streaming_body;
mod worker_dispatcher;

use breadboard_runtime_core::runtime_log;
use std::io::Write as _;

fn main() {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() == 2 && args[1] == "--garden-vector-hints" {
        if !breadboard_runtime_core::write_garden_vectors() {
            std::process::exit(70);
        }
        return;
    }
    if args.len()==5 && args[1]=="--storage-compact" {
        let result=(|| -> Result<_,Box<dyn std::error::Error>> {
            let paths=breadboard_runtime_core::RuntimePaths::new(
                std::path::PathBuf::from(&args[2]),std::path::PathBuf::from(&args[3]),std::path::PathBuf::from(&args[4]))?;
            let (_guard,drained)=breadboard_runtime_core::RuntimeGenerationGuard::acquire(
                paths.runtime_generation_scope(),std::time::Duration::ZERO,std::time::Duration::from_secs(5))?;
            breadboard_runtime_core::compact_storage(&paths,&drained)
        })();
        match result {
            Ok(report) => {
                let mut output = std::io::stdout().lock();
                if serde_json::to_writer(&mut output, &report).is_err()
                    || writeln!(output).and_then(|_| output.flush()).is_err()
                {
                    runtime_log!("breadboard storage maintenance: could not deliver report");
                    std::process::exit(70);
                }
            }
            Err(error) => {
                runtime_log!("breadboard storage maintenance: {error}");
                std::process::exit(70);
            }
        }
        return;
    }
    if std::env::args_os().count() != 1 {
        runtime_log!("breadboard-runtime: command-line arguments are not accepted");
        std::process::exit(64);
    }

    if let Err(error) = host::run_authoritative_host() {
        runtime_log!("breadboard-runtime: {error}");
        // The top-level message names the subsystem; the chain beneath it is
        // the only record of what actually went wrong before the generation
        // exits. Every layer already keeps its text bounded and non-secret.
        let mut source = std::error::Error::source(&error);
        let mut depth = 1;
        while let Some(cause) = source.filter(|_| depth <= 16) {
            runtime_log!("breadboard-runtime:   caused by [{depth}]: {cause}");
            source = cause.source();
            depth += 1;
        }
        std::process::exit(error.exit_code());
    }
}
