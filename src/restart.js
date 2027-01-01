import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { browserPathAt, discoverEndpoint } from './endpoint.js';
import {
  RESTART_FLAG,
  QUIT_TIMEOUT_MS,
  inspectProcess,
  launchDesktop,
  listDesktops,
  ownsListener,
  requestQuit,
  stateDirectory,
  waitForExit,
} from './desktop.js';

const quitInstructions = {
  darwin: 'Press ⌘Q in DeepSeek Harness.',
  linux: 'Press Ctrl+Q in DeepSeek Harness.',
  win32:
    'Right-click the DeepSeek Harness system tray icon and choose Quit DeepSeek Harness. Closing the window only hides it.',
};

export function restartPrompt(platform, manual) {
  const action = manual
    ? 'Ask the user to quit DSH now to enable browser debugging.'
    : 'DSH is trying to restart with debugging enabled. If it stays open, ask the user to quit now.';
  return `${action} ${quitInstructions[platform]} DSH will reopen automatically if it exits during the ${QUIT_TIMEOUT_MS / 1000}-second wait. Retry the original request after DSH reopens.`;
}

// Let the OS choose the port before launch. Chromium's port-zero launch
// mode changes browser behavior and breaks out-of-buffer YouTube seeks.
export async function chooseDebugPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export const debugFlags = (port) => [
  RESTART_FLAG,
  `--remote-debugging-port=${port}`,
  '--remote-debugging-address=127.0.0.1',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];

// Success requires a running DSH started with the restart flag whose endpoint
// still verifies after a settle period: a second launch that hands off to an
// existing instance can publish a port briefly before exiting.
export async function waitForStableEndpoint(
  desktop,
  {
    port,
    directory = stateDirectory(),
    probe = browserPathAt,
    owns = ownsListener,
    list = listDesktops,
    sleep = (ms) => delay(ms),
    attempts = 60,
    interval = 250,
    settle = 1500,
  } = {},
) {
  const owner = async () =>
    (await list(desktop)).find(
      (p) =>
        p.restarted &&
        p.command.split(/\s+/).includes(`--remote-debugging-port=${port}`),
    );
  for (let i = 0; i < attempts; i++) {
    const path = await probe(port);
    const process = path && (await owner());
    if (process) {
      await sleep(settle);
      if ((await probe(port)) !== path || (await owner())?.key !== process.key)
        return null;
      if (!(await owns(process.pid, port)) || (await probe(port)) !== path)
        return null;
      // Chromium only writes its own DevToolsActivePort in port-zero mode.
      await writeFile(
        join(directory, 'DevToolsActivePort'),
        `${port}\n${path}\n`,
        { mode: 0o600 },
      );
      return `http://127.0.0.1:${port}`;
    }
    await sleep(interval);
  }
  return null;
}

// Every manual launch leaves one claim file, and only the claim of a running
// DSH matters: remove those far older than a launch plausibly lasts.
const CLAIM_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export async function pruneClaims(claims, now = Date.now()) {
  let names;
  try {
    names = await readdir(claims);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(claims, name);
    try {
      if (now - (await stat(file)).mtimeMs > CLAIM_MAX_AGE_MS)
        await rm(file, { force: true });
    } catch {}
  }
}

// One active attempt per launch: claim it, request Quit only at startup, wait for
// the exact process to exit, and relaunch with debugging unless the user has
// already reopened DSH (that launch's own plugin then handles its restart).
export async function performRestart(
  desktop,
  {
    directory = stateDirectory(),
    discover = discoverEndpoint,
    inspect = () => inspectProcess(desktop.pid),
    list = listDesktops,
    quit = requestQuit,
    waitExit = waitForExit,
    launch = launchDesktop,
    choosePort = chooseDebugPort,
    stable = (d, port) => waitForStableEndpoint(d, { port, directory, list }),
  } = {},
) {
  await mkdir(directory, { recursive: true });
  const file = (name) => join(directory, name);
  let pending = false;
  let releaseClaim = false;
  try {
    if (await discover()) return { status: 'already-enabled' };
    const original = await inspect();
    if (!original || original.key !== desktop.key)
      throw new Error('DSH launch changed; restart skipped.');
    if (original.restarted)
      throw new Error(
        'Automatic restart already attempted for this launch, but debugging is unavailable. DSH has been left running. Quit and open DSH manually to try again.',
      );
    // Atomic per-process claim survives helper failure and plugin reloads. A new
    // manual launch has a different PID/start-time identity and can try immediately.
    const claims = file('launch-attempts');
    await mkdir(claims, { recursive: true });
    try {
      await writeFile(
        join(claims, original.key),
        JSON.stringify({ pid: original.pid, key: original.key }),
        { flag: 'wx' },
      );
    } catch (error) {
      if (error.code === 'EEXIST') return { status: 'claimed-elsewhere' };
      throw error;
    }
    await pruneClaims(claims);
    if ((await inspect())?.key !== original.key)
      throw new Error(
        'DSH launch changed before restart; automatic restart skipped.',
      );
    await writeFile(
      file('restart-pending.txt'),
      restartPrompt(desktop.platform, desktop.manual),
    );
    pending = true;
    if (!desktop.manual) await quit(desktop);
    await waitExit(original);
    if ((await list(desktop)).length) return { status: 'reopened-by-user' };
    const port = await choosePort();
    await launch(desktop, debugFlags(port));
    const base = await stable(desktop, port);
    if (!base)
      throw new Error(
        'DSH reopened but its debugging endpoint did not stay available.',
      );
    await rm(file('restart-error.txt'), { force: true });
    await writeFile(
      file('restart-success.json'),
      JSON.stringify({ time: Date.now(), endpoint: base }),
    );
    return { status: 'restarted', endpoint: base };
  } catch (error) {
    releaseClaim = pending && error.code === 'DSH_QUIT_TIMEOUT';
    await writeFile(file('restart-error.txt'), String(error.message));
    return { status: 'failed', error: error.message };
  } finally {
    if (pending) await rm(file('restart-pending.txt'), { force: true });
    // Let a later tool call try again only after this helper has stopped waiting.
    if (releaseClaim)
      await rm(join(directory, 'launch-attempts', desktop.key), {
        force: true,
      });
  }
}
