import { createEngine } from './consent-engine.js';
import { unzipSync, strFromU8 } from 'fflate';
import { dailyUpdates } from './subscriptions.js';

const archive =
  'https://codeload.github.com/cavi-au/Consent-O-Matic/zip/refs/heads/master';
const root = 'Consent-O-Matic-master/';
const prefix =
  'https://raw.githubusercontent.com/cavi-au/Consent-O-Matic/master/rules/';
const limit = 8 * 1024 * 1024;

function validate(rules) {
  if (
    !rules ||
    Array.isArray(rules) ||
    typeof rules !== 'object' ||
    !Object.keys(rules).length
  )
    throw Error('Missing consent rules');
  for (const [name, rule] of Object.entries(rules)) {
    if (
      !name ||
      !Array.isArray(rule?.detectors) ||
      !rule.detectors.length ||
      !Array.isArray(rule.methods) ||
      !rule.methods.length
    )
      throw Error('Invalid consent rule');
    if (
      rule.methods.some(
        (m) =>
          typeof m?.name !== 'string' ||
          (m.action != null && typeof m.action.type !== 'string'),
      ) ||
      rule.detectors.some(
        (d) =>
          !d ||
          typeof d !== 'object' ||
          (!d.presentMatcher && !d.showingMatcher),
      )
    )
      throw Error('Invalid consent method or detector');
  }
  return rules;
}

// Read only JSON entries in memory. Never follow remote references, extract
// archive paths to disk, or load JavaScript from a rule update.
export function readRules(bytes) {
  let remaining = limit;
  const files = unzipSync(bytes, {
    filter(entry) {
      if (!entry.name.startsWith(root)) return false;
      const path = entry.name.slice(root.length);
      if (path !== 'rules-list.json' && !/^rules\/[\w.-]+\.json$/.test(path))
        return false;
      remaining -= entry.originalSize;
      if (remaining < 0) throw Error('Consent rules too large');
      return true;
    },
  });
  const read = (path) =>
    JSON.parse(strFromU8(files[root + path]), (key, value) => {
      if (['__proto__', 'constructor', 'prototype'].includes(key))
        throw Error('Invalid rule key');
      return value;
    });
  const { references } = read('rules-list.json');
  if (
    !Array.isArray(references) ||
    !references.length ||
    references.length > 1000
  )
    throw Error('Invalid rule list');
  const rules = Object.create(null);
  for (const ref of references) {
    if (
      typeof ref !== 'string' ||
      !ref.startsWith(prefix) ||
      !/^[-\w.]+\.json$/.test(ref.slice(prefix.length))
    )
      throw Error('Unexpected rule reference');
    const data = read('rules/' + ref.slice(prefix.length));
    delete data.$schema;
    Object.assign(rules, validate(data));
  }
  return rules;
}

async function downloadRules(download) {
  const res = await download(archive, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw Error('Consent update unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw Error('Archive too large');
    chunks.push(chunk);
  }
  return readRules(Buffer.concat(chunks));
}

// Keep the full manifest atomic and preserve the existing cache format.
export function createConsent(directory, download = fetch, now = Date.now) {
  return dailyUpdates(
    directory,
    (cached) =>
      cached(
        'consent-o-matic.json',
        async () => {
          const rules = await downloadRules(download);
          return JSON.stringify({ updated: now(), rules });
        },
        (text) => {
          const { updated, rules } = JSON.parse(text);
          return { updated, value: consentScript(validate(rules)) };
        },
      ),
    now,
  );
}

function install(create, rules) {
  if (!/^https?:$/.test(location.protocol) || globalThis.__dshStopConsent)
    return;
  const abort = new AbortController();
  const timers = new Set();
  let engine;
  const later = (fn, ms) => {
    if (abort.signal.aborted) return;
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  };
  globalThis.__dshStopConsent = () => {
    abort.abort();
    for (const id of timers) clearTimeout(id);
    if (engine) {
      clearInterval(engine.domScannerIntervalID);
      engine.stopObserver();
      engine.unHideAll();
    }
    delete globalThis.__dshStopConsent;
  };
  function start() {
    if (!document.body || abort.signal.aborted) return;
    const Engine = create({
      setTimeout: later,
      setInterval,
      window: {
        location,
        parent,
        screenX,
        screenY,
        getComputedStyle: globalThis.getComputedStyle.bind(globalThis),
        addEventListener: (type, fn) =>
          globalThis.addEventListener(type, fn, { signal: abort.signal }),
        focus() {},
        close() {
          if (window.opener) window.close();
        },
      },
      chrome: globalThis.chrome,
    });
    Engine.debugValues = {};
    Engine.generalSettings = { hideInsteadOfPIP: true };
    // DSH has no extension progress overlay or background messaging API.
    Engine.prototype.showProgressDialog = Engine.prototype.hideProgressDialog =
      () => {};
    Engine.enforceScrollBehaviours = () => {};
    try {
      Engine.topFrameUrl = top.location.href;
    } catch {
      const origins = location.ancestorOrigins;
      Engine.topFrameUrl = origins?.[origins.length - 1] || document.referrer;
    }
    engine = Engine.singleton = new Engine(
      rules,
      { A: false, B: false, D: false, E: false, F: false, X: false },
      () => {},
    );
  }
  if (document.body) start();
  else
    document.addEventListener('DOMContentLoaded', start, {
      once: true,
      signal: abort.signal,
    });
}
export function consentScript(rules) {
  return (
    '(' +
    install.toString() +
    ')(' +
    createEngine.toString() +
    ',JSON.parse(' +
    JSON.stringify(JSON.stringify(rules)) +
    '))'
  );
}
export const stopConsent = 'globalThis.__dshStopConsent?.()';
