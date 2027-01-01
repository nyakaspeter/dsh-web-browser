import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { endpoint } from './cdp.js';
import { stateDirectory, userDataDirectory } from './desktop.js';

const DEVTOOLS_FILE = 'DevToolsActivePort';

// The helper and Chromium use the same two-line format in separate directories.
// A stale file or a different process on that port fails the browser-path check.
export function parseActivePort(text) {
  const [portLine, browserPath] = String(text).trim().split(/\r?\n/);
  const port = Number(portLine);
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^\/devtools\/browser\/[\w-]+$/.test(browserPath ?? '')
  )
    return null;
  return { port, browserPath };
}

export async function browserPathAt(port, request = fetch) {
  const base = endpoint(`http://127.0.0.1:${port}`);
  try {
    const response = await request(`${base}/json/version`, {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    });
    if (!response.ok) return null;
    const version = await response.json();
    const socket = new URL(version.webSocketDebuggerUrl);
    if (socket.origin !== `ws://127.0.0.1:${port}`) return null;
    return parseActivePort(port + '\n' + socket.pathname)?.browserPath ?? null;
  } catch {
    return null;
  }
}

export async function discoverEndpoint({
  directory = userDataDirectory(),
  stateDir = stateDirectory(),
  read = readFile,
  request = fetch,
} = {}) {
  // Keep supporting DSH sessions already running with Chromium's port file.
  for (const dir of [stateDir, directory]) {
    try {
      const active = parseActivePort(
        await read(join(dir, DEVTOOLS_FILE), 'utf8'),
      );
      if (
        active &&
        (await browserPathAt(active.port, request)) === active.browserPath
      )
        return endpoint(`http://127.0.0.1:${active.port}`);
    } catch {}
  }
  return null;
}

// Avoid rereading the file on every tool call while still noticing restarts.
export class EndpointCache {
  constructor(discover = discoverEndpoint, ttlMs = 5000) {
    this.discover = discover;
    this.ttlMs = ttlMs;
    this.value = null;
    this.expires = 0;
  }
  async get() {
    if (this.value && Date.now() < this.expires) return this.value;
    this.value = await this.discover();
    this.expires = Date.now() + this.ttlMs;
    return this.value;
  }
  invalidate() {
    this.value = null;
    this.expires = 0;
  }
}
