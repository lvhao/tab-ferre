import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chromeDataDir, chromeProfiles, chromeRunning, copyToClipboard,
  enableDeveloperMode, openChromePage, prepareExtensionPage
} from '../src/chrome-profile.js';

function chromeHome() {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-chrome-'));
  const data = join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  mkdirSync(join(data, 'Default'), { recursive: true });
  mkdirSync(join(data, 'Profile 1'), { recursive: true });
  writeFileSync(join(data, 'Local State'), JSON.stringify({
    profile: { info_cache: { Default: { active_time: 10 }, 'Profile 1': { active_time: 20 } } }
  }));
  writeFileSync(join(data, 'Default', 'Preferences'),
    JSON.stringify({ extensions: { ui: { developer_mode: false } }, other: 1 }));
  writeFileSync(join(data, 'Profile 1', 'Preferences'), JSON.stringify({ extensions: {} }));
  return { home, data };
}

test('Chrome profile discovery prefers the most recently used profile', () => {
  const box = chromeHome();
  try {
    assert.equal(chromeDataDir({ home: box.home, platform: 'darwin' }), box.data);
    assert.equal(chromeDataDir({ home: box.home, platform: 'linux' }), join(box.home, '.config', 'google-chrome'));
    assert.deepEqual(chromeProfiles(box.data), ['Profile 1', 'Default']);
  } finally { rmSync(box.home, { recursive: true, force: true }); }
});

test('developer mode is enabled in every profile and keeps existing preferences', () => {
  const box = chromeHome();
  try {
    const result = enableDeveloperMode({ home: box.home, platform: 'darwin' });
    assert.equal(result.changed, 2);
    const preferences = JSON.parse(readFileSync(join(box.data, 'Default', 'Preferences'), 'utf8'));
    assert.equal(preferences.extensions.ui.developer_mode, true);
    assert.equal(preferences.other, 1);
    assert.equal(existsSync(join(box.data, 'Default', 'Preferences.tab-ferre.bak')), true);
    assert.equal(JSON.parse(readFileSync(join(box.data, 'Profile 1', 'Preferences'), 'utf8'))
      .extensions.ui.developer_mode, true);
  } finally { rmSync(box.home, { recursive: true, force: true }); }
});

test('a live Chrome lock prevents preferences from being touched', { skip: process.platform === 'win32' }, () => {
  const box = chromeHome();
  try {
    symlinkSync(`host-${process.pid}`, join(box.data, 'SingletonLock'));
    assert.equal(chromeRunning(box.data), true);
    const result = enableDeveloperMode({ home: box.home, platform: 'darwin' });
    assert.equal(result.running, true);
    assert.equal(result.changed, 0);
    assert.equal(JSON.parse(readFileSync(join(box.data, 'Default', 'Preferences'), 'utf8'))
      .extensions.ui.developer_mode, false);
  } finally { rmSync(box.home, { recursive: true, force: true }); }
});

test('a stale Chrome lock is ignored', { skip: process.platform === 'win32' }, () => {
  const box = chromeHome();
  try {
    symlinkSync('host-999999999', join(box.data, 'SingletonLock'));
    assert.equal(chromeRunning(box.data), false);
  } finally { rmSync(box.home, { recursive: true, force: true }); }
});

test('prepareExtensionPage enables developer mode, copies the path and opens the page', () => {
  const box = chromeHome();
  try {
    const copied = [], opened = [];
    const result = prepareExtensionPage({
      home: box.home, platform: 'darwin', directory: '/ext',
      copy: (text, options) => { copied.push({ text, options }); return 'pbcopy'; },
      open: (url, options) => { opened.push({ url, options }); return 'open'; }
    });
    assert.equal(result.copied, true);
    assert.equal(result.opened, true);
    assert.equal(result.developerMode.changed, 2);
    assert.deepEqual(copied[0], { text: '/ext', options: { platform: 'darwin' } });
    assert.deepEqual(opened[0], { url: 'chrome://extensions/', options: { platform: 'darwin' } });
  } finally { rmSync(box.home, { recursive: true, force: true }); }
});

test('Windows Chrome data, running state and clipboard use native mechanisms', () => {
  assert.match(chromeDataDir({ home: 'C:\\Users\\x', platform: 'win32', env: {} }),
    /AppData[\\/]Local[\\/]Google[\\/]Chrome[\\/]User Data$/);
  const calls = [];
  const running = chromeRunning('C:\\data', {
    platform: 'win32',
    run: (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: 'chrome.exe  1234 Console  1  100 K' };
    }
  });
  assert.equal(running, true);
  assert.equal(calls[0].command, 'tasklist');
  assert.deepEqual(calls[0].args, ['/FI', 'IMAGENAME eq chrome.exe', '/NH']);
  assert.equal(chromeRunning('C:\\data', {
    platform: 'win32', run: () => ({ stdout: 'INFO: No tasks are running' })
  }), false);
  assert.equal(chromeRunning('C:\\data', {
    platform: 'win32', run: () => ({ error: new Error('missing') })
  }), true);

  const copied = [];
  assert.equal(copyToClipboard('C:\\ext', {
    platform: 'win32',
    run: (command, args, options) => { copied.push({ command, args, options }); return { status: 0 }; }
  }), 'clip');
  assert.equal(copied[0].command, 'clip');
  assert.equal(copied[0].options.input, 'C:\\ext');
});

test('Windows opens chrome://extensions through a detected Chromium executable', () => {
  const box = chromeHome();
  try {
    const local = join(box.home, 'AppData', 'Local');
    const chrome = join(local, 'Google', 'Chrome', 'Application', 'chrome.exe');
    mkdirSync(join(local, 'Google', 'Chrome', 'Application'), { recursive: true });
    writeFileSync(chrome, '');
    const launched = [];
    const opened = openChromePage('chrome://extensions/', {
      platform: 'win32', env: { LOCALAPPDATA: local },
      spawn: (command, args) => { launched.push({ command, args }); return { unref() {} }; },
      run: () => { throw new Error('should not fall back'); }
    });
    assert.equal(opened, chrome);
    assert.deepEqual(launched[0].args, ['chrome://extensions/']);
  } finally { rmSync(box.home, { recursive: true, force: true }); }
});
