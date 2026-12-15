// Independent of the preload implementation so an extra capability fails both journeys.
export const EXPECTED_STARTUP_API_KEYS = [
  "awaitDashboardReady",
  "claimStartupSound",
  "continueToDashboard",
  "copyDiagnostics",
  "getStartupSound",
  "getStartupState",
  "getVersions",
  "onStartupState",
  "openLogsFolder",
  "quit",
  "retryService",
] as const;
