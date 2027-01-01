import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { zipSync, strToU8 } from 'fflate';
import {
  createConsent,
  readRules,
  consentScript,
  stopConsent,
} from '../src/consent.js';

const prefix =
  'https://raw.githubusercontent.com/cavi-au/Consent-O-Matic/master/rules/';
const rule = {
  detectors: [
    {
      presentMatcher: [{ type: 'css', target: { selector: '#popup' } }],
      showingMatcher: [{ type: 'css', target: { selector: '#popup' } }],
    },
  ],
  methods: [
    {
      name: 'UTILITY',
      action: {
        type: 'ifallownone',
        trueAction: { type: 'click', target: { selector: '#decline' } },
        falseAction: { type: 'click', target: { selector: '#accept' } },
      },
    },
  ],
};
const json = (data) => strToU8(JSON.stringify(data));
function snapshot(
  names = ['one'],
  refs = names.map((n) => prefix + n + '.json'),
) {
  const files = {
    'Consent-O-Matic-master/rules-list.json': json({ references: refs }),
    'Consent-O-Matic-master/Extension/Action.js': strToU8(
      "throw Error('remote code')",
    ),
  };
  for (const name of names)
    files['Consent-O-Matic-master/rules/' + name + '.json'] = json({
      $schema: 'schema',
      [name]: rule,
    });
  return zipSync(files);
}

test('loads every manifest entry, refuses missing and external rules and ignores archive code', () => {
  assert.deepEqual(Object.keys(readRules(snapshot(['one', 'two']))), [
    'one',
    'two',
  ]);
  for (const refs of [
    [],
    [prefix + 'one.json', prefix + 'absent.json'],
    ['https://example.org/a.json'],
    [prefix + '../a.json'],
  ])
    assert.throws(() => readRules(snapshot(['one'], refs)));
});

test('daily snapshot survives offline restarts, refresh failures and retries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let time = 0,
    calls = 0,
    bytes = snapshot();
  const download = async () => {
    calls++;
    return new Response(bytes);
  };
  const open = () => createConsent(dir, download, () => time);
  const first = open();
  const [a, b] = await Promise.all([first.ready(), first.ready()]);
  assert.ok(a.includes('"one"') || a.includes('\\"one\\"'));
  assert.equal(a, b);
  assert.equal(calls, 1);
  time += 86400000 - 1;
  bytes = snapshot(['one'], [prefix + 'absent.json']);
  const next = open();
  assert.equal(await next.ready(), a);
  assert.equal(calls, 1);
  time++;
  assert.equal(next(), a);
  assert.equal(await next.ready(), a);
  assert.equal(calls, 2);
  assert.equal(await open().ready(), a);
  assert.equal(calls, 3);
  bytes = snapshot(['two']);
  time += 900000;
  assert.notEqual(await next.ready(), a);
  assert.equal(calls, 4);
  assert.equal(await open().ready(), next());
  assert.equal(calls, 4);
});

test('missing initial list leaves consent untouched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(
    await createConsent(dir, async () => {
      throw Error('offline');
    }).ready(),
    undefined,
  );
});

test('isolated engine runs only matched upstream rules with all categories denied and stops on disable', async () => {
  const clicks = [];
  const document = {
    body: {},
    querySelectorAll: (selector) =>
      ['#popup', '#decline', '#accept'].includes(selector)
        ? [{ click: () => clicks.push(selector), offsetHeight: 0 }]
        : [],
  };
  const context = vm.createContext({
    document,
    location: { protocol: 'https:', href: 'https://example.org' },
    parent: {},
    top: { location: { href: 'https://example.org' } },
    screenX: 0,
    screenY: 0,
    getComputedStyle() {},
    addEventListener() {},
    AbortController,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    HTMLElement: class {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const run = (script) => vm.runInContext(script, context);
  const script = consentScript(readRules(snapshot()));
  try {
    run(script);
    run(stopConsent);
    run(script);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(clicks, ['#decline']);
  } finally {
    run(stopConsent);
  }
});

test('a cold start publishes stale consent rules while downloading their replacement', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = await createConsent(
    dir,
    async () => new Response(snapshot()),
    () => 0,
  ).ready();
  const started = Promise.withResolvers(),
    response = Promise.withResolvers();
  const get = createConsent(
    dir,
    () => {
      started.resolve();
      return response.promise;
    },
    () => 86400000,
  );
  const updated = get.ready();
  await started.promise;
  assert.equal(get(), old);
  response.resolve(new Response(snapshot(['two'])));
  assert.notEqual(await updated, old);
});
