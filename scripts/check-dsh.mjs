// Checks an installed DSH build for the internal APIs and markup this plugin
// depends on. Run after every DSH release: npm run check:dsh [path/to/app.asar]
import asar from '@electron/asar';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const defaults = {
  darwin: '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar',
  win32: join(
    process.env.LOCALAPPDATA ?? '',
    'Programs/DeepSeek Harness/resources/app.asar',
  ),
};
const archive = process.argv[2] ?? defaults[process.platform];
if (!archive || !existsSync(archive)) {
  console.error(
    'DSH app.asar not found. Pass its path: npm run check:dsh -- /path/to/app.asar',
  );
  process.exit(2);
}
const read = (path) => {
  try {
    return asar.extractFile(archive, join(...path.split('/'))).toString('utf8');
  } catch {
    return null;
  }
};
const pkg = (name, file) =>
  read(`dsh/node_modules/@deepseek-ai/${name}/${file}`);

// Prerelease-aware comparison for the plugin's ">=X" engines range.
function compare(a, b) {
  const split = (v) => {
    const [core, pre] = v.split('-');
    return [core.split('.').map(Number), pre];
  };
  const [[x, xp], [y, yp]] = [split(a), split(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  if (xp === yp) return 0;
  if (!xp) return 1;
  if (!yp) return -1;
  return xp.localeCompare(yp, 'en', { numeric: true });
}

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const runtime = JSON.parse(pkg('dsh-app-boot', 'package.json') ?? '{}').version;
const minimum = /^>=\s*(\S+)$/.exec(manifest.engines.dsh)?.[1];

const files = {
  boot: pkg('dsh-app-boot', 'lib/index.js'),
  right: pkg('dsh-client-ui-sidebar-right', 'lib/client.js'),
  browser: pkg('dsh-client-ui-sidebar-browser', 'lib/client.js'),
  tools: pkg('dsh-tools', 'lib/index.js'),
  web: pkg('dsh-web', 'lib/index.js'),
  webTools: pkg('dsh-tool-web', 'lib/index.js'),
  preload: read('lib/preload-app.cjs'),
  main: read('lib/main.js'),
};
// DSH 0.2.2 ships minified client code: compare without whitespace and with
// one quote style so formatting changes are not reported as missing APIs.
const squash = (text) => text.replace(/\s+/g, '').replace(/['`]/g, '"');
const flat = Object.fromEntries(
  Object.entries(files).map(([key, text]) => [key, text && squash(text)]),
);
const has = (key, needle) => !!flat[key]?.includes(squash(needle));

const checks = [
  ['DSH runtime version is readable', () => !!runtime],
  [
    `engines.dsh ${manifest.engines.dsh} admits DSH ${runtime}`,
    () => !!minimum && compare(runtime, minimum) >= 0,
  ],
  [
    'loader evaluates engines.dsh instead of peers',
    () => has('boot', 'Object.hasOwn(engines, "dsh")'),
  ],
  ...[
    'tabsIn(sessionId)',
    'openTabIn(sessionId, kind',
    'closeIn(sessionId, tabId)',
    'actionsFor(sessionId)',
    'isExpanded()',
    'active()',
    'this.mounted =',
    'this.openTabs =',
    'focusTab:',
    'setExpanded:',
    'data-sidebar-right-session',
    'data-sidebar-right-tab',
    '"sidebar.right.pane.tab"',
    '"sidebar.right.pane.tab.title"',
    'useTabInfo',
    'keepMounted',
  ].map((s) => [`sidebar service: ${s}`, () => has('right', s)]),
  ...[
    'dataset.sidebarBrowserFrame = "webview"',
    'bridge.acquire(',
    'onOpenRequested(',
    'setAttribute("name", reservation.lease)',
    '"about:blank#" + reservation.lease',
    'protocolVersion === 1',
  ].map((s) => [`native browser: ${s}`, () => has('browser', s)]),
  ...[
    'protocolVersion: 1',
    'browser: createDesktopBrowserBridge()',
    'webview[data-sidebar-browser-frame]',
  ].map((s) => [`desktop preload: ${s}`, () => has('preload', s)]),
  ...['will-attach-webview', 'about:blank#', 'dsh-desktop:browser-acquire'].map(
    (s) => [`desktop main: ${s}`, () => has('main', s)],
  ),
  ['tool API: defineTool', () => has('tools', 'function defineTool(')],
  [
    'web providers: register, and the setting the guidance reads',
    () =>
      [
        'registerSearchProvider',
        'registerFetchProvider',
        'config.fetchProvider.get()',
      ].every((s) => has('web', s)),
  ],
  [
    // An empty search answers with `content`; fetch returns finished text.
    'web tools: a search result may carry content, a fetch body may be text',
    () =>
      has(
        'webTools',
        'if (result.content !== void 0 && result.content.length > 0)',
      ) && has('webTools', 'case "text": return {'),
  ],
  [
    // Why a query without results must not throw, and why both tools keep
    // a deadline under the tool timeout.
    'web tools: one failed query cancels the rest; 30 second timeout',
    () =>
      has('webTools', 'controller.abort(error);') &&
      has('webTools', 'DEFAULT_WEB_TOOL_TIMEOUT_MS = 3e4'),
  ],
];

let failed = 0;
console.log(`DSH ${runtime ?? 'unknown'} (${archive})`);
for (const [label, test] of checks) {
  const ok = !!test();
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} ${label}`);
}
console.log(
  failed
    ? `\n${failed} check(s) failed: update the plugin for this DSH release before relying on it.`
    : '\nAll DSH integration points are present. Run npm run doctor and npm run test:live to confirm behavior.',
);
process.exitCode = failed ? 1 : 0;
