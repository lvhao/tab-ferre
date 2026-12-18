// Error codes shared with src/errors.js. The extension ships separately, so the strings are
// duplicated here and checked by test/errors.test.js.
export const codes = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  FORBIDDEN: 'FORBIDDEN',
  UNKNOWN_SESSION: 'UNKNOWN_SESSION',
  NO_SUCH_TAB: 'NO_SUCH_TAB',
  CONFLICT: 'CONFLICT',
  TAB_BUSY: 'TAB_BUSY',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  ROUND_BUSY: 'ROUND_BUSY',
  HUMAN_CONTROL: 'HUMAN_CONTROL',
  INTERRUPTED: 'INTERRUPTED',
  CHALLENGE: 'CHALLENGE',
  ORIGIN_MISMATCH: 'ORIGIN_MISMATCH',
  AUTH_ORIGIN_MISMATCH: 'AUTH_ORIGIN_MISMATCH',
  AUTH_FRAME_UNSUPPORTED: 'AUTH_FRAME_UNSUPPORTED',
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  SENSITIVE_FIELD_BLOCKED: 'SENSITIVE_FIELD_BLOCKED',
  LOGIN_FORM_NOT_FOUND: 'LOGIN_FORM_NOT_FOUND',
  LOGIN_FORM_AMBIGUOUS: 'LOGIN_FORM_AMBIGUOUS',
  DOCUMENT_LOADING: 'DOCUMENT_LOADING',
  DOCUMENT_CHANGED: 'DOCUMENT_CHANGED',
  STALE_REF: 'STALE_REF',
  INVALID_SELECTOR: 'INVALID_SELECTOR',
  LOCATOR_NOT_UNIQUE: 'LOCATOR_NOT_UNIQUE',
  NOT_FILE_INPUT: 'NOT_FILE_INPUT',
  MULTIPLE_NOT_ALLOWED: 'MULTIPLE_NOT_ALLOWED',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION',
  UNSUPPORTED_KEY: 'UNSUPPORTED_KEY',
  PERMISSION_REQUIRED: 'PERMISSION_REQUIRED',
  RESULT_TOO_LARGE: 'RESULT_TOO_LARGE',
  WAIT_TIMEOUT: 'WAIT_TIMEOUT',
  SETTLE_TIMEOUT: 'SETTLE_TIMEOUT',
  COMMAND_TIMEOUT: 'COMMAND_TIMEOUT',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  DEBUGGER_DETACHED: 'DEBUGGER_DETACHED',
  SUBMIT_UNCONFIRMED: 'SUBMIT_UNCONFIRMED',
  EXTENSION_OFFLINE: 'EXTENSION_OFFLINE',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  UPDATE_BUSY: 'UPDATE_BUSY',
  DAEMON_OFFLINE: 'DAEMON_OFFLINE',
  ACTION_FAILED: 'ACTION_FAILED',
  UNAVAILABLE: 'UNAVAILABLE'
});

export class TabError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'TabError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

// Page and CDP errors still arrive as messages. Map the few that drive retry/control decisions;
// everything else stays a generic action failure.
export function codeFor(error) {
  if (typeof error?.code === 'string' && error.code) return error.code;
  const message = String(error?.message ?? error ?? '');
  if (message.startsWith('Document loading')) return codes.DOCUMENT_LOADING;
  if (message.startsWith('Document changed')) return codes.DOCUMENT_CHANGED;
  if (message.startsWith('Stale or disabled ref')) return codes.STALE_REF;
  if (message.startsWith('Sensitive input is read-only or disabled')) return codes.SENSITIVE_FIELD_BLOCKED;
  if (message.startsWith('Human has control')) return codes.HUMAN_CONTROL;
  // Clicking a download link or a file input cannot be completed by the agent; leave those
  // gestures to the human instead of reporting a generic action failure.
  if (message.startsWith('File inputs require human control') ||
      message.startsWith('External navigation or download requires human control')) return codes.HUMAN_CONTROL;
  if (message.startsWith('No such managed tab')) return codes.NO_SUCH_TAB;
  // chrome.debugger drops the session when the renderer swaps, the tab closes or another
  // client takes the target; Chrome reports it as a rejection, not a protocol error.
  if (/^Debugger is not attached to the tab\b/i.test(message)) return codes.DEBUGGER_DETACHED;
  if (message.includes('session origin') || message.startsWith('Origin mismatch')) return codes.ORIGIN_MISMATCH;
  return codes.ACTION_FAILED;
}
