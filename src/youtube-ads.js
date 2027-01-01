// Local, reversible subset of YouTube player filtering. Never execute code
// from a subscription or alter stream URLs, playback position or media bytes.
export const youtubeStyles = `
ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-promoted-video-renderer,
ytd-promoted-sparkles-web-renderer, ytd-display-ad-renderer, ytd-banner-promo-renderer,
ytd-rich-item-renderer:has(ytd-ad-slot-renderer), ytd-companion-slot-renderer,
ytm-promoted-sparkles-web-renderer, ytm-ad-slot-renderer, #player-ads, #masthead-ad,
.ytp-ad-overlay-container, .ytp-ad-image-overlay, .ytp-ad-player-overlay-flyout-cta {
  display:none!important
}`;

function youtubeFilter(enabled) {
  if (!/(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(location.hostname))
    return;
  const key = Symbol.for('dsh.youtube.adFilter');
  if (globalThis[key]) {
    if (!enabled) globalThis[key]();
    return;
  }
  if (!enabled) return;
  const restore = [];
  function clean(value) {
    if (!value || typeof value !== 'object') return value;
    for (const item of Array.isArray(value) ? value.slice(0, 12) : [value]) {
      for (const player of [item, item?.playerResponse]) {
        if (!player || typeof player !== 'object') continue;
        for (const name of ['adSlots', 'adPlacements', 'playerAds']) {
          if (Object.hasOwn(player, name)) Reflect.deleteProperty(player, name);
        }
      }
    }
    return value;
  }
  const prop = 'ytInitialPlayerResponse';
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, prop);
  if (!descriptor || (descriptor.configurable && descriptor.writable)) {
    let current = clean(globalThis[prop]);
    const get = () => current;
    Object.defineProperty(globalThis, prop, {
      configurable: true,
      enumerable: true,
      get,
      set(value) {
        current = clean(value);
      },
    });
    restore.push(() => {
      if (Object.getOwnPropertyDescriptor(globalThis, prop)?.get !== get)
        return;
      delete globalThis[prop];
      if (descriptor || current !== undefined) globalThis[prop] = current;
    });
  } else clean(globalThis[prop]);
  const parse = JSON.parse;
  const filteredParse = function (...args) {
    const value = Reflect.apply(parse, this, args);
    return typeof args[0] === 'string' &&
      /"(adSlots|adPlacements|playerAds)"\s*:/.test(args[0])
      ? clean(value)
      : value;
  };
  JSON.parse = filteredParse;
  restore.push(() => {
    if (JSON.parse === filteredParse) JSON.parse = parse;
  });
  const json = Response.prototype.json;
  const filteredJson = function (...args) {
    const value = Reflect.apply(json, this, args);
    return /\/(player|playlist|get_watch)(?:\?|$)/.test(this.url)
      ? value.then(clean)
      : value;
  };
  Response.prototype.json = filteredJson;
  restore.push(() => {
    if (Response.prototype.json === filteredJson)
      Response.prototype.json = json;
  });
  globalThis[key] = () => {
    for (const undo of restore) undo();
    delete globalThis[key];
  };
}

export const youtubeScript = (enabled) =>
  `(${youtubeFilter.toString()})(${enabled})`;
