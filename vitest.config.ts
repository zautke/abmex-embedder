import { defineConfig } from 'vitest/config';

// React tests opt into the DOM with a `// @vitest-environment jsdom` docblock.
// @abmex/ui-v2 is linked from a checkout that carries its own React copy:
// dedupe React, and inline react-aria/react-stately so they resolve the same copy.
export default defineConfig({
  resolve: { dedupe: ['react', 'react-dom'] },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    server: { deps: { inline: [/react-aria/, /react-stately/, /@react-aria/, /@react-stately/] } },
  },
});
