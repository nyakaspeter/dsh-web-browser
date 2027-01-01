import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  debugFlags,
  chooseDebugPort,
  performRestart,
  restartPrompt,
  pruneClaims,
  waitForStableEndpoint,
} from '../src/restart.js';
import { SidebarController } from '../src/controller.js';
import { isDesktopCommand, requestQuit, waitForExit } from '../src/desktop.js';

const desktop = {
  platform: 'darwin',
  app: '/Applications/DeepSeek Harness.app',
  pid: 10,
  key: 'k10',
  binary: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
};
const original = { pid: 10, key: 'k10', restarted: false };
const flagged = {
  pid: 11,
  key: 'k11',
  restarted: true,
  command: 'dsh --remote-debugging-port=5000',
};
const base = 'http://127.0.0.1:5000';

async function scenario(overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-restart-'));
  const events = [];
  const result = await performRestart(desktop, {
    directory,
    discover: async () => null,
    inspect: async () => original,
    list: async () => [],
    quit: async () => events.push('quit'),
    waitExit: async () => events.push('exited'),
    launch: async (_d, flags) => events.push(['launch', flags]),
    stable: async () => base,
    choosePort: async () => 5000,
    ...overrides,
  });
  const files = await readdir(directory);
  const read = (name) => readFile(join(directory, name), 'utf8');
  return { result, events, files, read };
}

test('a normal launch is quit once and relaunched with debugging flags', async () => {
  const { result, events, files, read } = await scenario();
  assert.equal(result.status, 'restarted');
  assert.deepEqual(events, ['quit', 'exited', ['launch', debugFlags(5000)]]);
  assert.ok(debugFlags(5000).includes('--remote-debugging-port=5000'));
  assert.equal(JSON.parse(await read('restart-success.json')).endpoint, base);
  assert.ok(!files.includes('restart-pending.txt'));
});
test('macOS waits for manual Quit silently if automation fails', async () => {
  const calls = [];
  const { result, events, files } = await scenario({
    quit: (d) =>
      requestQuit(d, async (program, args) => {
        calls.push([program, args]);
        throw new Error('Permission denied');
      }),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/usr/bin/osascript');
  assert.equal(calls[0][1].at(-1), desktop.app);
  assert.deepEqual(events, ['exited', ['launch', debugFlags(5000)]]);
  assert.equal(result.status, 'restarted');
  assert.ok(!files.includes('restart-error.txt'));
});

test('macOS skips the fallback notification when AppleScript succeeds', async () => {
  const calls = [];
  await requestQuit(desktop, async (...args) => calls.push(args));
  assert.equal(calls.length, 1);
  assert.match(calls[0][1].join(' '), /to quit/);
});

test('a DSH reopened by the user while waiting is left to its own plugin', async () => {
  let afterExit = false;
  const { result, events, files } = await scenario({
    waitExit: async () => (afterExit = true),
    list: async () => (afterExit ? [{ pid: 12, restarted: false }] : []),
  });
  assert.equal(result.status, 'reopened-by-user');
  assert.ok(!events.some((e) => e[0] === 'launch'), 'no second launch');
  assert.ok(!files.includes('restart-success.json'));
  assert.ok(!files.includes('restart-error.txt'));
});
test('an endpoint that does not stay available is reported as a failure', async () => {
  const { result, files, read } = await scenario({ stable: async () => null });
  assert.equal(result.status, 'failed');
  assert.ok(!files.includes('restart-success.json'));
  assert.match(await read('restart-error.txt'), /did not stay available/);
});
test('each launch is claimed once and an already restarted launch is not retried', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-restart-'));
  const deps = {
    directory,
    discover: async () => null,
    inspect: async () => original,
    list: async () => [],
    quit: async () => {},
    waitExit: async () => {},
    launch: async () => {},
    stable: async () => base,
  };
  assert.equal((await performRestart(desktop, deps)).status, 'restarted');
  assert.equal(
    (await performRestart(desktop, deps)).status,
    'claimed-elsewhere',
  );
  const again = await performRestart(desktop, {
    ...deps,
    inspect: async () => ({ ...original, restarted: true }),
  });
  assert.equal(again.status, 'failed');
  assert.match(again.error, /already attempted/);
  const enabled = await performRestart(desktop, {
    ...deps,
    discover: async () => base,
  });
  assert.equal(enabled.status, 'already-enabled');
});
test('after timeout a browser call arms a manual wait without another Quit request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-restart-'));
  const events = [];
  let tick = 0;
  const deps = {
    directory,
    discover: async () => null,
    inspect: async () => original,
    list: async () => [],
    quit: async () => events.push('automatic quit'),
    waitExit: (record) =>
      waitForExit(record, {
        inspect: async () => original,
        now: () => tick,
        sleep: async (ms) => {
          tick += ms;
        },
      }),
    launch: async () => events.push('launch'),
    stable: async () => base,
  };
  assert.equal((await performRestart(desktop, deps)).status, 'failed');
  assert.equal(tick, 60000);
  const expired = await performRestart({ ...desktop, manual: true }, deps);
  assert.equal(expired.status, 'failed');
  assert.equal(tick, 120000);
  assert.deepEqual(events, ['automatic quit']);
  let attempt;
  const controller = new SidebarController({
    stateDir: directory,
    endpoint: { get: async () => null },
    requestRestart: async ({ manual }) => {
      attempt = performRestart(
        { ...desktop, manual },
        {
          ...deps,
          waitExit: async () => {
            const duplicate = await performRestart(
              { ...desktop, manual },
              deps,
            );
            assert.equal(duplicate.status, 'claimed-elsewhere');
            events.push('user quit');
          },
        },
      );
      return restartPrompt(desktop.platform, manual);
    },
  });
  await assert.rejects(
    controller.run({ action: 'close' }, 'idle', undefined, { cleanup: true }),
    /unavailable/,
  );
  assert.equal(attempt, undefined);
  await assert.rejects(
    controller.run({ action: 'list' }, 'chat'),
    /Ask the user to quit DSH now.*⌘Q.*60-second/,
  );
  const result = await attempt;
  assert.equal(result.status, 'restarted', result.error);
  assert.deepEqual(events, ['automatic quit', 'user quit', 'launch']);
});

test('debug port is selected before launch and limited to loopback', async () => {
  const port = await chooseDebugPort();
  assert.ok(port > 0 && port <= 65535);
  assert.ok(debugFlags(port).includes('--remote-debugging-address=127.0.0.1'));
});

test('only a stable socket belonging to the relaunched process is published', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-restart-'));
  const socket = '/devtools/browser/test';
  const check = (overrides) =>
    waitForStableEndpoint(desktop, {
      directory,
      port: 5000,
      attempts: 2,
      sleep: async () => {},
      probe: async () => socket,
      list: async () => [flagged],
      owns: async (pid, port) => pid === flagged.pid && port === 5000,
      ...overrides,
    });
  let calls = 0;
  assert.equal(
    await check({ probe: async () => (++calls === 1 ? socket : null) }),
    null,
  );
  assert.equal(await check({ list: async () => [original] }), null);
  assert.equal(
    await check({
      list: async () => [
        { ...flagged, command: 'dsh --remote-debugging-port=50001' },
      ],
    }),
    null,
  );
  assert.equal(await check({ owns: async () => false }), null);
  assert.deepEqual(await readdir(directory), []);
  assert.equal(await check({}), base);
  assert.equal(
    await readFile(join(directory, 'DevToolsActivePort'), 'utf8'),
    '5000\n' + socket + '\n',
  );
});
for (const [platform, prompt] of [
  ['win32', /system tray/],
  ['darwin', /⌘Q/],
  ['linux', /Ctrl\+Q/],
]) {
  test(
    platform + ' tool prompt survives duplicate helpers until exit',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-restart-'));
      const target = { ...desktop, platform };
      const controller = new SidebarController({ stateDir: directory });
      const deps = {
        directory,
        discover: async () => null,
        inspect: async () => original,
        quit: async () => {},
        waitExit: async () => {
          const duplicate = await performRestart(target, deps);
          assert.equal(duplicate.status, 'claimed-elsewhere');
          const error = await controller.unavailable();
          assert.match(error.message, prompt);
          assert.match(error.message, /reopen automatically/);
        },
        list: async () => [],
        launch: async () => {},
        stable: async () => base,
      };
      const result = await performRestart(target, deps);
      assert.equal(result.status, 'restarted', result.error);
      assert.ok(!(await readdir(directory)).includes('restart-pending.txt'));
    },
  );
}

test('Windows requests native Exit for the claimed desktop without a popup', async () => {
  const scripts = [];
  await requestQuit({ platform: 'win32', pid: 42 }, async (command) => {
    scripts.push(command);
  });
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /^\$desktopId = 42\n/);
  assert.match(scripts[0], /InvokePattern/);
  assert.doesNotMatch(scripts[0], /CloseMainWindow|Stop-Process|SendKeys/);
});

test('Windows falls back to tray Quit if the menu is missing or inaccessible', async () => {
  for (const fail of [false, true]) {
    const scripts = [];
    await requestQuit({ platform: 'win32', pid: 42 }, async (command) => {
      scripts.push(command);
      if (fail) throw new Error('UI unavailable');
      return { stdout: '' };
    });
    assert.equal(scripts.length, 1);
  }
});

test('a Windows worker left behind after Quit is not a reopened desktop', () => {
  const binary = String.raw`C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe`;
  const runner = String.raw`C:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-subprocess-local\lib\runner.js`;
  assert.equal(
    isDesktopCommand(
      `"${binary}" "${runner}" -- "dsh-cua-windows.exe" --serve`,
      binary,
      'win32',
    ),
    false,
  );
  assert.equal(isDesktopCommand(`"${binary}"`, binary, 'win32'), true);
});

test('DSH main processes are recognized without helpers or the Node host', () => {
  const mac = desktop.binary;
  assert.equal(
    isDesktopCommand(`${mac} --dsh-sidebar-restarted`, mac, 'darwin'),
    true,
  );
  assert.equal(isDesktopCommand(mac, mac, 'darwin'), true);
  for (const command of [
    `${mac} --type=renderer`,
    `${mac} --expose-internals /x/index.js`,
    `/node /p/scripts/auto-restart.mjs {}`,
    `${mac}Helper`,
    '/Applications/Other.app/Contents/MacOS/Other',
  ])
    assert.equal(isDesktopCommand(command, mac, 'darwin'), false, command);
  assert.equal(
    isDesktopCommand(
      '"C:\\Program Files\\DSH\\DeepSeek Harness.exe" --dsh-sidebar-restarted',
      'C:\\Program Files\\DSH\\DeepSeek Harness.exe',
      'win32',
    ),
    true,
  );
  assert.equal(
    isDesktopCommand(
      '/tmp/.mount_new123/deepseek-harness --no-sandbox',
      '/tmp/.mount_old456/deepseek-harness',
      'linux',
    ),
    true,
    'AppImage mount paths change per launch',
  );
});
test('launch claims of long-gone launches are removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-restart-'));
  const claims = join(directory, 'launch-attempts');
  await mkdir(claims);
  await writeFile(join(claims, 'old'), '{}');
  await writeFile(join(claims, 'recent'), '{}');
  const days = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
  await utimes(join(claims, 'old'), days(45), days(45));
  await utimes(join(claims, 'recent'), days(2), days(2));
  await performRestart(desktop, {
    directory,
    discover: async () => null,
    inspect: async () => original,
    list: async () => [],
    quit: async () => {},
    waitExit: async () => {},
    launch: async () => {},
    stable: async () => base,
  });
  assert.deepEqual((await readdir(claims)).sort(), ['k10', 'recent']);
  await pruneClaims(join(directory, 'missing')); // Nothing to do, no error.
});
