import { readdirSync, readFileSync } from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const ENGINE_DIR = path.resolve(__dirname, '..');
const sources = readdirSync(ENGINE_DIR)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f, text: readFileSync(path.join(ENGINE_DIR, f), 'utf8') }));

describe('engine purity (§6: no I/O, no clock reads, no randomness)', () => {
  it('has source files', () => {
    expect(sources.length).toBeGreaterThan(10);
  });

  it.each(sources)('$file imports only sibling engine modules', ({ text }) => {
    const imports = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) expect(spec.startsWith('./')).toBe(true);
  });

  it.each(sources)('$file reads no clock, randomness, network or env', ({ text }) => {
    expect(text).not.toMatch(/Date\.now\(|new Date\(\)|Math\.random|fetch\(|process\.env|supabase/i);
  });
});
