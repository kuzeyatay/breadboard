//! Installation exclusion shares the job/service admission transaction. A queued
//! setup reserves its environment until terminal state and authoritative release.
use crate::{registry::worker_dependency_condition_matches_request, store::StoreError};
use breadboard_runtime_protocol::WorkerServiceDependencyCondition;
use rusqlite::{params, Connection};
use serde_json::Value;

const SETUP_ACTIONS: &[(&str, &[&str])] = &[
    ("audio-analyzer", &["download", "install"]),
    ("cad", &["install", "remove"]),
    ("claude-code", &["install", "remove"]),
    ("codex", &["install", "remove"]),
    ("colpali", &["install", "remove"]),
    ("comfyui", &["install"]),
    ("google-images", &["install"]),
    ("humanizer", &["install", "remove"]),
    ("vlm-ocr", &["install", "remove"]),
    ("voicebox", &["install", "remove"]),
    ("deep-tutor", &["install", "reinstall", "remove"]),
    ("deer-flow", &["install", "reinstall", "remove"]),
    ("legal", &["install", "reinstall", "remove"]),
    ("money-printer", &["install", "reinstall", "remove"]),
    ("openexecutive", &["install", "reinstall", "remove"]),
    ("shorts", &["install", "reinstall", "remove"]),
    ("subsai", &["build-subtitles", "remove-subtitles"]),
    ("stock-analyst", &["install", "reinstall", "remove"]),
    ("tradingagents", &["install", "reinstall", "remove"]),
    ("vibe-trading", &["install", "reinstall", "remove"]),
    ("bolt-slides", &["install-dependencies", "remove"]),
    ("career-ops", &["install", "browsers", "scaffold", "remove"]),
    ("hyperframes", &["install-cli", "remove"]),
    ("matraix", &["install-runtime", "remove"]),
    ("acestep", &["install", "remove"]),
    ("openmontage", &["install-dependencies", "install-remotion", "remove"]),
    ("openscience", &["install", "remove"]),
    ("openwork", &["prepare-server", "remove"]),
    ("swarmholler", &["install", "remove"]),
    ("resource2skill-frames", &["install", "remove"]),
    ("resource2skill", &["install-runtime", "install-web", "install-blender", "remove"]),
    ("wardrobe", &["install", "remove"]),
];

fn target(job_type: &str, payload: &[u8]) -> Option<(String, bool)> {
    if job_type == "managed-setup" {
        let value: Value = serde_json::from_slice(payload).ok()?;
        let operation = value.get("operation")?.as_str()?;
        let action = value.get("action")?.as_str()?;
        if action == "check" && matches!(operation, "audio-analyzer" | "google-images") {
            return Some((operation.to_owned(), false));
        }
        if operation == "claude-code" && matches!(action, "status" | "profiles" | "login" | "activate" | "logout" | "refresh-usage") {
            return Some((operation.to_owned(), false));
        }
        return SETUP_ACTIONS.iter().any(|(id, actions)| *id == operation && actions.contains(&action))
            .then(|| (operation.to_owned(), true));
    }
    let dependency = match job_type {
        "trading-agent-run" => Some("tradingagents"),
        "music-producer-run" => Some("acestep"),
        "parametric-cad-run" => Some("cad"),
        "audio-analysis" => Some("audio-analyzer"),
        "image-search-google" => Some("google-images"),
        "claude-account" | "ruflo-run" => Some("claude-code"),
        _ => None,
    };
    if let Some(id) = dependency { return Some((id.into(), false)); }
    let conditional = match job_type {
        "document-ingestion" => Some(("vlm-ocr", WorkerServiceDependencyCondition::DocumentIngestionParseWithVlm)),
        "meeting-notes-run" => Some(("voicebox", WorkerServiceDependencyCondition::MeetingNotesEngineVoicebox)),
        _ => None,
    };
    if let Some((id, condition)) = conditional {
        let request = serde_json::from_slice(payload).ok()?;
        return worker_dependency_condition_matches_request(condition, &request)
            .then(|| (id.to_owned(), false));
    }
    SETUP_ACTIONS.iter().find(|(id, _)| job_type.starts_with(&format!("{id}-")))
        .map(|(id, _)| ((*id).to_owned(), false))
}

// These finite workers use both their own installation and a separately
// downloadable component. Updating either must wait for the worker to finish.
fn additional_component(job_type: &str) -> Option<&'static str> {
    match job_type {
        "hyperframes-run" | "openmontage-run" | "openmontage-probe" => Some("codex"),
        "resource2skill-run" => Some("resource2skill-frames"),
        _ => None,
    }
}

fn has_conflicting_job(
    connection: &Connection, operation: &str, maintenance: bool, exclude: Option<&str>,
) -> Result<bool, StoreError> {
    let mut statement = connection.prepare(
        "WITH active_jobs AS (
           SELECT job_id FROM runtime_jobs
             WHERE state IN ('queued','admitted','starting','running','checkpointing','cancelling')
           UNION
           SELECT subject_id FROM runtime_admission_reservations
             WHERE subject_kind='job' AND lifecycle_state IN ('pending','resident')
         )
         SELECT j.job_type, CASE WHEN j.job_type IN ('managed-setup', 'document-ingestion', 'meeting-notes-run')
                            THEN i.canonical_request_payload END FROM active_jobs a
         JOIN runtime_jobs j ON j.job_id=a.job_id
         JOIN runtime_job_inputs i ON i.job_id=a.job_id
         WHERE a.job_id != ?1 AND (?2 OR j.job_type='managed-setup')")?;
    let mut rows = statement.query(params![exclude.unwrap_or(""), maintenance])?;
    while let Some(row) = rows.next()? {
        let job_type: String = row.get(0)?;
        let payload: Option<Vec<u8>> = row.get(1)?;
        if (maintenance && additional_component(&job_type) == Some(operation)) || target(&job_type, payload.as_deref().unwrap_or_default())
            .is_some_and(|(other, other_maintenance)| other == operation && (maintenance || other_maintenance)) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn require_job_installation_access(
    connection: &Connection, job_type: &str, payload: &[u8],
) -> Result<(), StoreError> {
    require_job_installation_access_except(connection, job_type, payload, None)
}

pub(crate) fn require_job_installation_access_except(
    connection: &Connection, job_type: &str, payload: &[u8], exclude: Option<&str>,
) -> Result<(), StoreError> {
    let Some((operation, maintenance)) = target(job_type, payload) else { return Ok(()); };
    if has_conflicting_job(connection, &operation, maintenance, exclude)? {
        return Err(StoreError::InstallationBusy(operation));
    }
    if let Some(component) = additional_component(job_type) {
        if has_conflicting_job(connection, component, false, exclude)? {
            return Err(StoreError::InstallationBusy(component.to_owned()));
        }
    }
    if maintenance {
        let active: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_services WHERE service_id=?1
                AND lifecycle_state IN ('starting','ready','stopping'))
             OR EXISTS(SELECT 1 FROM runtime_service_leases WHERE service_id=?1
                AND lifecycle_state IN ('pending','active'))
             OR EXISTS(SELECT 1 FROM runtime_admission_reservations WHERE subject_kind='service'
                AND subject_id=?1 AND lifecycle_state IN ('pending','resident'))",
            params![operation], |row| row.get(0))?;
        if active { return Err(StoreError::InstallationBusy(operation)); }
    }
    Ok(())
}

pub(crate) fn require_service_installation_access(
    connection: &Connection, service_id: &str,
) -> Result<(), StoreError> {
    if !SETUP_ACTIONS.iter().any(|(id, _)| *id == service_id) { return Ok(()); }
    if has_conflicting_job(connection, service_id, false, None)? {
        return Err(StoreError::InstallationBusy(service_id.to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("CREATE TABLE runtime_jobs(job_id TEXT, job_type TEXT, state TEXT);
            CREATE TABLE runtime_job_inputs(job_id TEXT, canonical_request_payload BLOB);
            CREATE TABLE runtime_services(service_id TEXT, lifecycle_state TEXT);
            CREATE TABLE runtime_service_leases(service_id TEXT, lifecycle_state TEXT);
            CREATE TABLE runtime_admission_reservations(subject_kind TEXT, subject_id TEXT, lifecycle_state TEXT);").unwrap();
        connection
    }

    fn payload(operation: &str) -> Vec<u8> {
        let action = SETUP_ACTIONS.iter().find(|(id, _)| *id == operation).unwrap().1[0];
        serde_json::to_vec(&serde_json::json!({"protocolVersion":1,"operation":operation,"action":action})).unwrap()
    }

    fn insert_job(connection: &Connection, job_type: &str, state: &str, payload: &[u8]) {
        connection.execute("INSERT INTO runtime_jobs VALUES ('job_1',?1,?2)", params![job_type,state]).unwrap();
        connection.execute("INSERT INTO runtime_job_inputs VALUES ('job_1',?1)", params![payload]).unwrap();
    }

    #[test]
    fn setup_and_work_exclude_each_other_in_both_submission_orders() {
        for (operation, _) in SETUP_ACTIONS {
            let mut connection = database();
            let transaction = connection.transaction().unwrap();
            let run_type = match *operation {
                "tradingagents" => "trading-agent-run".into(),
                "acestep" => "music-producer-run".into(),
                "cad" => "parametric-cad-run".into(),
                "audio-analyzer" => "audio-analysis".into(),
                "google-images" => "image-search-google".into(),
                "subsai" => "subsai-transcription".into(),
                _ => format!("{operation}-run"),
            };
            require_job_installation_access(&transaction, "managed-setup", &payload(operation)).unwrap();
            insert_job(&transaction, "managed-setup", "queued", &payload(operation));
            assert!(matches!(require_job_installation_access(&transaction, &run_type, b"{}"), Err(StoreError::InstallationBusy(_))));
            assert!(require_job_installation_access(&transaction, "managed-setup", &payload(operation)).is_err());
            assert!(require_service_installation_access(&transaction, operation).is_err());
            require_job_installation_access(&transaction, "learn", b"{}").unwrap();
            transaction.commit().unwrap();

            let connection = database();
            insert_job(&connection, &run_type, "admitted", b"{}");
            assert!(require_job_installation_access(&connection, "managed-setup", &payload(operation)).is_err());
            require_job_installation_access(&connection, &run_type, b"{}").unwrap();
        }
    }

    #[test]
    fn finite_workers_keep_their_dependencies_while_running() {
        for (operation, action, worker) in [
            ("subsai", "build-subtitles", "subsai-probe"),
            ("subsai", "remove-subtitles", "subsai-transcription"),
            ("google-images", "install", "image-search-google"),
            ("audio-analyzer", "download", "audio-analysis"),
            ("audio-analyzer", "install", "audio-analysis"),
            ("claude-code", "install", "claude-account"),
            ("claude-code", "remove", "ruflo-run"),
            ("codex", "remove", "codex-run"),
            ("codex", "install", "codex-probe"),
            ("codex", "remove", "openmontage-run"),
            ("codex", "install", "openmontage-probe"),
            ("codex", "install", "hyperframes-run"),
            ("resource2skill-frames", "remove", "resource2skill-run"),
        ] {
            let setup = serde_json::to_vec(&serde_json::json!({"operation": operation, "action": action})).unwrap();
            let db = database();
            insert_job(&db, worker, "running", b"{}");
            assert!(matches!(require_job_installation_access(&db, "managed-setup", &setup),
                Err(StoreError::InstallationBusy(id)) if id == operation), "{action} raced {worker}");
            db.execute("UPDATE runtime_jobs SET state='succeeded'", []).unwrap();
            require_job_installation_access(&db, "managed-setup", &setup).unwrap();

            let db = database();
            insert_job(&db, "managed-setup", "queued", &setup);
            assert!(matches!(require_job_installation_access(&db, worker, b"{}"),
                Err(StoreError::InstallationBusy(id)) if id == operation), "{worker} raced {action}");
            require_job_installation_access(&db, "learn", b"{}").unwrap();
        }
    }

    #[test]
    fn read_only_tool_checks_can_overlap_usage_but_wait_for_installation() {
        for (operation, worker) in [("google-images", "image-search-google"), ("audio-analyzer", "audio-analysis")] {
            let check = serde_json::to_vec(&serde_json::json!({"operation":operation,"action":"check"})).unwrap();
            let install = serde_json::to_vec(&serde_json::json!({"operation":operation,"action":"install"})).unwrap();
            let db = database();
            insert_job(&db, "managed-setup", "running", &check);
            require_job_installation_access(&db, worker, b"{}").unwrap();
            require_job_installation_access(&db, "managed-setup", &check).unwrap();
            assert!(matches!(require_job_installation_access(&db, "managed-setup", &install),
                Err(StoreError::InstallationBusy(id)) if id == operation));
            db.execute("UPDATE runtime_job_inputs SET canonical_request_payload=?1", [&install]).unwrap();
            assert!(matches!(require_job_installation_access(&db, "managed-setup", &check),
                Err(StoreError::InstallationBusy(id)) if id == operation));
        }
    }

    #[test]
    fn setup_checks_only_the_service_selected_by_the_worker_input() {
        for (service, worker, uses_service, independent) in [
            ("vlm-ocr", "document-ingestion", r#"{"parseWithVlm":true}"#, r#"{"parseWithVlm":false}"#),
            ("voicebox", "meeting-notes-run", r#"{"engine":"voicebox","source":{"kind":"audio"}}"#,
                r#"{"engine":"voicebox","source":{"kind":"text"}}"#),
        ] {
            let connection = database();
            insert_job(&connection, "managed-setup", "queued", &payload(service));
            assert!(matches!(require_job_installation_access(&connection, worker, uses_service.as_bytes()),
                Err(StoreError::InstallationBusy(busy)) if busy == service));
            require_job_installation_access(&connection, worker, independent.as_bytes()).unwrap();

            let connection = database();
            insert_job(&connection, worker, "running", uses_service.as_bytes());
            assert!(matches!(require_job_installation_access(&connection, "managed-setup", &payload(service)),
                Err(StoreError::InstallationBusy(busy)) if busy == service));
            connection.execute("UPDATE runtime_job_inputs SET canonical_request_payload=?1", [independent.as_bytes()]).unwrap();
            require_job_installation_access(&connection, "managed-setup", &payload(service)).unwrap();
        }
    }

    #[test]
    fn setup_checks_do_not_load_unrelated_job_inputs() {
        let connection = database();
        insert_job(&connection, "learn", "queued", b"unrelated input");
        // Reading the payload column of this view fails. Only the job type is needed.
        connection.execute_batch("ALTER TABLE runtime_job_inputs RENAME TO original_inputs;
            CREATE VIEW runtime_job_inputs AS SELECT job_id, json_extract('invalid', '$')
                AS canonical_request_payload FROM original_inputs;").unwrap();
        require_job_installation_access(&connection, "managed-setup", &payload("cad")).unwrap();
        require_service_installation_access(&connection, "cad").unwrap();
    }

    #[test]
    fn managed_service_installers_exclude_starts_and_resident_services() {
        for id in ["cad", "colpali", "humanizer", "comfyui", "voicebox", "vlm-ocr"] {
            let connection = database();
            let install = serde_json::to_vec(&serde_json::json!({
                "protocolVersion": 1, "operation": id, "action": "install",
            })).unwrap();
            insert_job(&connection, "managed-setup", "queued", &install);
            assert!(matches!(require_service_installation_access(&connection, id),
                Err(StoreError::InstallationBusy(busy)) if busy == id), "{id} started during setup");
            require_service_installation_access(&connection, "chatmock").unwrap();
            connection.execute("UPDATE runtime_jobs SET state='succeeded'", []).unwrap();
            require_service_installation_access(&connection, id).unwrap();
            connection.execute("INSERT INTO runtime_services VALUES (?1, 'ready')", [id]).unwrap();
            assert!(matches!(require_job_installation_access(&connection, "managed-setup", &install),
                Err(StoreError::InstallationBusy(busy)) if busy == id), "{id} allowed repair while running");
            connection.execute("UPDATE runtime_services SET lifecycle_state='available_but_stopped'", []).unwrap();
            require_job_installation_access(&connection, "managed-setup", &install).unwrap();
        }
    }

    #[test]
    fn every_manager_setup_action_reserves_its_own_operation() {
        assert_eq!(SETUP_ACTIONS.len(), 32);
        for (operation, actions) in SETUP_ACTIONS {
            for action in *actions {
                let request = serde_json::to_vec(&serde_json::json!({"protocolVersion":1,"operation":operation,"action":action})).unwrap();
                assert_eq!(target("managed-setup", &request), Some(((*operation).into(), true)));
            }
        }
        assert!(target("managed-setup", br#"{"operation":"openwork","action":"remove-anything"}"#).is_none());
    }

    #[test]
    fn terminal_jobs_release_exclusion_only_after_process_residency_is_released() {
        let connection = database();
        insert_job(&connection, "managed-setup", "failed", &payload("deer-flow"));
        connection.execute("INSERT INTO runtime_admission_reservations VALUES ('job','job_1','resident')", []).unwrap();
        assert!(require_service_installation_access(&connection, "deer-flow").is_err());
        connection.execute("DELETE FROM runtime_admission_reservations", []).unwrap();
        require_service_installation_access(&connection, "deer-flow").unwrap();
    }

    #[test]
    fn setup_requires_no_live_service_process_or_lease() {
        for state in ["starting", "ready", "stopping"] {
            let connection = database();
            connection.execute("INSERT INTO runtime_services VALUES ('money-printer',?1)", params![state]).unwrap();
            assert!(require_job_installation_access(&connection, "managed-setup", &payload("money-printer")).is_err());
        }
        for state in ["pending", "active"] {
            let connection = database();
            connection.execute("INSERT INTO runtime_service_leases VALUES ('money-printer',?1)", params![state]).unwrap();
            assert!(require_job_installation_access(&connection, "managed-setup", &payload("money-printer")).is_err());
        }
        let connection = database();
        connection.execute("INSERT INTO runtime_services VALUES ('money-printer','available_but_stopped')", []).unwrap();
        require_job_installation_access(&connection, "managed-setup", &payload("money-printer")).unwrap();
    }
}
