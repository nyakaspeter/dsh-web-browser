import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { discoverEndpoint } from './endpoint.js';
import { discoverDesktop, stateDirectory } from './desktop.js';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { restartPrompt } from './restart.js';

let starting;
export function ensureDesktopDebugging({ manual = false } = {}) {
  starting ??= startHelper(manual).finally(() => {
    starting = undefined;
  });
  return starting;
}

// The helper survives the host's normal quit and launches the same app with CDP.
async function startHelper(manual) {
  if (
    process.env.NODE_TEST_CONTEXT ||
    !['darwin', 'win32', 'linux'].includes(process.platform)
  )
    return;
  if (await discoverEndpoint()) return;
  try {
    const desktop = await discoverDesktop();
    if (desktop.restarted)
      return 'DSH already restarted with debugging enabled. If it remains unavailable, quit and reopen DSH manually.';
    // The helper still claims atomically in case two plugin hosts race.
    const claim = join(stateDirectory(), 'launch-attempts', desktop.key);
    if (
      await access(claim).then(
        () => true,
        () => false,
      )
    )
      return;
    const child = spawn(
      desktop.node,
      [
        fileURLToPath(new URL('../scripts/auto-restart.mjs', import.meta.url)),
        JSON.stringify({ ...desktop, manual }),
      ],
      { detached: true, stdio: 'ignore', windowsHide: true, env: process.env },
    );
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return restartPrompt(desktop.platform, manual);
  } catch (error) {
    const directory = stateDirectory();
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'restart-error.txt'), error.message);
  }
}
