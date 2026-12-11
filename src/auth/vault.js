import { execFile, spawn } from 'node:child_process';
import { codes } from '../errors.js';

// The vault keeps exactly one secret outside `vault.enc`: a random 32-byte master key in
// the operating system's credential store. Every stored credential is encrypted with it.
// The keychain must never be used to hold a user's password: on macOS the `security` CLI
// takes its secret as an argument, so writing a password there would expose it in `ps`.
export const masterService = 'tab-ferre';
export const masterAccount = 'vault-master';
const keyBytes = 32;

function backendError(message) {
  return Object.assign(new Error(message), { code: codes.AUTH_BACKEND_UNAVAILABLE, status: 503 });
}

function runFile(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000, windowsHide: true, ...options }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout || ''));
    });
  });
}

// secret-tool reads the value from stdin, so unlike macOS it never needs the key in argv.
function storeOnStdin(command, args, value) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => child.kill(), 5000);
    timer.unref();
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Object.assign(new Error(`credential store exited ${code}`), { exitCode: code }));
    });
    child.stdin.once('error', () => {});
    child.stdin.end(value);
  });
}

function hasBinary(command, runner) {
  return runner('which', [command]).then(() => true, () => false);
}

function unsupported(name, reason) {
  return Object.freeze({
    name,
    reason,
    async available() { return false; },
    async get() { throw backendError(`Credential backend unavailable: ${reason}`); },
    async set() { throw backendError(`Credential backend unavailable: ${reason}`); },
    async delete() { throw backendError(`Credential backend unavailable: ${reason}`); }
  });
}

// In-process backend used by tests and by an explicit TAB_FERRE_VAULT_BACKEND=memory
// escape hatch. It never touches disk, so it is safe for CI but not durable.
export function memoryBackend({ name = 'memory', value = null } = {}) {
  let stored = value;
  return {
    name,
    async available() { return true; },
    async get() { return stored; },
    async set(secret) {
      if (typeof secret !== 'string' || !secret.length) throw backendError('Empty master key');
      stored = secret;
    },
    async delete() { stored = null; },
    // Test-only visibility; production backends deliberately have no such accessor.
    peek() { return stored; }
  };
}

export function keychainBackend({ runner = runFile } = {}) {
  let ready;
  return {
    name: 'keychain',
    async available() {
      ready ||= hasBinary('security', runner);
      return ready;
    },
    async get() {
      try {
        const value = (await runner('security',
          ['find-generic-password', '-s', masterService, '-a', masterAccount, '-w'])).trim();
        return value || null;
      } catch (error) {
        // errSecItemNotFound is the expected "no key yet" answer, not a failure.
        if (error?.code === 44) return null;
        throw backendError('Credential backend unavailable: macOS keychain lookup failed');
      }
    },
    async set(secret) {
      try {
        await runner('security',
          ['add-generic-password', '-U', '-s', masterService, '-a', masterAccount, '-w', secret]);
      } catch {
        throw backendError('Credential backend unavailable: macOS keychain write failed');
      }
    },
    async delete() {
      try {
        await runner('security', ['delete-generic-password', '-s', masterService, '-a', masterAccount]);
      } catch (error) {
        if (error?.code === 44) return;
        throw backendError('Credential backend unavailable: macOS keychain delete failed');
      }
    }
  };
}

export function secretServiceBackend({ runner = runFile, store = storeOnStdin } = {}) {
  let ready;
  return {
    name: 'secret-service',
    async available() {
      ready ||= hasBinary('secret-tool', runner);
      return ready;
    },
    async get() {
      try {
        const value = (await runner('secret-tool',
          ['lookup', 'service', masterService, 'account', masterAccount])).trim();
        return value || null;
      } catch (error) {
        // secret-tool exits 1 with no match.
        if (error?.code === 1 || error?.exitCode === 1) return null;
        throw backendError('Credential backend unavailable: Secret Service lookup failed');
      }
    },
    async set(secret) {
      try {
        await store('secret-tool',
          ['store', '--label=TabFerre vault', 'service', masterService, 'account', masterAccount], secret);
      } catch {
        throw backendError('Credential backend unavailable: Secret Service write failed');
      }
    },
    async delete() {
      try {
        await runner('secret-tool', ['clear', 'service', masterService, 'account', masterAccount]);
      } catch (error) {
        if (error?.code === 1 || error?.exitCode === 1) return;
        throw backendError('Credential backend unavailable: Secret Service delete failed');
      }
    }
  };
}

// Windows has no supported backend in v1. Returning an unavailable backend (instead of
// falling back to a plaintext file) keeps `status` honest and makes `grant` fail closed.
export function createBackend({
  platform = process.platform,
  env = process.env,
  runner = runFile,
  store = storeOnStdin
} = {}) {
  const forced = env.TAB_FERRE_VAULT_BACKEND;
  if (forced === 'memory') return memoryBackend();
  if (forced === 'keychain') return keychainBackend({ runner });
  if (forced === 'secret-service') return secretServiceBackend({ runner, store });
  if (platform === 'darwin') return keychainBackend({ runner });
  if (platform === 'linux') return secretServiceBackend({ runner, store });
  return unsupported('unsupported', `no credential backend on ${platform}`);
}

export { hasBinary, runFile, storeOnStdin, keyBytes };
