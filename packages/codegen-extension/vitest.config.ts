import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: {
    decorator: { legacy: true, emitDecoratorMetadata: true },
  },
  test: {
    globals: false,
    include: ['test/**/*.spec.ts'],
    pool: 'forks',
  },
});
