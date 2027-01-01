import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access, readFile, readdir, readlink, rename } from 'node:fs/promises';
import { dirname, join, win32, posix } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
export const RESTART_FLAG = '--dsh-sidebar-restarted';
export const QUIT_TIMEOUT_MS = 60_000;

const exec = promisify(execFile);
const powershell = (script, timeout = 10000) =>
  exec(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout },
  );

export function installation(
  binary,
  platform = process.platform,
  env = process.env,
) {
  const path = platform === 'win32' ? win32 : posix;
  const mac = platform === 'darwin';
  const resources = mac
    ? path.join(path.dirname(binary), '../Resources')
    : path.join(path.dirname(binary), 'resources');
  return {
    binary,
    app: mac ? path.resolve(binary, '../../..') : binary,
    launcher: platform === 'linux' && env.APPIMAGE ? env.APPIMAGE : binary,
    resources,
    nodes:
      platform === 'win32'
        ? [
            path.join(
              resources,
              'runtime/primary-runtime/dependencies/node/node.exe',
            ),
            path.join(
              resources,
              'runtime/primary-runtime/dependencies/node/bin/node.exe',
            ),
          ]
        : [
            path.join(
              resources,
              'runtime/primary-runtime/dependencies/node/bin/node',
            ),
          ],
  };
}

export function stateDirectory(
  platform = process.platform,
  env = process.env,
  home = homedir(),
) {
  const path = platform === 'win32' ? win32 : posix;
  const base =
    platform === 'darwin'
      ? path.join(home, 'Library/Application Support')
      : platform === 'win32'
        ? env.LOCALAPPDATA || path.join(home, 'AppData/Local')
        : env.XDG_STATE_HOME || path.join(home, '.local/state');
  return path.join(base, 'dsh-web-browser');
}

// The plugin was called dsh-sidebar-browser-control before 0.11.0: keep its
// downloads by moving the old state directory once, if nothing is there yet.
export async function migrateStateDirectory(directory = stateDirectory()) {
  const legacy = join(dirname(directory), 'dsh-sidebar-browser-control');
  try {
    await access(directory);
    return false;
  } catch {}
  try {
    await rename(legacy, directory);
    return true;
  } catch {
    return false;
  }
}

// Electron's default userData directory for the "@deepseek-ai/dsh-desktop" app name.
// Chromium writes DevToolsActivePort here for automatic port selection.
export function userDataDirectory(
  platform = process.platform,
  env = process.env,
  home = homedir(),
) {
  const path = platform === 'win32' ? win32 : posix;
  const base =
    platform === 'darwin'
      ? path.join(home, 'Library/Application Support')
      : platform === 'win32'
        ? env.APPDATA || path.join(home, 'AppData/Roaming')
        : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, '@deepseek-ai', 'dsh-desktop');
}

export function processIdentity(record) {
  return {
    ...record,
    key: createHash('sha256')
      .update(`${record.pid}:${record.started}`)
      .digest('hex'),
    restarted: record.command
      .split(/\s+/)
      .some(
        (arg) => arg === RESTART_FLAG || arg.startsWith(RESTART_FLAG + '='),
      ),
  };
}

export async function inspectProcess(pid, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error('Invalid desktop PID');
  if (platform === 'win32') {
    const { stdout } = await powershell(
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { @{pid=[int]$p.ProcessId; parent=[int]$p.ParentProcessId; started=$p.CreationDate.ToUniversalTime().ToString('o'); binary=$p.ExecutablePath; command=$p.CommandLine} | ConvertTo-Json -Compress }`,
    );
    return stdout.trim() ? processIdentity(JSON.parse(stdout)) : null;
  }
  if (platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return processIdentity({
        pid,
        parent: Number(fields[1]),
        started: `${(await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()}:${fields[19]}`,
        binary: await readlink(`/proc/${pid}/exe`),
        command: (await readFile(`/proc/${pid}/cmdline`, 'utf8'))
          .replaceAll('\0', ' ')
          .trim(),
      });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
  }
  if (platform !== 'darwin') throw new Error('Unsupported desktop platform');
  let stdout;
  try {
    ({ stdout } = await exec(
      '/bin/ps',
      ['-p', String(pid), '-o', 'ppid=,lstart=,command='],
      { timeout: 5000 },
    ));
  } catch (error) {
    if (error.code === 1) return null;
    throw error;
  }
  const match = stdout.match(/^\s*(\d+)\s+(.{24})\s+(.+)$/m);
  if (!match) return null;
  const { stdout: executable } = await exec(
    '/bin/ps',
    ['-p', String(pid), '-o', 'comm='],
    { timeout: 5000 },
  );
  return processIdentity({
    pid,
    parent: Number(match[1]),
    started: match[2],
    command: match[3],
    binary: executable.trim(),
  });
}

// Windows also runs local subprocesses under DeepSeek Harness.exe. Their
// runner can outlive the window, but cannot take over a desktop launch.
function isHelper(command) {
  return /--type=|--expose-internals|auto-restart\.mjs|[\\/]dsh-subprocess-local[\\/]lib[\\/]runner\.js(?=["\s]|$)/i.test(
    command,
  );
}

export async function discoverDesktop({
  pid = process.ppid,
  platform = process.platform,
  env = process.env,
  inspect = inspectProcess,
  exists = access,
} = {}) {
  for (let depth = 0; pid > 1 && depth < 12; depth++) {
    const record = await inspect(pid, platform);
    if (!record) break;
    if (
      record.binary &&
      /(?:deepseek[ -]?harness|dsh)(?:\.exe)?$/i.test(record.binary) &&
      !isHelper(record.command)
    ) {
      const paths = installation(record.binary, platform, env);
      await exists(paths.resources);
      for (const node of paths.nodes) {
        try {
          await exists(node);
          return {
            ...paths,
            pid: record.pid,
            key: record.key,
            restarted: record.restarted,
            node,
            platform,
          };
        } catch {}
      }
      throw new Error('DSH bundled Node runtime was not found.');
    }
    pid = record.parent;
  }
  throw new Error('Could not identify the parent DSH desktop installation.');
}

// Electron's POSIX shutdown handler posts Browser::Quit to the UI thread.
// Without a handler SIGTERM would terminate the process directly. Only send
// it once, since Electron resets the handler after the first request.
export async function requestLinuxQuit(
  desktop,
  { read = readFile, inspect = inspectProcess, signal = process.kill } = {},
) {
  const { pid, key, binary } = desktop;
  if (!Number.isSafeInteger(pid) || pid <= 1 || !key || !binary)
    throw new Error('Invalid desktop identity');
  const status = await read(`/proc/${pid}/status`, 'utf8').catch(() => '');
  const caught = /^SigCgt:\s*([0-9a-f]+)$/im.exec(status)?.[1];
  // Linux SIGTERM is signal 15, represented by bit 14 in SigCgt.
  if (!caught || !(BigInt('0x' + caught) & (1n << 14n))) return;
  const current = await inspect(pid, 'linux');
  if (!current) return;
  if (current.key !== key || current.binary !== binary)
    throw new Error('Desktop process identity changed; restart skipped.');
  try {
    signal(pid, 'SIGTERM');
  } catch (error) {
    // Already exiting or unable to signal: let waitForExit handle normal Quit.
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}

export async function requestQuit(
  desktop,
  run = desktop.platform === 'darwin' ? exec : powershell,
) {
  if (desktop.platform === 'darwin') {
    try {
      await run(
        '/usr/bin/osascript',
        [
          '-e',
          'on run argv',
          '-e',
          'tell application (item 1 of argv) to quit',
          '-e',
          'end run',
          desktop.app,
        ],
        { timeout: 15000 },
      );
    } catch {
      // Keep waiting for manual Quit if AppleScript fails.
    }
  } else if (desktop.platform === 'win32') {
    if (!Number.isSafeInteger(desktop.pid) || desktop.pid <= 0)
      throw new Error('Invalid desktop PID');
    try {
      const script = await readFile(
        new URL('./windows-quit.ps1', import.meta.url),
        'utf8',
      );
      await run(`$desktopId = ${desktop.pid}\n${script}`, 20000);
    } catch {
      // Keep waiting for manual Quit if UI Automation fails.
    }
  } else if (desktop.platform === 'linux') {
    await requestLinuxQuit(desktop);
  }
}

// An explicit port is briefly unreserved between selection and launch.
// Check the actual listener before trusting its browser socket identifier.
export async function ownsListener(pid, port, platform = process.platform) {
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return false;
  if (platform === 'win32') {
    const { stdout } = await powershell(
      `Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${port} -State Listen -OwningProcess ${pid} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`,
    );
    return Number(stdout.trim()) === pid;
  }
  if (platform === 'darwin') {
    const { stdout } = await exec(
      '/usr/sbin/lsof',
      [
        '-nP',
        '-a',
        '-p',
        String(pid),
        '-iTCP@127.0.0.1:' + port,
        '-sTCP:LISTEN',
        '-Fp',
      ],
      { timeout: 5000 },
    );
    return stdout.trim() === 'p' + pid;
  }
  const address =
    '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  const table = await readFile(`/proc/${pid}/net/tcp`, 'utf8');
  const row = table
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find((fields) => fields[1] === address && fields[3] === '0A');
  if (!row) return false;
  const directory = `/proc/${pid}/fd`;
  for (const fd of await readdir(directory)) {
    const link = await readlink(join(directory, fd)).catch(() => null);
    if (link === `socket:[${row[9]}]`) return true;
  }
  return false;
}

export async function launchDesktop(desktop, flags) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (desktop.platform === 'darwin') {
    await exec('/usr/bin/open', ['-a', desktop.app, '--args', ...flags], {
      env,
    });
    return;
  }
  // AppImage's mounted executable disappears on exit; launch the original file.
  if (desktop.launcher !== desktop.binary) {
    for (const key of ['APPIMAGE', 'APPDIR', 'OWD']) delete env[key];
  }
  const child = spawn(desktop.launcher, flags, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env,
    cwd: homedir(),
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

// Injectable clock and inspector keep restart refusal/PID-reuse tests deterministic.
export async function waitForExit(
  original,
  {
    inspect = inspectProcess,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeout = QUIT_TIMEOUT_MS,
  } = {},
) {
  const deadline = now() + timeout;
  while (now() < deadline) {
    const current = await inspect(original.pid);
    if (!current) return;
    if (current.key !== original.key)
      throw new Error('Desktop process identity changed; restart skipped.');
    await sleep(500);
  }
  const error = new Error(
    `DSH did not quit within ${timeout / 1000} seconds; restart cancelled without forcing shutdown. The next browser call can request another restart.`,
  );
  error.code = 'DSH_QUIT_TIMEOUT';
  throw error;
}

// A DSH main process: same executable (by name, since AppImage mount paths
// change per launch), excluding Chromium helpers, the Node host and this helper.
export function isDesktopCommand(command, binary, platform = process.platform) {
  if (isHelper(command)) return false;
  const text = command.replace(/^"/, '');
  if (platform === 'linux') {
    const program = text.split(' ')[0];
    return posix.basename(program) === posix.basename(binary);
  }
  const fold = (v) => (platform === 'win32' ? v.toLowerCase() : v);
  return (
    fold(text).startsWith(fold(binary)) &&
    /^(?:"|\s|$)/.test(text.slice(binary.length))
  );
}

export async function listDesktops(desktop, platform = process.platform) {
  let rows;
  if (platform === 'win32') {
    const name = win32.basename(desktop.binary).replace(/'/g, "''");
    const { stdout } = await powershell(
      `@(Get-CimInstance Win32_Process -Filter "Name = '${name}'" | ForEach-Object { @{pid=[int]$_.ProcessId; started=$_.CreationDate.ToUniversalTime().ToString('o'); command=[string]$_.CommandLine} }) | ConvertTo-Json -Compress`,
    );
    rows = stdout.trim() ? [JSON.parse(stdout)].flat() : [];
  } else {
    const ps = platform === 'darwin' ? '/bin/ps' : 'ps';
    const { stdout } = await exec(ps, ['-e', '-o', 'pid=,lstart=,command='], {
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
    rows = stdout
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(.{24})\s+(.+)$/.exec(line))
      .filter(Boolean)
      .map(([, pid, started, command]) => ({
        pid: Number(pid),
        started,
        command,
      }));
  }
  return rows
    .filter(
      (r) =>
        r.pid !== process.pid &&
        isDesktopCommand(r.command ?? '', desktop.binary, platform),
    )
    .map((r) => processIdentity({ ...r, binary: desktop.binary }));
}
