// Minimal historical tables shared by migration tests and the reopen benchmark.
export function seedLegacySchema(database) {
  database.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, email TEXT, password_hash TEXT);
    CREATE TABLE clusters(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, slug TEXT, visibility TEXT, chat_accessible INTEGER);
    CREATE TABLE chat_sessions(id INTEGER PRIMARY KEY, cluster_id INTEGER, user_id INTEGER, title TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE chat_messages(
      id INTEGER PRIMARY KEY, session_id INTEGER, role TEXT, content TEXT, sources TEXT,
      token_usage TEXT, order_index INTEGER, created_at TEXT, tool_calls TEXT,
      permission_decisions TEXT, runtime_error TEXT, runtime_status TEXT, proposal TEXT
    );
    CREATE TABLE hermes_runtime_sessions(
      id INTEGER PRIMARY KEY, surface TEXT, user_id INTEGER, chat_session_id INTEGER,
      hermes_session_id TEXT, agent_name TEXT, cluster_id INTEGER, garden_id TEXT,
      page_slug TEXT, workspace_key TEXT, active_directory TEXT, filesystem_mode TEXT,
      capability_mode TEXT, capability_decision_id INTEGER, runtime_metadata TEXT,
      last_runtime_status TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE hermes_messages(
      id INTEGER PRIMARY KEY, runtime_session_id INTEGER, role TEXT, content TEXT,
      sources TEXT, token_usage TEXT, tool_calls TEXT, permission_decisions TEXT,
      runtime_error TEXT, runtime_status TEXT, proposal TEXT, order_index INTEGER, created_at TEXT
    );
  `);
}
