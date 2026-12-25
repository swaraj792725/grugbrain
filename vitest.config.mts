import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Forks, not threads: tests change HOME and must never reach the real user config.
    pool: 'forks',
    // plugin/*/tests run under `claude plugin test`, not vitest.
    include: ['tests/**/*.test.ts'],
    // The edit guard gives a child 4 s; on a loaded machine that is a timeout, not a verdict.
    env: { GRUG_EDITGUARD_TIMEOUT_MS: '60000' },
    // Tests that spawn the CLI take seconds when other jobs run; the default 5 s then fails a correct test.
    testTimeout: 30000
  }
});
