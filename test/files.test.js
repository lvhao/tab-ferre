import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  moveInto, resolveUploads, safeFilename, sessionDownloadDir, sweepDownloads, uniqueDownloadPath
} from '../src/files.js';

const scratch = prefix => mkdtempSync(join(tmpdir(), `tab-ferre-${prefix}-`));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const failure = code => Object.assign(new Error(code), { code });
const posixModes = process.platform !== 'win32';

function withScratch(prefix, run) {
  const dir = scratch(prefix);
  try { return run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('AC-F1: sessionDownloadDir creates a private downloads/<session> tree', () => withScratch('files-dir', home => {
  const session = '0f7f6a4e-7a9d-4a39-9a54-0c5f0f55e5a1';
  const dir = sessionDownloadDir(home, session);
  assert.equal(dir, join(home, 'downloads', session));
  assert.equal(statSync(dir).isDirectory(), true);
  if (posixModes) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, 'downloads')).mode & 0o777, 0o700);
  }
  // Existing directories are tightened as well; recursive mode does not fix them on its own.
  if (posixModes) {
    chmodSync(dir, 0o755);
    sessionDownloadDir(home, session);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  }
  assert.equal(sessionDownloadDir(home, session), dir);
}));

test('AC-F1: session ids cannot climb out of the downloads root', () => withScratch('files-dir-escape', home => {
  for (const session of ['../escape', '..', '.', 'a/b', 'a\\b', '', '-leading', 'x'.repeat(65)]) {
    assert.throws(() => sessionDownloadDir(home, session), error => error.code === 'INVALID_REQUEST');
  }
  assert.equal(existsSync(join(home, 'downloads')), false);
  const lazy = sessionDownloadDir(home, 'session-1', { create: false });
  assert.equal(lazy, join(home, 'downloads', 'session-1'));
  assert.equal(existsSync(lazy), false);
}));

test('AC-F2: safeFilename accepts ordinary names including a..b', () => {
  for (const name of ['report.pdf', 'a..b', 'résumé.pdf', '.env', '2026 report.tar.gz', 'x'.repeat(200)])
    assert.equal(safeFilename(name), name);
});

test('AC-F2: safeFilename rejects traversal, absolute paths, devices and trailing dot/space', () => {
  const rejected = [
    '', '.', '..', '../x', '..\\x', '/tmp/x', 'a/b', 'a\\b', 'C:\\tmp\\x', 'C:x',
    'CON', 'con.txt', 'Prn', 'AUX.log', 'NUL', 'COM1.txt', 'LPT9',
    'x.', 'x ', 'x. ', ' report', 'a\0b', 'a\nb', 'a:b', 'a?b', 'a*b', 'a<b', 'a>b', 'a|b', 'a"b'
  ];
  for (const name of rejected)
    assert.throws(() => safeFilename(name), error => error.code === 'PATH_DENIED' && error.status === 403, name);
  assert.throws(() => safeFilename(undefined), error => error.code === 'INVALID_REQUEST');
});

test('AC-F2: safeFilename sanitize mode keeps the basename of hostile server names', () => {
  assert.equal(safeFilename('../../etc/passwd', { sanitize: true }), 'passwd');
  assert.equal(safeFilename('..\\..\\windows\\system32\\evil.exe', { sanitize: true }), 'evil.exe');
  assert.equal(safeFilename('/tmp/x', { sanitize: true }), 'x');
  assert.equal(safeFilename('CON', { sanitize: true }), '_CON');
  assert.equal(safeFilename('con.txt', { sanitize: true }), '_con.txt');
  assert.equal(safeFilename('report.pdf.', { sanitize: true }), 'report.pdf');
  assert.equal(safeFilename('report . ', { sanitize: true }), 'report');
  assert.equal(safeFilename('a:b?c*.pdf', { sanitize: true }), 'a_b_c_.pdf');
  assert.equal(safeFilename('..', { sanitize: true }), 'download');
  assert.equal(safeFilename('', { sanitize: true, fallback: 'file.bin' }), 'file.bin');
  assert.equal(safeFilename(undefined, { sanitize: true }), 'download');
  assert.equal(safeFilename('', { sanitize: true, fallback: '../evil' }), 'download');
  assert.equal(safeFilename('a..b', { sanitize: true }), 'a..b');
});

test('AC-F2: long names are cut to 200 bytes without splitting a character or the extension', () => {
  const long = safeFilename('a'.repeat(300) + '.pdf');
  assert.equal(Buffer.byteLength(long) <= 200, true);
  assert.match(long, /\.pdf$/);
  const unicode = safeFilename('文'.repeat(100), { sanitize: true });
  assert.equal(Buffer.byteLength(unicode) <= 200, true);
  assert.equal(unicode.includes('\uFFFD'), false);
  assert.equal(Buffer.byteLength(long.slice(0, -4)) > 0, true);
});

test('AC-F3: uniqueDownloadPath picks -1, -2 and refuses to overwrite', () => withScratch('files-unique', dir => {
  assert.equal(uniqueDownloadPath(dir, 'report.pdf'), join(dir, 'report.pdf'));
  writeFileSync(join(dir, 'report.pdf'), 'first');
  assert.equal(uniqueDownloadPath(dir, 'report.pdf'), join(dir, 'report-1.pdf'));
  writeFileSync(join(dir, 'report-1.pdf'), 'second');
  assert.equal(uniqueDownloadPath(dir, 'report.pdf'), join(dir, 'report-2.pdf'));
  assert.equal(uniqueDownloadPath(dir, 'archive.tar.gz'), join(dir, 'archive.tar.gz'));
  writeFileSync(join(dir, 'archive.tar.gz'), 'x');
  assert.equal(uniqueDownloadPath(dir, 'archive.tar.gz'), join(dir, 'archive.tar-1.gz'));
  assert.throws(() => uniqueDownloadPath(dir, '../escape.pdf'), error => error.code === 'PATH_DENIED');
  const long = 'l'.repeat(196) + '.pdf';
  writeFileSync(join(dir, long), 'x');
  const suffixed = uniqueDownloadPath(dir, long);
  assert.equal(Buffer.byteLength(suffixed.slice(dir.length + 1)) <= 200, true);
  assert.match(suffixed, /\.pdf$/);
}));

test('AC-F3: exhausting all 1000 candidate names reports CONFLICT', () => withScratch('files-conflict', dir => {
  writeFileSync(join(dir, 'report.pdf'), 'x');
  for (let index = 1; index < 1000; index++) writeFileSync(join(dir, `report-${index}.pdf`), 'x');
  assert.equal(readdirSync(dir).length, 1000);
  assert.throws(() => uniqueDownloadPath(dir, 'report.pdf'),
    error => error.code === 'CONFLICT' && error.status === 409);
}));

test('AC-F1: moveInto moves bytes, removes the source and sets 0600', () => withScratch('files-move', root => {
  const sourceDir = join(root, 'chrome-downloads');
  const destDir = join(root, 'session');
  mkdirSync(sourceDir);
  const source = join(sourceDir, 'report.pdf');
  writeFileSync(source, 'payload');
  const expected = hash(source);
  const result = moveInto(source, destDir, 'report.pdf');
  assert.deepEqual(result, { path: join(destDir, 'report.pdf'), name: 'report.pdf', bytes: 7 });
  assert.equal(existsSync(source), false);
  assert.equal(hash(result.path), expected);
  if (posixModes) assert.equal(statSync(result.path).mode & 0o777, 0o600);
  assert.equal(statSync(destDir).isDirectory(), true);
}));

test('AC-F3: moveInto never overwrites an existing file', () => withScratch('files-move-dup', root => {
  const sourceDir = join(root, 'chrome-downloads');
  const destDir = join(root, 'session');
  mkdirSync(sourceDir);
  const first = join(sourceDir, 'one.pdf');
  writeFileSync(first, 'first');
  const firstResult = moveInto(first, destDir, 'report.pdf');
  const second = join(sourceDir, 'two.pdf');
  writeFileSync(second, 'second');
  const secondResult = moveInto(second, destDir, 'report.pdf');
  assert.equal(firstResult.name, 'report.pdf');
  assert.equal(secondResult.name, 'report-1.pdf');
  assert.equal(readFileSync(firstResult.path, 'utf8'), 'first');
  assert.equal(readFileSync(secondResult.path, 'utf8'), 'second');
}));

test('AC-F3: moveInto re-checks the name at move time and skips a racing writer', () => withScratch('files-move-race', root => {
  const sourceDir = join(root, 'chrome-downloads');
  const destDir = join(root, 'session');
  mkdirSync(sourceDir);
  mkdirSync(destDir);
  const source = join(sourceDir, 'report.pdf');
  writeFileSync(source, 'mine');
  // A second mover claims the name between candidate selection and link.
  const claimed = uniqueDownloadPath(destDir, 'report.pdf');
  writeFileSync(claimed, 'theirs');
  const result = moveInto(source, destDir, 'report.pdf');
  assert.equal(result.name, 'report-1.pdf');
  assert.equal(readFileSync(claimed, 'utf8'), 'theirs');
  assert.equal(readFileSync(result.path, 'utf8'), 'mine');
}));

test('AC-F1: moveInto falls back to an exclusive copy when hard links are unavailable', () => withScratch('files-move-exdev', root => {
  const sourceDir = join(root, 'chrome-downloads');
  mkdirSync(sourceDir);
  const source = join(sourceDir, 'report.pdf');
  writeFileSync(source, 'cross-device');
  const copied = [];
  const result = moveInto(source, join(root, 'session'), 'report.pdf', {
    ops: {
      link: () => { throw failure('EXDEV'); },
      copy: (from, to, flags) => { copied.push([from, to, flags]); copyFileSync(from, to, flags); }
    }
  });
  assert.equal(copied.length, 1);
  assert.equal(copied[0][0], source);
  assert.equal(readFileSync(result.path, 'utf8'), 'cross-device');
  assert.equal(existsSync(source), false);
  if (posixModes) assert.equal(statSync(result.path).mode & 0o777, 0o600);
}));

test('AC-F1: a failure after the destination exists removes it and keeps the source', () => withScratch('files-move-partial', root => {
  const sourceDir = join(root, 'chrome-downloads');
  mkdirSync(sourceDir);
  const source = join(sourceDir, 'report.pdf');
  writeFileSync(source, 'payload');
  const destDir = join(root, 'session');
  // The copy writes half a file and then fails. Nothing may be left behind.
  assert.throws(() => moveInto(source, destDir, 'report.pdf', {
    ops: {
      link: () => { throw failure('EXDEV'); },
      copy: (from, to, flags) => {
        copyFileSync(from, to, flags);
        writeFileSync(to, 'half');
        throw failure('EIO');
      }
    }
  }), error => error.code === 'EIO');
  assert.deepEqual(readdirSync(destDir), []);
  assert.equal(readFileSync(source, 'utf8'), 'payload');

  // A failed unlink after a successful link also removes the new destination.
  assert.throws(() => moveInto(source, destDir, 'report.pdf', {
    ops: { unlink: () => { throw failure('EIO'); } }
  }), error => error.code === 'EIO');
  assert.deepEqual(readdirSync(destDir), []);
  assert.equal(existsSync(source), true);
}));

test('AC-F1: moveInto refuses a symlink source instead of following it', () => withScratch('files-move-link', root => {
  const target = join(root, 'target.txt');
  const link = join(root, 'link.txt');
  const dir = join(root, 'out');
  writeFileSync(target, 'linked');
  symlinkSync(target, link);
  assert.throws(() => moveInto(link, dir), error => error.code === 'INVALID_REQUEST');
  assert.equal(readFileSync(target, 'utf8'), 'linked');
  assert.equal(existsSync(join(dir, 'link.txt')), false);
}));

test('AC-F1: moveInto reports missing and non-file sources', () => withScratch('files-move-bad', root => {
  const dir = join(root, 'session');
  assert.throws(() => moveInto(join(root, 'missing.pdf'), dir, 'missing.pdf'),
    error => error.code === 'FILE_NOT_FOUND' && error.status === 404);
  const folder = join(root, 'folder');
  mkdirSync(folder);
  assert.throws(() => moveInto(folder, dir, 'folder'),
    error => error.code === 'INVALID_REQUEST' && error.status === 400);
}));

test('AC-F12: resolveUploads returns real paths and sizes for files inside the root', () => withScratch('files-upload', root => {
  const files = join(root, 'session');
  const nested = join(files, 'nested');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(files, 'one.txt'), 'one');
  writeFileSync(join(nested, 'two.txt'), 'two!');
  assert.deepEqual(resolveUploads(files, [join(files, 'one.txt'), join(nested, 'two.txt')]), [
    { path: realpathSync(join(files, 'one.txt')), bytes: 3 },
    { path: realpathSync(join(nested, 'two.txt')), bytes: 4 }
  ]);
  // A relative name is joined to the root, which is how MCP arguments usually arrive.
  assert.deepEqual(resolveUploads(files, ['one.txt', 'nested/two.txt']), [
    { path: realpathSync(join(files, 'one.txt')), bytes: 3 },
    { path: realpathSync(join(nested, 'two.txt')), bytes: 4 }
  ]);
  // A symlink inside the root that resolves inside is allowed.
  const link = join(files, 'link.txt');
  symlinkSync(join(files, 'one.txt'), link);
  assert.deepEqual(resolveUploads(files, [link]), [{ path: realpathSync(join(files, 'one.txt')), bytes: 3 }]);
}));

test('AC-F12: resolveUploads rejects escapes, non-files and the root itself', () => withScratch('files-upload-bad', root => {
  const files = join(root, 'session');
  const outside = join(root, 'outside.txt');
  mkdirSync(files);
  mkdirSync(join(files, 'folder'));
  writeFileSync(outside, 'outside');
  writeFileSync(join(files, 'inside.txt'), 'inside');
  const escape = join(root, 'escape.txt');
  symlinkSync(outside, escape);
  symlinkSync(outside, join(files, 'link-out.txt'));

  // Every form that lands outside the root is FILE_PATH_DENIED: `..`, an absolute path
  // elsewhere and a symlink that points out.
  for (const candidate of ['../outside.txt', outside, escape, join(files, 'link-out.txt')]) {
    assert.throws(() => resolveUploads(files, [candidate]),
      error => error.code === 'FILE_PATH_DENIED' && error.status === 403, candidate);
  }
  assert.throws(() => resolveUploads(files, [files]), error => error.code === 'INVALID_REQUEST');
  assert.throws(() => resolveUploads(files, [join(files, 'folder')]), error => error.code === 'INVALID_REQUEST');
  assert.throws(() => resolveUploads(files, [join(files, 'missing.txt')]),
    error => error.code === 'FILE_NOT_FOUND' && error.status === 404);
  assert.throws(() => resolveUploads(files, []), error => error.code === 'INVALID_REQUEST');
  assert.throws(() => resolveUploads(join(root, 'missing-root'), [join(files, 'inside.txt')]),
    error => error.code === 'FILE_NOT_FOUND');
}));

test('AC-F12: resolveUploads enforces the count, per-file and total limits', () => withScratch('files-upload-limits', root => {
  const files = join(root, 'session');
  mkdirSync(files);
  const names = [];
  for (let index = 0; index < 11; index++) {
    const path = join(files, `${index}.txt`);
    writeFileSync(path, 'x');
    names.push(path);
  }
  // The hard count cap is 10 files per call.
  assert.throws(() => resolveUploads(files, names, { maxCount: 20 }),
    error => error.code === 'FILE_TOO_LARGE' && error.status === 413, 'the hard count cap is 10');
  assert.equal(resolveUploads(files, names.slice(0, 10)).length, 10);

  writeFileSync(join(files, 'small.txt'), '12345678901');
  assert.throws(() => resolveUploads(files, [join(files, 'small.txt')], { maxBytes: 10 }),
    error => error.code === 'FILE_TOO_LARGE' && error.status === 413);

  // The hard total cap is 200MB, and the per-file cap is 50MB.
  const exact = join(files, 'exact.bin');
  const tooBig = join(files, 'too-big.bin');
  writeFileSync(exact, '');
  writeFileSync(tooBig, '');
  truncateSync(exact, 200 * 1024 * 1024);
  truncateSync(tooBig, 200 * 1024 * 1024 + 1);
  assert.deepEqual(resolveUploads(files, [exact], { maxBytes: 300 * 1024 * 1024 }),
    [{ path: realpathSync(exact), bytes: 200 * 1024 * 1024 }]);
  assert.throws(() => resolveUploads(files, [tooBig], { maxBytes: 300 * 1024 * 1024 }),
    error => error.code === 'FILE_TOO_LARGE');

  const one = join(files, 'one.bin');
  const two = join(files, 'two.bin');
  writeFileSync(one, '');
  writeFileSync(two, '');
  truncateSync(one, 50 * 1024 * 1024);
  truncateSync(two, 50 * 1024 * 1024);
  assert.throws(() => resolveUploads(files, [one, two], { maxTotalBytes: 60 * 1024 * 1024 }),
    error => error.code === 'FILE_TOO_LARGE', 'the total cap counts every file in the call');
  // A single file over the 50MB default is refused before the total is considered.
  assert.throws(() => resolveUploads(files, [one], { maxBytes: 40 * 1024 * 1024 }),
    error => error.code === 'FILE_TOO_LARGE');
}));

test('AC-F1: sweepDownloads removes only stale session directories', () => withScratch('files-sweep', home => {
  const root = join(home, 'downloads');
  const old = join(root, 'old-session');
  const fresh = join(root, 'fresh-session');
  const other = join(home, 'outside-session');
  for (const dir of [old, fresh, other]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kept.txt'), 'x');
  }
  writeFileSync(join(root, 'user-file.txt'), 'x');
  symlinkSync(other, join(root, 'linked-session'));
  const now = Date.now();
  utimesSync(old, new Date(now - 8 * 24 * 3600 * 1000), new Date(now - 8 * 24 * 3600 * 1000));
  utimesSync(other, new Date(now - 8 * 24 * 3600 * 1000), new Date(now - 8 * 24 * 3600 * 1000));
  utimesSync(join(root, 'user-file.txt'), new Date(now - 8 * 24 * 3600 * 1000), new Date(now - 8 * 24 * 3600 * 1000));
  const result = sweepDownloads(home, { now });
  assert.deepEqual(result.removed, ['old-session']);
  assert.deepEqual(result.failed, []);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(join(fresh, 'kept.txt')), true);
  assert.equal(existsSync(join(root, 'user-file.txt')), true);
  assert.equal(lstatSync(join(root, 'linked-session')).isSymbolicLink(), true);
  assert.equal(existsSync(join(other, 'kept.txt')), true);
}));

test('AC-F1: sweepDownloads respects an explicit TTL and tolerates a missing tree', () => withScratch('files-sweep-ttl', home => {
  assert.deepEqual(sweepDownloads(home), { removed: [], failed: [] });
  const session = join(home, 'downloads', 'session');
  mkdirSync(session, { recursive: true });
  const now = Date.now();
  utimesSync(session, new Date(now - 2000), new Date(now - 2000));
  assert.deepEqual(sweepDownloads(home, { ttlMs: 5000, now }).removed, []);
  assert.deepEqual(sweepDownloads(home, { ttlMs: 1000, now }).removed, ['session']);
  assert.equal(existsSync(session), false);
}));
