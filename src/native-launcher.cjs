// This file is copied outside runtime, so a broken runtime can still be rolled back.
// It intentionally imports only Node builtins.
const { fork } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync, renameSync, rmSync } = require('node:fs');
const { join } = require('node:path');

const runtime = join(__dirname, 'runtime'), previous = `${runtime}.previous`;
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
        rmSync(failed, { recursive: true, force: true });
        try {
          const path = join(__dirname, 'updates.json');
          let state = {};
          try { state = JSON.parse(readFileSync(path, 'utf8')); } catch {}
          const temporary = `${path}.${process.pid}.tmp`;
          writeFileSync(temporary, JSON.stringify({
            ...state, failedVersion, pending: null,
            lastError: 'New runtime failed to start; restored previous version', errorAt: Date.now()
          }), { mode: 0o600 });
          renameSync(temporary, path);
        } catch {}
        renameSync(runtime, failed);
        try { renameSync(previous, runtime); }
        catch (error) { renameSync(failed, runtime); throw error; }
        rmSync(failed, { recursive: true, force: true });
        launch(false);
        return;
      } catch (error) { console.error(`TabFerre rollback failed: ${error.message}`); }
    }
    process.exitCode = signal ? 1 : code || 0;
  });
}

launch();
