// The request-to-workspace mapping used by the host. The socket and the native messaging
// channel share it; this module owns which workspace method an action maps to.
export function createRpc({ workspace }) {
  return async ({ action, session, args = {}, owner, started = Date.now() }) => {
    if (action === 'heartbeat') return workspace.heartbeat(owner);
    if (action === 'release') return workspace.release(owner);
    if (action === 'round_end') return workspace.endRound(owner, args);
    if (action === 'list') return workspace.list({ owner });
    if (action === 'safety') return args.action === 'clear'
      ? workspace.safetyClear({ owner }, args)
      : workspace.safetyStatus({ owner });
    if (action === 'open') return workspace.open(owner, args, started);
    if (action === 'open_many') return workspace.openMany(owner, args, started);
    if (action === 'read_many') return workspace.readMany({ owner }, args);
    if (action === 'close_many') return workspace.closeMany({ owner }, args);
    if (action === 'inspect') return workspace.inspect({ owner }, session, args);
    return workspace.perform({ owner }, session, action, args);
  };
}
