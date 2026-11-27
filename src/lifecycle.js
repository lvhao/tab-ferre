const defaults = {
  idleMs: 10 * 60 * 1000,
  leaseMs: 45 * 1000,
  heartbeatMs: 15 * 1000,
  maxTabsPerOwner: 5,
  commandMs: 20 * 1000
};

function integer(env, name, fallback, minimum = 1) {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum)
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}`);
  return parsed;
}

export function lifecyclePolicy(env = process.env) {
  const leaseMs = integer(env, 'TAB_FERRE_LEASE_MS', defaults.leaseMs, 300);
  const configuredHeartbeat = integer(env, 'TAB_FERRE_HEARTBEAT_MS', defaults.heartbeatMs, 25);
  const idleMs = integer(env, 'TAB_FERRE_SESSION_IDLE_MS', defaults.idleMs, 1000);
  const maxTabsPerOwner = integer(env, 'TAB_FERRE_MAX_TABS_PER_OWNER', defaults.maxTabsPerOwner);
  const commandMs = integer(env, 'TAB_FERRE_COMMAND_TIMEOUT_MS', defaults.commandMs, 1000);
  return {
    idleMs,
    leaseMs,
    commandMs,
    heartbeatMs: Math.min(configuredHeartbeat, Math.floor(leaseMs / 3)),
    maxTabsPerOwner,
    sweepMs: Math.max(100, Math.min(5000, Math.floor(leaseMs / 2), Math.floor(idleMs / 2)))
  };
}
