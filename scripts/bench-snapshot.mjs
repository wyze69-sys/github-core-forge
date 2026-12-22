// In-process sandbox benchmark. No listening socket or TCP required.
// Run each size in a fresh process for a separate RSS high-water mark:
// node --expose-gc scripts/bench-snapshot.mjs [total MiB=50] [blob MiB=1] [cycles=3]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, openSync, closeSync, writeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createApp } from '../src/app.ts';
import { Store } from '../src/store.ts';

const MiB = 1024 * 1024;
const [totalMiB = 50, blobMiB = 1, cycles = 3] = process.argv.slice(2).map(Number);
assert.ok(global.gc, 'Run with --expose-gc');
assert.ok([totalMiB, blobMiB, cycles].every((n) => Number.isSafeInteger(n) && n > 0));
assert.equal(totalMiB % blobMiB, 0, 'Total size must be a multiple of blob size');

function memory() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return Object.fromEntries(Object.entries({ rss, heapUsed, external, arrayBuffers,
    peakRss: process.resourceUsage().maxRSS * 1024 }).map(([key, bytes]) => [key, Math.round(bytes / MiB * 10) / 10]));
}

async function collect() {
  // Let the request, stream listeners and WeakRef keep-alive scopes finish.
  for (let i = 0; i < 3; i += 1) {
    await setImmediate();
    global.gc();
  }
}

// Observe the actual repositories and blob buffers superseded by the sandbox
// endpoints without retaining them ourselves.
const retired = [];
const reset = Store.prototype.reset;
Store.prototype.reset = function () {
  for (const repo of this.repos.values()) {
    retired.push(new WeakRef(repo));
    for (const obj of repo.objects.values()) {
      if (obj.type === 'blob') retired.push(new WeakRef(obj.data));
    }
  }
  reset.call(this);
};

const server = createApp({ agentToken: '', evaluatorToken: '' });
const dir = mkdtempSync(join(tmpdir(), 'forge-bench-snapshot-'));
const seedPath = join(dir, 'seed.json');
const snapshotPath = join(dir, 'snapshot.json');

// Build the seed incrementally on disk so fixture construction is outside the
// timed request and the harness doesn't keep a second world in memory.
function writeSeed() {
  const fd = openSync(seedPath, 'w');
  try {
    writeSync(fd, '{"repos":[{"name":"bench","files":[');
    for (let i = 0; i < totalMiB / blobMiB; i += 1) {
      const prefix = String(i).padStart(8, '0');
      const blob = prefix + 'x'.repeat(blobMiB * MiB - prefix.length);
      if (i > 0) writeSync(fd, ',');
      writeSync(fd, JSON.stringify({ path: `blob-${i}`, content: blob }));
    }
    writeSync(fd, ']}]}');
  } finally {
    closeSync(fd);
  }
}

async function measure(label, endpoint, method, input, consume = () => {}) {
  await collect();
  const before = memory();
  const start = performance.now();
  const result = await new Promise((resolve, reject) => {
    const req = input ? createReadStream(input) : Readable.from([]);
    Object.assign(req, { url: `/__sandbox/${endpoint}`, method, headers: {} });
    req.on('error', reject);
    const parts = [];
    const res = {
      statusCode: 200,
      headersSent: false,
      writeHead(status) {
        this.statusCode = status;
        this.headersSent = true;
      },
      write(text) {
        parts.push(text);
        return true;
      },
      end(text = '') {
        parts.push(text);
        const ms = Math.round(performance.now() - start);
        const atResponse = memory();
        try {
          if (this.statusCode === 200) consume(parts);
          resolve({ status: this.statusCode, ms, atResponse });
        } catch (err) {
          reject(err);
        }
      },
    };
    server.emit('request', req, res);
  });
  await collect();
  const retained = retired.filter((ref) => ref.deref() !== undefined).length;
  console.log(JSON.stringify({ label, ...result, before, afterGc: memory(), retired: retired.length, retained }));
  assert.equal(result.status, 200, `${label} failed`);
  assert.equal(retained, 0, 'Superseded repo or blob still reachable after GC');
}

try {
  console.log(JSON.stringify({ node: process.version, totalMiB, blobMiB, cycles, memoryUnit: 'MiB' }));
  writeSeed();
  await measure('seed', 'seed', 'POST', seedPath);
  // Hash and save in bounded chunks so the harness doesn't introduce a full
  // extra UTF-8 buffer into the process RSS high-water mark.
  function readExport(parts, fd) {
    const hash = createHash('sha256');
    let bytes = 0;
    for (const part of parts) {
      // This fixture contains ASCII only, so arbitrary character boundaries
      // are safe for hashing and writing.
      for (let offset = 0; offset < part.length; offset += MiB) {
        const chunk = part.slice(offset, offset + MiB);
        hash.update(chunk);
        bytes += Buffer.byteLength(chunk);
        if (fd !== undefined) writeSync(fd, chunk);
      }
    }
    return { bytes, digest: hash.digest('hex') };
  }
  let digest;
  await measure('export', 'snapshot', 'GET', undefined, (parts) => {
    const fd = openSync(snapshotPath, 'w');
    try {
      const snapshot = readExport(parts, fd);
      digest = snapshot.digest;
      console.log(JSON.stringify({ snapshotBytes: snapshot.bytes, sha256: digest }));
    } finally {
      closeSync(fd);
    }
  });
  for (let i = 1; i <= cycles; i += 1) {
    await measure(`import ${i}`, 'snapshot', 'POST', snapshotPath);
    await measure(`round-trip export ${i}`, 'snapshot', 'GET', undefined, (parts) => {
      assert.equal(readExport(parts).digest, digest);
    });
    await measure(`seed replacement ${i}`, 'seed', 'POST', seedPath);
    await measure(`reset ${i}`, 'reset', 'POST');
    if (i < cycles) await measure(`restore ${i}`, 'snapshot', 'POST', snapshotPath);
  }
} finally {
  Store.prototype.reset = reset;
  rmSync(dir, { recursive: true, force: true });
}
