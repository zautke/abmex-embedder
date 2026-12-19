import { defineConfig } from 'tsup';

// `clean` is off: the build script empties dist first, because these two configs build in parallel.
const shared = {
  clean: false,
  sourcemap: true,
  dts: false, // declarations come from tsc (tsconfig.build.json): tsup 9 dts fails under TypeScript 7
  external: ['pg', 'react', 'react-dom', 'react/jsx-runtime', /^@abmex\/ui-v2/],
};

export default defineConfig([
  {
    ...shared,
    entry: { index: 'src/index.ts', 'postgres/index': 'src/postgres/index.ts', 'eval/index': 'src/eval/index.ts' },
    format: ['esm', 'cjs'],
  },
  {
    // ESM only: @abmex/ui-v2 ships no `require` condition, so a CommonJS build of ./react could never load.
    ...shared,
    entry: { 'react/index': 'src/react/index.ts' },
    format: ['esm'],
  },
]);
