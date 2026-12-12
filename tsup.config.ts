import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'postgres/index': 'src/postgres/index.ts',
    'react/index': 'src/react/index.ts',
    'eval/index': 'src/eval/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: false, // declarations come from tsc (tsconfig.build.json): tsup 9 dts fails under TypeScript 7
  clean: true,
  sourcemap: true,
  external: ['pg', 'react', 'react-dom', 'react/jsx-runtime', /^@abmex\/ui-v2/],
});
