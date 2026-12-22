// Zero-dependency build script for npm packaging: strips TypeScript types with
// Node's built-in `stripTypeScriptTypes` and rewrites relative `.ts` module
// specifiers to `.js` so the published package runs under `node_modules/`.

import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const EXAMPLES_DIR = path.join(ROOT, 'examples');
const DIST_DIR = path.join(ROOT, 'dist');
const DIST_EXAMPLES_DIR = path.join(DIST_DIR, 'examples');

function rewriteSpecifiers(code, fromSrc) {
  const rewrite = (_match, prefix, spec, suffix) => {
    const mapped = fromSrc && spec.startsWith('../examples/')
      ? `./examples/${spec.slice('../examples/'.length)}`
      : spec;
    return `${prefix}${mapped}.js${suffix}`;
  };
  return code
    .replace(/(\bfrom\s+['"])(\.\.?\/[^'"]+)\.ts(['"])/g, rewrite)
    .replace(/(\bimport\s+['"])(\.\.?\/[^'"]+)\.ts(['"])/g, rewrite)
    .replace(/(\bimport\s*\(\s*['"])(\.\.?\/[^'"]+)\.ts(['"]\s*\))/g, rewrite);
}

function compileDir(inputDir, outputDir, fromSrc) {
  const files = fs.readdirSync(inputDir)
    .filter((name) => name.endsWith('.ts'))
    .sort();
  for (const name of files) {
    const srcPath = path.join(inputDir, name);
    const outPath = path.join(outputDir, `${name.slice(0, -3)}.js`);
    const raw = fs.readFileSync(srcPath, 'utf8');
    const stripped = stripTypeScriptTypes(raw, { mode: 'strip', sourceUrl: srcPath });
    const rewritten = rewriteSpecifiers(stripped, fromSrc);
    fs.writeFileSync(outPath, rewritten, 'utf8');
  }
  return files.length;
}

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_EXAMPLES_DIR, { recursive: true });

const srcCount = compileDir(SRC_DIR, DIST_DIR, true);
const examplesCount = compileDir(EXAMPLES_DIR, DIST_EXAMPLES_DIR, false);
fs.copyFileSync(path.join(EXAMPLES_DIR, 'minimal-agent.mjs'), path.join(DIST_EXAMPLES_DIR, 'minimal-agent.mjs'));

process.stdout.write(`built ${srcCount} src and ${examplesCount} example module(s) (copied minimal-agent.mjs) into dist/\n`);
