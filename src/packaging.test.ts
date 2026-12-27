import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = join(__dirname, '..', 'scripts', 'finish-dts.mjs');
const run = (dir: string) => execFileSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8' });

describe('scripts/finish-dts.mjs', () => {
  it('gives .d.ts files explicit .js specifiers and writes .d.cts twins with .cjs specifiers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dts-'));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'types.d.ts'), 'export type A = 1;\n');
    writeFileSync(join(dir, 'sub', 'index.d.ts'), "import type { A } from '../types';\nexport type B = A;\n");
    writeFileSync(join(dir, 'index.d.ts'), "export * from './types';\nexport { B } from './sub';\nexport type C = import('./types').A;\n");
    run(dir);
    expect(readFileSync(join(dir, 'index.d.ts'), 'utf8')).toBe("export * from './types.js';\nexport { B } from './sub/index.js';\nexport type C = import('./types.js').A;\n");
    expect(readFileSync(join(dir, 'index.d.cts'), 'utf8')).toBe("export * from './types.cjs';\nexport { B } from './sub/index.cjs';\nexport type C = import('./types.cjs').A;\n");
    expect(readFileSync(join(dir, 'sub', 'index.d.cts'), 'utf8')).toContain("from '../types.cjs'");
  });

  it('is safe to run twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dts-'));
    writeFileSync(join(dir, 'a.d.ts'), 'export type A = 1;\n');
    writeFileSync(join(dir, 'index.d.ts'), "export * from './a';\n");
    run(dir);
    const once = readFileSync(join(dir, 'index.d.ts'), 'utf8');
    run(dir);
    expect(readFileSync(join(dir, 'index.d.ts'), 'utf8')).toBe(once);
  });

  it('fails loudly on a specifier it cannot resolve', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dts-'));
    writeFileSync(join(dir, 'index.d.ts'), "export * from './missing';\n");
    expect(() => run(dir)).toThrow(/cannot resolve \.\/missing/);
  });
});

describe('package.json', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
    exports: Record<string, unknown>;
    dependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
    peerDependenciesMeta: Record<string, { optional?: boolean }>;
    files: string[];
  };

  it('ships only dist, README and LICENSE', () => expect(pkg.files).toEqual(['dist', 'README.md', 'LICENSE']));

  it('no dependency or peer dependency is a local path', () => {
    for (const range of [...Object.values(pkg.dependencies), ...Object.values(pkg.peerDependencies)]) expect(range).not.toMatch(/^(link|file|workspace|portal):/);
  });

  it('every peer dependency is optional, so the root entry installs with none of them', () => {
    for (const name of Object.keys(pkg.peerDependencies)) expect(pkg.peerDependenciesMeta[name]?.optional, name).toBe(true);
  });

  it('./react is ESM-only (its UI kit has no require condition) and the other entries carry CommonJS types', () => {
    expect(pkg.exports['./react']).not.toHaveProperty('require');
    for (const entry of ['.', './postgres', './eval']) {
      expect(pkg.exports[entry], entry).toMatchObject({ require: { types: expect.stringMatching(/\.d\.cts$/), default: expect.stringMatching(/\.cjs$/) } });
    }
  });

  it('js-tiktoken is a runtime dependency, not bundled', () => {
    expect(pkg.dependencies['js-tiktoken']).toBeTruthy();
  });
});

describe('import graphs', () => {
  /** Bare (package) specifiers a module and everything it imports at runtime pull in. `import type` is erased and not followed. */
  function runtimePackages(entry: string): Set<string> {
    const found = new Set<string>();
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1]!;
        if (spec.startsWith('.')) {
          const base = join(file, '..', spec);
          const target = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find((f) => existsSync(f));
          if (target) visit(target);
        } else found.add(spec);
      }
    };
    visit(entry);
    return found;
  }
  const src = join(__dirname);

  it('the root entry pulls in js-tiktoken and nothing else: no React, no UI kit, no pg', () => {
    expect([...runtimePackages(join(src, 'index.ts'))]).toEqual(['js-tiktoken']);
  });

  it('./eval needs no package at all, and ./postgres needs none at runtime (pg is a type import)', () => {
    expect([...runtimePackages(join(src, 'eval', 'index.ts'))]).toEqual([]);
    expect([...runtimePackages(join(src, 'postgres', 'index.ts'))]).toEqual([]);
  });

  it('./react needs React and the UI kit and nothing else', () => {
    expect([...runtimePackages(join(src, 'react', 'index.ts'))].sort()).toEqual(['@abmex/ui-v2', 'react']);
  });
});
