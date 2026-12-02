// This file is copied outside runtime, so a broken runtime can still be rolled back.
// It intentionally imports only Node builtins.
const { fork } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync, renameSync, rmSync } = require('node:fs');
const { join } = require('node:path');

const runtime = join(__dirname, 'runtime'), previous = `${runtime}.previous`;
// Windows keeps the running host's files locked briefly after exit; retry the
// directory swap instead of failing the rollback.
const retryFs = operation => {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(error.code)) throw error;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch {}
    }
  }
};
let child, stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  stopping = true;
  child?.kill(signal);
});

function launch(retry = true) {
  let ready = false;
  child = fork(join(runtime, 'bin', 'tab-ferre.js'), ['native-host', ...process.argv.slice(2)], {
    execArgv: [], stdio: ['inherit', 'inherit', 'inherit', 'ipc']
  });
  child.on('message', message => {
    if (message?.type === 'tab-ferre-ready') ready = true;
  });
  child.on('error', () => {});
  child.on('exit', (code, signal) => {
    if (!stopping && !ready && retry && existsSync(previous)) {
      try {
        let failedVersion;
        try { failedVersion = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version; } catch {}
        const failed = `${runtime}.failed`;
        retryFs(() => rmSync(failed, { recursive: true, force: true }));
        try {
          const path = join(__dirname, 'updates.json');
          let state = {};
          try { state = JSON.parse(readFileSync(path, 'utf8')); } catch {}
          const temporary = `${path}.${process.pid}.tmp`;
          writeFileSync(temporary, JSON.stringify({
            ...state, failedVersion, pending: null,
            lastError: 'New runtime failed to start; restored previous version', errorAt: Date.now()
          }), { mode: 0o600 });
          retryFs(() => renameSync(temporary, path));
        } catch {}
        retryFs(() => renameSync(runtime, failed));
        try { retryFs(() => renameSync(previous, runtime)); }
        catch (error) { retryFs(() => renameSync(failed, runtime)); throw error; }
        retryFs(() => rmSync(failed, { recursive: true, force: true }));
        launch(false);
        return;
      } catch (error) { console.error(`TabFerre rollback failed: ${error.message}`); }
    }
    process.exitCode = signal ? 1 : code || 0;
  });
}

launch();
