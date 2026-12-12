import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'postgres/index': 'src/postgres/index.ts',
    'react/index': 'src/react/index.ts',
    'eval/index': 'src/eval/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  external: ['pg', 'react', 'react-dom', 'react/jsx-runtime', /^@abmex\/ui-v2/],
});
