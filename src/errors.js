// Stable error codes cross the host <-> extension seam. Messages are for people and may
// change; callers retry or branch on these codes instead.
export const codes = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_ARGS: 'INVALID_ARGS',
  AUTH_BACKEND_UNAVAILABLE: 'AUTH_BACKEND_UNAVAILABLE',
  AUTH_PERMISSIONS: 'AUTH_PERMISSIONS',
  AUTH_LIMIT: 'AUTH_LIMIT',
  AUTH_GRANT_MISSING: 'AUTH_GRANT_MISSING',
  AUTH_GRANT_EXPIRED: 'AUTH_GRANT_EXPIRED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  UNKNOWN_SESSION: 'UNKNOWN_SESSION',
  NO_SUCH_TAB: 'NO_SUCH_TAB',
  CONFLICT: 'CONFLICT',
  TAB_BUSY: 'TAB_BUSY',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  STEP_TIMEOUT: 'STEP_TIMEOUT',
  ROUND_BUSY: 'ROUND_BUSY',
  HUMAN_CONTROL: 'HUMAN_CONTROL',
  CHALLENGE: 'CHALLENGE',
  COOLDOWN: 'COOLDOWN',
  RATE_LIMITED: 'RATE_LIMITED',
  STOPPED: 'STOPPED',
  ORIGIN_MISMATCH: 'ORIGIN_MISMATCH',
  DOCUMENT_LOADING: 'DOCUMENT_LOADING',
  DOCUMENT_CHANGED: 'DOCUMENT_CHANGED',
  STALE_REF: 'STALE_REF',
  INVALID_SELECTOR: 'INVALID_SELECTOR',
  LOCATOR_NOT_UNIQUE: 'LOCATOR_NOT_UNIQUE',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION',
  UNSUPPORTED_KEY: 'UNSUPPORTED_KEY',
  PERMISSION_REQUIRED: 'PERMISSION_REQUIRED',
  RESULT_TOO_LARGE: 'RESULT_TOO_LARGE',
  WAIT_TIMEOUT: 'WAIT_TIMEOUT',
  SETTLE_TIMEOUT: 'SETTLE_TIMEOUT',
  COMMAND_TIMEOUT: 'COMMAND_TIMEOUT',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  EXTENSION_OFFLINE: 'EXTENSION_OFFLINE',
  EXTENSION_UNAUTHORIZED: 'EXTENSION_UNAUTHORIZED',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  UPDATE_BUSY: 'UPDATE_BUSY',
  DAEMON_OFFLINE: 'DAEMON_OFFLINE',
  DAEMON_TIMEOUT: 'DAEMON_TIMEOUT',
  CHROME_OFFLINE: 'CHROME_OFFLINE',
  CHROME_LAUNCH_TIMEOUT: 'CHROME_LAUNCH_TIMEOUT',
  ACTION_FAILED: 'ACTION_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  UNAVAILABLE: 'UNAVAILABLE'
});

const statuses = {
  INVALID_REQUEST: 400,
  INVALID_ARGS: 400,
  AUTH_BACKEND_UNAVAILABLE: 503,
  AUTH_PERMISSIONS: 500,
  AUTH_LIMIT: 409,
  AUTH_GRANT_MISSING: 403,
  AUTH_GRANT_EXPIRED: 403,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  UNKNOWN_SESSION: 404,
  NO_SUCH_TAB: 404,
  CONFLICT: 409,
  TAB_BUSY: 409,
  QUOTA_EXCEEDED: 409,
  STEP_TIMEOUT: 409,
  ROUND_BUSY: 409,
  HUMAN_CONTROL: 409,
  CHALLENGE: 409,
  COOLDOWN: 429,
  RATE_LIMITED: 429,
  STOPPED: 409,
  ORIGIN_MISMATCH: 409,
  DOCUMENT_LOADING: 409,
  DOCUMENT_CHANGED: 409,
  STALE_REF: 409,
  INVALID_SELECTOR: 400,
  LOCATOR_NOT_UNIQUE: 409,
  UNKNOWN_ACTION: 409,
  ACTION_FAILED: 409,
  UNSUPPORTED_KEY: 400,
  PERMISSION_REQUIRED: 403,
  RESULT_TOO_LARGE: 413,
  WAIT_TIMEOUT: 504,
  SETTLE_TIMEOUT: 409,
  COMMAND_TIMEOUT: 504,
  OUTCOME_UNKNOWN: 504,
  EXTENSION_OFFLINE: 503,
  EXTENSION_UNAUTHORIZED: 503,
  VERSION_MISMATCH: 503,
  UPDATE_BUSY: 409,
  DAEMON_OFFLINE: 503,
  DAEMON_TIMEOUT: 503,
  CHROME_OFFLINE: 503,
  CHROME_LAUNCH_TIMEOUT: 504,
  INTERNAL_ERROR: 500,
  UNAVAILABLE: 503
};

export function statusFor(code, fallback = 409) {
  return statuses[code] || fallback;
}

function codeForStatus(status) {
  if (status === 400 || status === 413) return codes.INVALID_REQUEST;
  if (status === 401) return codes.UNAUTHORIZED;
  if (status === 403) return codes.FORBIDDEN;
  if (status === 404) return codes.NOT_FOUND;
  if (status === 409) return codes.CONFLICT;
  if (status === 503) return codes.UNAVAILABLE;
  if (status === 504) return codes.OUTCOME_UNKNOWN;
  return status >= 500 ? codes.INTERNAL_ERROR : codes.INVALID_REQUEST;
}

export function fail(message, status = 400, code) {
  return Object.assign(new Error(message), { status, code: code || codeForStatus(status) });
}

// A retry is allowed only when the extension proved the action never reached the browser.
// Missing means unknown (timeout, dropped channel, older extension) and stays non-retryable:
// a duplicate click or submit is worse than a surfaced failure.
export function undispatched(error) {
  return error?.dispatched === false;
}

export function withAttempt(error, attempt, retried = false) {
  if (!error || typeof error !== 'object') return error;
  error.attempt = attempt;
  if (retried) error.retried = true;
  return error;
}
