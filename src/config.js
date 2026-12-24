// The plugin's settings, as DSH validates and stores them. Volatile: a change
// applies to the next search, without a restart. The page that edits them is
// in client.js.
import z from '@deepseek-ai/schemastery';
import { ENGINES } from './search.js';

const ids = ENGINES.map((engine) => engine.id);

export const Config = z.object({
  engines: z
    .array(z.union(ids.map((id) => z.const(id))))
    .default(ids)
    .volatile(),
});
