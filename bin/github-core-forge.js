#!/usr/bin/env node
import fs from 'node:fs';

const srcEntry = new URL('../src/cli.ts', import.meta.url);
const distEntry = new URL('../dist/cli.js', import.meta.url);
const useSrc = fs.existsSync(srcEntry) && !import.meta.url.includes('/node_modules/');
await import(useSrc ? srcEntry.href : distEntry.href);
