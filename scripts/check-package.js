import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
const start = output.indexOf('[');
const packs = JSON.parse(output.slice(start));
const files = new Set(packs[0].files.map(file => file.path));

const forbidden = [
  /^notes\//,
  /agent-browser-gap-audit/,
  /(^|\/)\.DS_Store$/,
  /^node_modules\//,
  /^test\//,
  /^scripts\//
];
const required = [
  'bin/tab-ferre.js',
  'bin/bootstrap.sh',
  'bin/bootstrap.cmd',
  'bin/bootstrap.ps1',
  'src/config.js',
  'src/installation.js',
  'src/uninstall.js',
  'extension/manifest.json',
  'extension/_locales/en/messages.json',
  'extension/_locales/zh_CN/messages.json',
  'skill/SKILL.md',
  'skill/GUIDE.md',
  'docs/reference.md',
  'docs/reference.zh-CN.md',
  'README.md',
  'README.zh-CN.md',
  'INSTALL.md',
  'INSTALL.zh-CN.md',
  'CONTEXT.md',
  'assets/logo.png'
];

const problems = [];
for (const path of files) {
  if (forbidden.some(pattern => pattern.test(path))) problems.push(`unexpected file: ${path}`);
}
for (const path of required) {
  if (!files.has(path)) problems.push(`missing file: ${path}`);
}

const textExtensions = /\.(md|js|cjs|json|ya?ml|html|css|sh|cmd|ps1)$/;
for (const path of files) {
  if (!textExtensions.test(path)) continue;
  const text = readFileSync(join(root, path), 'utf8');
  if (/\/Users\/[^/\s]+|C:\\\\Users\\\\|\/home\/[^/\s]+/.test(text))
    problems.push(`local absolute path in: ${path}`);
  if (/agent-browser-gap-audit/.test(text))
    problems.push(`internal audit reference in: ${path}`);
}

if (problems.length) {
  console.error('Package contents check failed:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`Package contents OK (${files.size} files).`);
