const megabyte = 1024 * 1024;
const downloadBytesDefault = 200 * megabyte;
const downloadBytesMax = 1024 * megabyte;
const uploadBytesDefault = 50 * megabyte;
const uploadBytesMax = 200 * megabyte;
const downloadTtlMsDefault = 7 * 24 * 60 * 60 * 1000;

const defaults = {
  idleMs: 10 * 60 * 1000,
  leaseMs: 45 * 1000,
  heartbeatMs: 15 * 1000,
  maxTabsPerRound: 10,
  commandMs: 20 * 1000,
  roundIdleMs: 5 * 60 * 1000,
  cliRoundIdleMs: 30 * 60 * 1000
};

function integer(env, name, fallback, minimum = 1) {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum)
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}`);
  return parsed;
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}

export function lifecyclePolicy(env = process.env) {
  const leaseMs = integer(env, 'TAB_FERRE_LEASE_MS', defaults.leaseMs, 300);
  const configuredHeartbeat = integer(env, 'TAB_FERRE_HEARTBEAT_MS', defaults.heartbeatMs, 25);
  const idleMs = integer(env, 'TAB_FERRE_SESSION_IDLE_MS', defaults.idleMs, 1000);
  const maxTabsPerRound = integer(env, 'TAB_FERRE_MAX_TABS_PER_ROUND', defaults.maxTabsPerRound);
  const commandMs = integer(env, 'TAB_FERRE_COMMAND_TIMEOUT_MS', defaults.commandMs, 1000);
  const roundIdleMs = integer(env, 'TAB_FERRE_ROUND_IDLE_MS', defaults.roundIdleMs, 200);
  // CLI rounds have no heartbeat, so they get a much longer idle window instead of leaking tabs.
  const cliRoundIdleMs = integer(env, 'TAB_FERRE_CLI_ROUND_IDLE_MS', defaults.cliRoundIdleMs, 200);
  // Download limits are capped here so a typo cannot turn the sandbox into an
  // unbounded disk write. The TTL only sweeps whole per-session directories.
  const downloadBytes = clamp(
    integer(env, 'TAB_FERRE_DOWNLOAD_BYTES', downloadBytesDefault, 1), 1, downloadBytesMax);
  const uploadBytes = clamp(
    integer(env, 'TAB_FERRE_UPLOAD_BYTES', uploadBytesDefault, 1), 1, uploadBytesMax);
  const downloadTtlMs = integer(env, 'TAB_FERRE_DOWNLOAD_TTL_MS', downloadTtlMsDefault, 1000);
  // Uploads read from exactly one directory, so a relative name in an agent's arguments
  // cannot become any absolute path on the machine. The host resolves it to an absolute
  // path once and hands that to the extension.
  const uploadDir = env.TAB_FERRE_UPLOAD_DIR ? String(env.TAB_FERRE_UPLOAD_DIR) : null;
  return {
    idleMs,
    leaseMs,
    commandMs,
    roundIdleMs,
    cliRoundIdleMs,
    heartbeatMs: Math.min(configuredHeartbeat, Math.floor(leaseMs / 3)),
    maxTabsPerRound,
    // File tools stay off until the permission release is confirmed; the tool stays
    // registered so MCP clients keep a stable schema and get UNAVAILABLE, not "unknown tool".
    filesEnabled: env.TAB_FERRE_FILES === '1',
    downloadBytes,
    uploadBytes,
    uploadDir,
    downloadTtlMs,
    // A browser-wide safety cap, not something users are expected to tune: two full rounds.
    globalTabs: Math.max(12, maxTabsPerRound * 2),
    sweepMs: Math.max(100, Math.min(5000, Math.floor(leaseMs / 2), Math.floor(idleMs / 2), Math.floor(roundIdleMs / 2)))
  };
}
