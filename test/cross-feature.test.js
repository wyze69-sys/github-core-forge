import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

it('packs compiled JavaScript and scenario fixtures without TypeScript source', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pack-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Capture the package manifest in a file so this also works with restricted subprocess pipes.
  const fileList = path.join(tmp, 'pack.json');
  const fd = fs.openSync(fileList, 'w');
  try {
    const npmArgs = [
      'pack', '--offline', '--json', '--foreground-scripts=false', '--pack-destination', tmp,
      '--cache', path.join(tmp, 'cache'),
    ];
    const pack = process.env.npm_execpath
      ? spawnSync(process.execPath, [process.env.npm_execpath, ...npmArgs], {
        cwd: ROOT, stdio: ['ignore', fd, 'inherit'],
      })
      : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, {
        cwd: ROOT, stdio: ['ignore', fd, 'inherit'], shell: process.platform === 'win32',
      });
    assert.ifError(pack.error);
    assert.equal(pack.status, 0, 'npm pack failed');
  } finally {
    fs.closeSync(fd);
  }

  const [tarball] = JSON.parse(fs.readFileSync(fileList, 'utf8'));
  const files = tarball.files.map((file) => file.path);
  for (const entry of ['dist/app.js', 'dist/main.js', 'dist/cli.js', 'bin/github-core-forge.js']) {
    assert.ok(files.includes(entry), `package is missing ${entry}`);
  }
  const scenarios = fs.readdirSync(path.join(ROOT, 'scenarios')).filter((name) => name.endsWith('.json'));
  assert.ok(scenarios.length > 0, 'expected bundled scenario fixtures');
  for (const scenario of scenarios) {
    assert.ok(files.includes(`scenarios/${scenario}`), `package is missing scenario ${scenario}`);
  }
  assert.deepEqual(files.filter((file) => file.endsWith('.ts')), []);
});
