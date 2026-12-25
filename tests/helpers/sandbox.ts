import { afterAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { paths, userHome } from '../../src/config.js';

/**
 * Per-test sandbox: a fresh HOME and GRUG_HOME in a temp folder, a bare PATH, and none of the
 * developer's own settings leaking in. Call once at the top of a test file; `dir()` is the temp HOME.
 * Tests must never reach the real ~/.claude or ~/.grug, so this throws if isolation fails.
 */
export function useSandbox(prefix = 'grug-test-'): { dir: () => string } {
  const original = {
    HOME: process.env.HOME,
    GRUG_HOME: process.env.GRUG_HOME,
    PATH: process.env.PATH,
    BASE: process.env.ANTHROPIC_BASE_URL,
    MANAGED: process.env.GRUG_MANAGED_SETTINGS
  };
  let tmp = '';

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    process.env.HOME = tmp;
    process.env.GRUG_HOME = path.join(tmp, '.grug');
    process.env.PATH = '/usr/bin:/bin'; // keep the real `claude` CLI out of reach
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.GRUG_SET;
    delete process.env.GRUG_NO_APP_DETECT;
    delete process.env.CODEX_HOME; // never the developer's real Codex config
    delete process.env.GRUG_DISABLE; // set by grug's own verify gate when it runs this suite
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL; // the developer's own routing must not leak in
    delete process.env.CLAUDE_CODE_ENTRYPOINT; // 'cli' (terminal claude) hides app-only notices
    process.env.GRUG_MANAGED_SETTINGS = path.join(tmp, 'managed-settings.json'); // never the machine's real managed file
    if (userHome() !== tmp || !paths.home().startsWith(tmp)) throw new Error('test HOME isolation failed');
  });

  afterAll(() => {
    process.env.HOME = original.HOME;
    process.env.PATH = original.PATH;
    if (original.GRUG_HOME === undefined) delete process.env.GRUG_HOME;
    else process.env.GRUG_HOME = original.GRUG_HOME;
    if (original.BASE !== undefined) process.env.ANTHROPIC_BASE_URL = original.BASE;
    if (original.MANAGED === undefined) delete process.env.GRUG_MANAGED_SETTINGS;
    else process.env.GRUG_MANAGED_SETTINGS = original.MANAGED;
  });

  return { dir: () => tmp };
}
