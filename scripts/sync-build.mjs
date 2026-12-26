// Runs as npm's `version` script: copies the new version from package.json into
// the client's BUILD literal, which has to match it.
import { readFileSync, writeFileSync } from 'node:fs';
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { version } = JSON.parse(read('../package.json'));
const source = read('../src/client.js');
const updated = source.replace(/(BUILD = ')[^']+(')/, `$1${version}$2`);
if (!updated.includes(`BUILD = '${version}'`))
  throw new Error('No BUILD literal found in src/client.js');
writeFileSync(new URL('../src/client.js', import.meta.url), updated);
