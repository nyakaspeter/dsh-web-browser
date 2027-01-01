// Build only at development install / pack time. Runtime updates read JSON only.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { unzipSync, strFromU8 } from 'fflate';

const revision = '8ca8500d26434c586039e126ad091e1bfccd205d';
const expected =
  '761c9a83f211da71340937329df9a27d5c3a7779f567008c6aa85445e53ce679';
const output = new URL('../src/consent-engine.js', import.meta.url);
const hash = (data) => createHash('sha256').update(data).digest('hex');
if (hash(await readFile(output).catch(() => '')) !== expected) {
  const res = await fetch(
    'https://codeload.github.com/cavi-au/Consent-O-Matic/zip/' + revision,
    { signal: AbortSignal.timeout(30000) },
  );
  if (!res.ok) throw Error('Consent-O-Matic download failed: ' + res.status);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  const modules = [
    'Tools',
    'Matcher',
    'Detector',
    'Consent',
    'Action',
    'CMP',
    'ConsentEngine',
  ];
  const sources = modules
    .map((name) => {
      const file = 'Consent-O-Matic-' + revision + '/Extension/' + name + '.js';
      return (
        '// ' +
        name +
        '.js\n' +
        strFromU8(files[file])
          .replaceAll('\r\n', '\n')
          .replace(/^import .*\n/gm, '')
          .replace(/^export (default )?class /gm, 'class ')
          .trim()
      );
    })
    .join('\n\n');
  const bundle = `// Consent-O-Matic 1.1.5, MIT. See Consent-O-Matic.LICENSE.
// https://github.com/cavi-au/Consent-O-Matic/tree/${revision}/Extension
// Concatenated engine modules with imports/exports removed. The host supplies
// timers, extension APIs and document lifecycle in an isolated world.
export function createEngine({setTimeout,setInterval,window,chrome}) {
${sources}
return ConsentEngine;
}
`
    .replace(/[ \t]+$/gm, '')
    .replace(/\t/g, '    ');
  if (hash(bundle) !== expected)
    throw Error('Unexpected Consent-O-Matic engine: ' + hash(bundle));
  await writeFile(output, bundle);
}
