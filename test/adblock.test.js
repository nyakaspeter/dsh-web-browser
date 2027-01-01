import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { youtubeScript } from '../src/youtube-ads.js';
import {
  createAdBlocker,
  listsFor,
  shouldBlock,
  updateStyles,
} from '../src/adblock.js';

test('defaults include regional subscriptions once per preferred language', () => {
  const ids = (languages) => listsFor(languages).map((list) => list.id);
  const base = ids(['en-US']);
  assert.ok(base.includes('easylist') && base.includes('easyprivacy'));
  assert.ok(!base.includes('HUN-0'));
  assert.deepEqual(
    ids(['hu-HU', 'hu', 'en']).filter((id) => !base.includes(id)),
    ['HUN-0'],
  );
  assert.ok(ids(['de-AT']).includes('DEU-0'));
});

test('one engine serves concurrent pages, applies CSS and reuses stale lists offline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-filter-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const get = createAdBlocker(dir, async (url) => {
    calls++;
    if (url.endsWith('/pro-onlydomains.txt'))
      return new Response('ads.tracker.test\n');
    if (url.endsWith('/filters.txt')) return new Response('!#include test.txt');
    return new Response(
      url.endsWith('/test.txt') ? '||ads.test^' : 'example.org##.banner',
    );
  });
  const [a, b] = await Promise.all([get(['en']), get(['en'])]);
  assert.ok(a && a === b);
  assert.equal(calls, listsFor(['en']).length + 1);
  const matches = (engine) =>
    shouldBlock(
      engine,
      { request: { url: 'https://ads.test/path' }, resourceType: 'Script' },
      'https://example.org/',
    );
  assert.ok(matches(a));
  const thirdParty = {
    request: { url: 'https://foo.ads.tracker.test/pixel' },
    resourceType: 'Image',
  };
  assert.equal(shouldBlock(a, thirdParty, 'https://site.test'), true);
  assert.equal(shouldBlock(a, thirdParty, 'https://tracker.test'), false);
  const scripts = [];
  await updateStyles({
    blocker: a,
    evaluate: async (_, script) => {
      scripts.push(script);
      return { url: 'https://example.org/', classes: ['banner'], ids: [] };
    },
  });
  assert.match(scripts.at(-1), /\.banner.*display: none/);
  await utimes(join(dir, 'filters', 'ublock-filters.txt'), 0, 0);
  const offline = createAdBlocker(dir, async () => {
    throw Error('offline');
  });
  assert.ok(matches(await offline(['en'])));
});

test('YouTube filters pre-roll and mid-roll placements without altering streams and restores on disable', async () => {
  class PlayerResponse {
    url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
    async json() {
      return { adSlots: [1], videoDetails: { title: 'test' } };
    }
  }
  const context = vm.createContext({
    location: { hostname: 'www.youtube.com' },
    Response: PlayerResponse,
  });
  const run = (script) => vm.runInContext(script, context);
  const original = run('JSON.parse');
  run(youtubeScript(true));
  run(youtubeScript(true));
  run(
    'var ytInitialPlayerResponse={adSlots:[1],playerAds:[2],adPlacements:[3],streamingData:{formats:[1]}}',
  );
  assert.deepEqual(Object.keys(context.ytInitialPlayerResponse), [
    'streamingData',
  ]);
  const nested = run(
    `JSON.parse('[{"playerResponse":{"adPlacements":[1],"playabilityStatus":{"status":"OK"}}}]')`,
  );
  assert.deepEqual(Object.keys(nested[0].playerResponse), [
    'playabilityStatus',
  ]);
  assert.deepEqual(Object.keys(await new PlayerResponse().json()), [
    'videoDetails',
  ]);
  run(youtubeScript(false));
  assert.equal(run('JSON.parse'), original);
  assert.deepEqual((await new PlayerResponse().json()).adSlots, [1]);
  context.location.hostname = 'youtube.com.example.org';
  run(youtubeScript(true));
  assert.equal(run('JSON.parse'), original);
});
