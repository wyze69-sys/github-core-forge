// Deterministic failure replay bundles (.forge): a hand-built POSIX ustar
// TAR container with zero dependencies, deterministic gzip compression, and
// SHA-256 integrity digests. Credentials and Authorization headers are never
// stored in bundles; bundles DO contain repository data and issue/PR text.

import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  isRecord,
  type ForgeEvent,
  type RecordedOperation,
  type ScenarioBundleEntry,
  type TraceEntry,
} from './store.ts';
import { parseTaskFile, type TaskSpec } from './verify.ts';

export const BUNDLE_FORMAT_VERSION = 1;
export const PRIVACY_WARNING = 'warning: replay bundles contain repository data, commits, and issue/PR text — treat as private';

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Deterministic RFC 1952 gzip: zero header flags/mtime, unknown OS byte (0xff). */
export function gzipDeterministic(buf: Buffer): Buffer {
  const gz = gzipSync(buf, { level: 9 });
  gz[3] = 0; // no FNAME / FEXTRA / FCOMMENT / FHCRC
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0; // zero MTIME
  gz[9] = 0xff; // RFC 1952 unknown OS (platform-independent)
  return gz;
}

export function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

export interface TarEntry {
  name: string;
  data: Buffer;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  const oct = value.toString(8).padStart(length - 1, '0');
  header.write(`${oct}\0`, offset, length, 'ascii');
}

/** Build a deterministic POSIX ustar TAR archive (sorted names, zero uid/gid/mtime). */
export function writeTar(entries: TarEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => cmpStr(a.name, b.name));
  const chunks: Buffer[] = [];
  for (const entry of sorted) {
    const nameBytes = Buffer.byteLength(entry.name, 'utf8');
    if (nameBytes === 0 || nameBytes > 100) {
      throw new Error(`tar entry name must be 1..100 bytes: "${entry.name}"`);
    }
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii'); // mode
    header.write('0000000\0', 108, 8, 'ascii'); // uid
    header.write('0000000\0', 116, 8, 'ascii'); // gid
    writeOctal(header, 124, 12, entry.data.length); // size
    header.write('00000000000\0', 136, 12, 'ascii'); // mtime = 0
    header.fill(0x20, 148, 156); // chksum placeholder (spaces)
    header[156] = 0x30; // typeflag '0' (regular file)
    header.write('ustar\0', 257, 6, 'ascii'); // POSIX ustar magic
    header.write('00', 263, 2, 'ascii'); // ustar version

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    chunks.push(header);
    chunks.push(entry.data);
    const pad = (512 - (entry.data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // two 512-byte EOF blocks
  return Buffer.concat(chunks);
}

/** True when buffer starts with a valid POSIX ustar header magic. */
export function isTarBuffer(buf: Buffer): boolean {
  return buf.length >= 512 && buf.subarray(257, 263).toString('ascii') === 'ustar\0';
}

/** Strictly parse a POSIX ustar TAR archive into a name -> Buffer map. */
export function readTar(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 1024 || buf.length % 512 !== 0) {
    throw new Error('invalid tar archive: bad length');
  }
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const magic = header.subarray(257, 263).toString('ascii');
    if (magic !== 'ustar\0') {
      throw new Error(`invalid tar header magic at offset ${offset}`);
    }
    const storedChksumRaw = header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim();
    const storedChksum = parseInt(storedChksumRaw, 8);
    if (!Number.isFinite(storedChksum)) {
      throw new Error(`invalid tar checksum at offset ${offset}`);
    }
    let computed = 0;
    for (let i = 0; i < 512; i += 1) {
      computed += (i >= 148 && i < 156) ? 0x20 : (header[i] ?? 0);
    }
    if (computed !== storedChksum) {
      throw new Error(`tar checksum mismatch at offset ${offset}`);
    }

    const nameRaw = header.subarray(0, 100);
    const nul = nameRaw.indexOf(0);
    const name = nameRaw.subarray(0, nul >= 0 ? nul : 100).toString('utf8');
    const sizeRaw = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeRaw === '' ? 0 : parseInt(sizeRaw, 8);
    if (!Number.isInteger(size) || size < 0) {
      throw new Error(`invalid tar entry size for "${name}"`);
    }
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      throw new Error(`truncated tar entry "${name}"`);
    }
    files.set(name, Buffer.from(buf.subarray(dataStart, dataEnd)));
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

export interface BundleManifest {
  format_version: 1;
  container: 'ustar';
  forge_version: string;
  created_at: string;
  operations_count: number;
  events_count: number;
  has_assertions: boolean;
}

export interface FinalStateDigest {
  algorithm: 'sha256';
  snapshot_sha256: string;
  events_count: number;
  trace_count: number;
  assertions_ok: boolean | null;
  assertions_digest: string | null;
}

export interface ForgeBundle {
  manifest: BundleManifest;
  initialSnapshotJson: string;
  operations: RecordedOperation[];
  scenarios: ScenarioBundleEntry[];
  assertions: TaskSpec | null;
  expectedEvents: ForgeEvent[];
  finalStateDigest: FinalStateDigest;
}

function toJsonl(items: unknown[]): string {
  if (items.length === 0) return '';
  return `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
}

function parseJsonl<T>(text: string, label: string): T[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  const out: T[] = [];
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    try {
      out.push(JSON.parse(line) as T);
    } catch (err) {
      throw new Error(`invalid JSONL in ${label} line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** Serialize a ForgeBundle into a deterministic POSIX ustar `.forge` buffer. */
export function buildBundleTar(bundle: ForgeBundle): Buffer {
  const entries: TarEntry[] = [
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(bundle.manifest, null, 2)}\n`, 'utf8') },
    { name: 'initial-snapshot.json.gz', data: gzipDeterministic(Buffer.from(bundle.initialSnapshotJson, 'utf8')) },
    { name: 'operations.jsonl', data: Buffer.from(toJsonl(bundle.operations), 'utf8') },
    { name: 'scenario.json', data: Buffer.from(`${JSON.stringify({ triggers: bundle.scenarios }, null, 2)}\n`, 'utf8') },
    { name: 'expected-events.jsonl', data: Buffer.from(toJsonl(bundle.expectedEvents), 'utf8') },
    { name: 'final-state-digest.json', data: Buffer.from(`${JSON.stringify(bundle.finalStateDigest, null, 2)}\n`, 'utf8') },
  ];
  if (bundle.assertions !== null) {
    entries.push({
      name: 'assertions.json',
      data: Buffer.from(`${JSON.stringify(bundle.assertions, null, 2)}\n`, 'utf8'),
    });
  }
  return writeTar(entries);
}

/** Strictly parse and validate a `.forge` bundle buffer. */
export function parseBundleTar(buf: Buffer): ForgeBundle {
  const files = readTar(buf);
  const need = (name: string): Buffer => {
    const data = files.get(name);
    if (data === undefined) throw new Error(`missing required bundle entry: ${name}`);
    return data;
  };

  const manifestRaw: unknown = JSON.parse(need('manifest.json').toString('utf8'));
  if (!isRecord(manifestRaw) || manifestRaw.format_version !== BUNDLE_FORMAT_VERSION) {
    throw new Error(`unsupported bundle format_version (expected ${BUNDLE_FORMAT_VERSION})`);
  }
  if (manifestRaw.container !== 'ustar') {
    throw new Error(`unsupported bundle container: ${String(manifestRaw.container)}`);
  }
  if (typeof manifestRaw.forge_version !== 'string' || typeof manifestRaw.created_at !== 'string') {
    throw new Error('invalid bundle manifest metadata');
  }
  const manifest: BundleManifest = {
    format_version: BUNDLE_FORMAT_VERSION,
    container: 'ustar',
    forge_version: manifestRaw.forge_version,
    created_at: manifestRaw.created_at,
    operations_count: Number(manifestRaw.operations_count ?? 0),
    events_count: Number(manifestRaw.events_count ?? 0),
    has_assertions: manifestRaw.has_assertions === true,
  };

  const snapGz = need('initial-snapshot.json.gz');
  const initialSnapshotJson = (isGzipBuffer(snapGz) ? gunzipSync(snapGz) : snapGz).toString('utf8');
  JSON.parse(initialSnapshotJson); // verify valid JSON

  const operations = parseJsonl<RecordedOperation>(need('operations.jsonl').toString('utf8'), 'operations.jsonl');
  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i];
    if (!isRecord(op) || typeof op.seq !== 'number' || typeof op.kind !== 'string' || !isRecord(op.input) || !isRecord(op.expected)) {
      throw new Error(`invalid operation entry at operations.jsonl line ${i + 1}`);
    }
  }

  const scenRaw: unknown = JSON.parse(need('scenario.json').toString('utf8'));
  if (!isRecord(scenRaw) || !Array.isArray(scenRaw.triggers)) {
    throw new Error('invalid scenario.json: expected { triggers: [] }');
  }
  const scenarios = scenRaw.triggers as ScenarioBundleEntry[];

  const expectedEvents = parseJsonl<ForgeEvent>(need('expected-events.jsonl').toString('utf8'), 'expected-events.jsonl');

  const digestRaw: unknown = JSON.parse(need('final-state-digest.json').toString('utf8'));
  if (!isRecord(digestRaw) || digestRaw.algorithm !== 'sha256' || typeof digestRaw.snapshot_sha256 !== 'string') {
    throw new Error('invalid final-state-digest.json');
  }
  const finalStateDigest: FinalStateDigest = {
    algorithm: 'sha256',
    snapshot_sha256: digestRaw.snapshot_sha256,
    events_count: Number(digestRaw.events_count ?? 0),
    trace_count: Number(digestRaw.trace_count ?? 0),
    assertions_ok: typeof digestRaw.assertions_ok === 'boolean' ? digestRaw.assertions_ok : null,
    assertions_digest: typeof digestRaw.assertions_digest === 'string' ? digestRaw.assertions_digest : null,
  };

  let assertions: TaskSpec | null = null;
  const assertionsBuf = files.get('assertions.json');
  if (assertionsBuf !== undefined) {
    assertions = parseTaskFile(JSON.parse(assertionsBuf.toString('utf8')));
  }

  return {
    manifest,
    initialSnapshotJson,
    operations,
    scenarios,
    assertions,
    expectedEvents,
    finalStateDigest,
  };
}

export type { TraceEntry };
