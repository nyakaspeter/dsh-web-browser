import test from 'node:test';
import assert from 'node:assert/strict';
import { trackDevices } from '../src/device.js';
import { normalize } from '../src/args.js';
import { BUILD } from '../src/compatibility.js';
import { SidebarController } from '../src/controller.js';

function setup() {
  const on = {};
  const { isRemote } = trackDevices({ on: (name, fn) => (on[name] = fn) });
  const agent = { id: 'chat' };
  let ids = 0;
  const message = (source = { kind: 'user', rpcId: 'r' }) => ({
    id: `m${++ids}`,
    source,
  });
  const emit = (name, message) => on[`agent/inbox/${name}`]({ agent, message });
  // A message arrives a moment after its request does.
  const request = (host, then) =>
    on['connection/request']({ headers: { host } }, {}, async () => {
      await null;
      return then();
    });
  const say = (host, m = message()) =>
    request(host, () => emit('inserted', m)).then(() => m);
  return { isRemote: () => isRemote('chat'), message, emit, request, say };
}

test('tells messages from another device by the address it opened DSH on', async () => {
  const { isRemote, emit, say } = setup();
  assert.equal(isRemote(), false);
  for (const [host, expected] of [
    ['my-mac.local:4750', true],
    ['127.0.0.1:50136', false],
    ['192.168.1.20:4750', true],
    ['localhost:4750', false],
    ['dsh.example.com', true],
    ['[::1]:4750', false],
    ['127.0.0.1.example.com', true],
    [undefined, false],
  ]) {
    emit('claimed', await say(host));
    assert.equal(isRemote(), expected, host);
  }
});

test('a queued message counts once the agent takes it up', async () => {
  const { isRemote, emit, say } = setup();
  emit('claimed', await say('127.0.0.1:1'));
  const queued = await say('my-mac.local:4750');
  assert.equal(isRemote(), false);
  emit('claimed', queued);
  assert.equal(isRemote(), true);
  // Edited on the computer while it waited: the same message, sent again.
  const edited = await say('my-mac.local:4750');
  emit('discarded', edited);
  await say('127.0.0.1:1', edited);
  emit('claimed', edited);
  assert.equal(isRemote(), false);
});

test('messages nobody typed do not change the device', async () => {
  const { isRemote, message, emit, request, say } = setup();
  const notice = message({ kind: 'job' });
  // A job started from the phone reports back in that request's context.
  await request('my-mac.local:4750', () => emit('inserted', notice));
  emit('claimed', await say('127.0.0.1:1'));
  emit('claimed', notice);
  assert.equal(isRemote(), false);
  emit('claimed', await say('my-mac.local:4750'));
  emit('claimed', message({ kind: 'job' }));
  assert.equal(isRemote(), true);
});

test('gives a link instead of showing a page to a user elsewhere', async () => {
  const calls = [];
  const c = new SidebarController({ endpoint: 'http://127.0.0.1:1' });
  c.targets = async () => [];
  c.appWindow = () => ({});
  c.connection = async () => ({
    evaluate: async (expression) => {
      const [, method, params] = /api\["(\w+)"\]\(\.\.\.(.*?)\);/.exec(
        expression,
      );
      calls.push([method, ...JSON.parse(params).slice(1)]);
      if (method === 'list')
        return [
          { tabId: 'a', url: 'https://example.com/a', title: 'A' },
          { tabId: 'b' },
        ];
      if (method === 'open')
        return { tabId: 'a', native: JSON.parse(params)[2] === false };
      return { tabId: 'a', visible: true };
    },
  });
  c.clientStatus = async () => ({ build: BUILD });
  const run = (input, remote = true) =>
    c.run(normalize(input), 'chat', undefined, { remote });
  const show = {
    action: 'open',
    url: 'https://example.com',
    background: false,
  };

  const opened = await run(show);
  assert.equal(opened.opened, false);
  assert.equal(opened.url, 'https://example.com/');
  assert.match(opened.message, /link/);
  await assert.rejects(run({ ...show, url: 'file:///etc/passwd' }), /HTTP/);
  assert.deepEqual(calls, []);

  const focused = await run({ action: 'focus', tabId: 'a' });
  assert.equal(focused.visible, false);
  assert.equal(focused.url, 'https://example.com/a');
  // A link to a tab loses what was filled in there, which the agent must know.
  assert.match(focused.message, /empty copy/);
  assert.deepEqual(calls.splice(0), [['list']]);
  // There is no link to give for a tab without an address.
  await run({ action: 'focus', tabId: 'b' });
  assert.deepEqual(calls.splice(0), [['list'], ['focus', 'b']]);

  // Background work goes on, and a user who is there sees the page.
  const opens = async (...args) => {
    const { message } = await run(...args);
    const [, , background] = calls.splice(0).find(([m]) => m === 'open');
    return [background, /next to this chat/.test(message)];
  };
  assert.deepEqual(await opens({ ...show, background: undefined }), [
    true,
    false,
  ]);
  assert.deepEqual(await opens(show, false), [false, true]);
  const { message } = await run({ action: 'focus', tabId: 'a' }, false);
  assert.match(message, /next to this chat/);
  assert.deepEqual(calls, [['focus', 'a']]);
});
