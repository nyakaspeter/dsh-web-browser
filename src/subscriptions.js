import { mkdir, readFile, stat, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const day = 86400000,
  retry = 15 * 60000;

// One refresh at a time per engine, with independent expiry for each file.
// A failed subscription keeps its last good data and retries in 15 minutes.
export function dailyUpdates(directory, load, now = Date.now) {
  const folder = join(directory, 'filters');
  let current,
    pending,
    next = 0;
  async function refresh(...args) {
    let due = now() + day;
    async function cached(name, download, decode) {
      const file = join(folder, name);
      let stale;
      try {
        const text = await readFile(file, 'utf8');
        const { value, updated } = decode
          ? decode(text)
          : { value: text, updated: (await stat(file)).mtimeMs };
        stale = value;
        // A decoded snapshot is already a usable engine. Plain text lists
        // must first be combined by their loader.
        if (decode) current ??= value;
        const age = Number.isFinite(updated) ? now() - updated : Infinity;
        if (age >= 0 && age < day) {
          due = Math.min(due, updated + day);
          return value;
        }
      } catch {}
      const tmp = file + '.' + randomUUID();
      try {
        const text = await download();
        const value = decode ? decode(text).value : text;
        await mkdir(folder, { recursive: true });
        await writeFile(tmp, text);
        await rename(tmp, file);
        return value;
      } catch {
        due = Math.min(due, now() + retry);
        await rm(tmp, { force: true }).catch(() => {});
        return stale;
      }
    }
    const value = await load(cached, ...args);
    current = value ?? current;
    next = due;
  }
  function get(...args) {
    if (!pending && now() >= next) {
      pending = refresh(...args)
        .catch(() => {
          next = now() + retry;
        })
        .finally(() => {
          pending = undefined;
        });
    }
    return current;
  }
  get.ready = async (...args) => {
    get(...args);
    await pending;
    return current;
  };
  return get;
}
