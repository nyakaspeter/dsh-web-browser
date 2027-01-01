// DSH's guest webview announces itself as Electron: its user agent carries
// the app name and an "Electron/<version>" token, its client-hint brands
// list no Google Chrome, and Chromium reports navigator.webdriver while
// remote debugging is on. Sites block that shape of browser.
//
// Two host-side CDP calls fix this before the page loads: a user-agent
// override (UA string and User-Agent header) and a document-start script
// that hides the webdriver flag and rebuilds navigator.userAgentData.
// Electron's protocol rejects the userAgentMetadata parameter of
// Emulation.setUserAgentOverride, so the client hints are patched in the
// script instead — derived from the (already overridden) live user agent.

// The Chromium version from a UA or a /json/version "Browser" field.
export function chromeVersion(source) {
  return /Chrome\/(\d+(?:\.\d+)*)/.exec(String(source ?? ''))?.[1] ?? null;
}

// A standard Chrome UA: the real platform part and engine version, without
// the app or Electron tokens. Null when no Chrome version is known.
export function cleanUserAgent(userAgent, version = chromeVersion(userAgent)) {
  if (!version) return null;
  const platform =
    /Mozilla\/5\.0\s*\(([^)]+)\)/.exec(String(userAgent ?? ''))?.[1] ??
    'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
}

// YouTube playback needs the original browser identity, including client hints.
export function nativeIdentity(url) {
  const parsed = URL.parse(url);
  return (
    !!parsed &&
    /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(
      parsed.hostname,
    )
  );
}

// Runs before any page script on every new document. An unautomated Chrome
// exposes no navigator.webdriver and lists Google Chrome in its client
// hints; Electron exposes neither. Both are rebuilt from the live UA.
function stealthScript(nativeIdentity) {
  if (typeof location !== 'undefined' && nativeIdentity(location.href)) return;
  try {
    delete Navigator.prototype.webdriver;
  } catch {}
  try {
    const userAgent = navigator.userAgent,
      version = /Chrome\/(\d+(?:\.\d+)*)/.exec(userAgent)?.[1] ?? '120.0.0.0',
      major = version.split('.')[0],
      platform = /Windows/i.test(userAgent)
        ? 'Windows'
        : /Mac|Darwin/i.test(userAgent)
          ? 'macOS'
          : 'Linux',
      brands = [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not?A_Brand', version: '24' },
      ],
      fullVersionList = [
        { brand: 'Chromium', version },
        { brand: 'Google Chrome', version },
        { brand: 'Not?A_Brand', version: '24' },
      ],
      shape = () => ({ brands, fullVersionList, platform, mobile: false });
    Object.defineProperty(Navigator.prototype, 'userAgentData', {
      get: () => ({
        ...shape(),
        // A superset of the hints: sites asking for any of them get values.
        getHighEntropyValues: async () => shape(),
        toJSON: shape,
      }),
      configurable: true,
    });
  } catch {}
}
export const hideAutomation = `(${stealthScript.toString()})(${nativeIdentity.toString()});`;

// Overrides the user agent and injects the script on one target session (a
// page, or an out-of-process iframe). Best-effort: a target that refuses
// emulation keeps its real identity. Returns whether the UA changed.
export async function setUserAgent(cdp, identity, signal, sessionId, native) {
  const version = identity?.chromeVersion ?? chromeVersion(identity?.userAgent),
    userAgent = cleanUserAgent(identity?.userAgent, version);
  if (!version || !userAgent) return false;
  try {
    // UA only: Electron rejects the userAgentMetadata parameter.
    await cdp.call(
      'Emulation.setUserAgentOverride',
      { userAgent: native ? '' : userAgent },
      signal,
      sessionId,
    );
    return true;
  } catch {
    return false;
  }
}

export async function applyStealth(
  cdp,
  identity,
  signal,
  sessionId,
  native = false,
) {
  if (!identity) return false;
  const overridden =
    !native && (await setUserAgent(cdp, identity, signal, sessionId, false));
  try {
    await cdp.call(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: hideAutomation },
      signal,
      sessionId,
    );
  } catch {}
  return overridden;
}
