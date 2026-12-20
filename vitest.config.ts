import { defineConfig } from 'vitest/config';

// React tests opt into the DOM with a `// @vitest-environment jsdom` docblock.
export default defineConfig({
  test: { include: ['src/**/*.test.ts', 'src/**/*.test.tsx'] },
});
