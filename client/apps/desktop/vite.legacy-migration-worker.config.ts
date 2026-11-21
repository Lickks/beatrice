import { defineConfig } from 'vite';

// The migration worker uses Drizzle for its compound SQLite writes.
// Bundle that adapter together with its core; only the native SQLite driver
// is loaded separately using the module path supplied by the main process.
export default defineConfig({
  resolve: {
    conditions: ['node'],
    mainFields: ['module', 'jsnext:main', 'jsnext'],
  },
  build: {
    rollupOptions: { external: ['better-sqlite3'] },
  },
});
