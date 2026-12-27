#!/usr/bin/env node
// Make the declarations tsc emits (extensionless relative specifiers, one flavour) resolvable
// by every consumer: add explicit `.js` extensions to the ESM `.d.ts`, and write a `.d.cts`
// twin of every file whose relative specifiers end in `.cjs`, so require() consumers get
// CommonJS-flavoured types. Run after `tsc -p tsconfig.build.json`.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

function usage() {
  console.log('Usage: finish-dts.mjs [-d|--dir <dist directory>] [-h|--help]\n  --dir  folder holding the tsc declarations (default: dist)');
}

const { values } = parseArgs({
  options: { dir: { type: 'string', short: 'd', default: 'dist' }, help: { type: 'boolean', short: 'h' } },
  strict: true,
  allowPositionals: false,
});
if (values.help) {
  usage();
  process.exit(0);
}

const root = resolve(values.dir);
if (!existsSync(root)) {
  console.error(`finish-dts: ${root} does not exist`);
  usage();
  process.exit(1);
}

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

// from './x' | import('./x') | import type ... from '../x'
const SPEC = /(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]*|\.{1,2})\2/g;

/** './x' -> './x.js' when x.d.ts exists, './x/index.js' when x/index.d.ts exists. */
function withExt(file, spec, ext) {
  if (/\.(c|m)?js$/.test(spec)) return spec;
  const target = resolve(dirname(file), spec);
  if (existsSync(`${target}.d.ts`)) return `${spec}.${ext}`;
  if (existsSync(join(target, 'index.d.ts'))) return `${spec.replace(/\/$/, '')}/index.${ext}`;
  throw new Error(`finish-dts: ${file}: cannot resolve ${spec}`);
}

const files = walk(root).filter((f) => f.endsWith('.d.ts'));
for (const file of files) {
  const src = readFileSync(file, 'utf8');
  const make = (ext) => src.replace(SPEC, (_m, pre, q, spec) => `${pre}${q}${withExt(file, spec, ext)}${q}`);
  writeFileSync(file, make('js'));
  writeFileSync(file.replace(/\.d\.ts$/, '.d.cts'), make('cjs'));
}
console.log(`finish-dts: ${files.length} declaration files fixed, ${files.length} .d.cts written in ${root}`);
