#![cfg(windows)]

use breadboard_runtime_core::{compact_storage, RuntimeGenerationGuard, RuntimePaths};
use rusqlite::Connection;
use std::{fs, time::Duration};

#[test]
fn a_locked_database_is_deferred_while_an_independent_database_is_compacted() {
    let profile = tempfile::tempdir().unwrap();
    let data = profile.path().join("data");
    let app = profile.path().join("app");
    let runtime = profile.path().join("runtime");
    fs::create_dir_all(data.join("database")).unwrap();
    fs::create_dir(&app).unwrap();
    fs::create_dir(&runtime).unwrap();
    let paths = RuntimePaths::new(&data, app, runtime).unwrap();
    let (_owner, drained) = RuntimeGenerationGuard::acquire(
        paths.runtime_generation_scope(),
        Duration::ZERO,
        Duration::from_secs(5),
    )
    .unwrap();
    let locked = Connection::open(data.join("database/brain.db")).unwrap();
    locked.execute_batch("CREATE TABLE item(id INTEGER PRIMARY KEY); BEGIN EXCLUSIVE; INSERT INTO item VALUES(8)").unwrap();
    let available = data.join("database/skills-catalog.db");
    Connection::open(&available).unwrap().execute_batch(
        "CREATE TABLE kept(id INTEGER PRIMARY KEY); INSERT INTO kept VALUES(7);
         CREATE TABLE discard(value BLOB); INSERT INTO discard VALUES(zeroblob(2097152)); DROP TABLE discard;",
    ).unwrap();

    let first = compact_storage(&paths, &drained).unwrap();
    assert_eq!(first.databases_compacted, 1, "{:?}", first.deferred);
    assert!(first.bytes_released > 1_048_576);
    assert_eq!(
        first.deferred,
        ["database/brain.db: database is locked by another process"]
    );
    assert_eq!(
        Connection::open(&available)
            .unwrap()
            .query_row("SELECT id FROM kept", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        7
    );
    locked.execute_batch("COMMIT").unwrap();
    drop(locked);
    let next = compact_storage(&paths, &drained).unwrap();
    assert!(next.deferred.is_empty());
    assert_eq!(
        Connection::open(data.join("database/brain.db"))
            .unwrap()
            .query_row("SELECT id FROM item", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        8
    );
}
