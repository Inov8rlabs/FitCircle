/**
 * Guard: no price is typed into the web code (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * Every price a web page, the landing FAQ or an email shows must come from the live Stripe Price
 * (lib/billing/web-prices.ts) or from the store. This static test fails when:
 *  - the removed price constant or the removed promo-price env var comes back anywhere in the app's
 *    non-test source, or
 *  - a literal price (a dollar sign, digits, a dot and two digits) appears outside a comment in
 *    the surfaces that state prices.
 *
 * Comments may still quote an example figure; they are removed with the TypeScript parser before
 * the search, so a `//` inside a string or JSX text is not mistaken for one.
 *
 * The public marketing pages (the landing page and the ad landing pages) are also checked for a
 * typed free-trial length ("free for 7 days", "7-day free trial"): a trial's length depends on the
 * person and the store, so these pages say only that one may apply.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const APP_DIR = path.resolve(__dirname, '../../..');

/** Names that must not come back (built from parts so this file never contains them whole). */
const REMOVED_NAMES = [['PRO', 'PRICES', 'USD'].join('_'), ['NEXT', 'PUBLIC', 'LAUNCH', 'PROMO', 'ANNUAL'].join('_')];

/** Surfaces that state a price to a person. */
const PRICE_SURFACES = ['components/billing', 'components/landing', 'upgrade', 'page.tsx', 'lib/email'];

const LITERAL_PRICE = /\$\d+\.\d{2}/;

/** Public marketing pages: no signed-in person, so no trial length can be known there. */
const MARKETING_SURFACES = ['page.tsx', 'components/landing', 'components/ad-landing', 'workouts', 'photo-food-log', 'new-year'];

/** A typed trial length: "free for 7 days", "7-day free trial", "14 day trial", "3 days free", "trial of 7 days". */
const LITERAL_TRIAL_LENGTH =
  /\bfree\s+for\s+\d+[- ]days?\b|\b\d+[- ]days?\s+(?:free\b|(?:free\s+)?trial\b|of\s+(?:free|trial)\b)|\btrial\s+(?:of|for|lasts?|is)\s+\d+[- ]days?\b/i;

function sourceFiles(target: string): string[] {
  const stat = statSync(target);
  if (stat.isFile()) return /\.tsx?$/.test(target) && !/\.test\.tsx?$/.test(target) && !target.endsWith('.d.ts') ? [target] : [];
  const out: string[] = [];
  for (const entry of readdirSync(target)) {
    if (entry === '__tests__' || entry === 'node_modules' || entry.startsWith('.')) continue;
    out.push(...sourceFiles(path.join(target, entry)));
  }
  return out;
}

/** The file's code without comments: the text of every token the parser found (comments are trivia). */
function withoutComments(fileName: string, text: string): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const parts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(source);
    if (children.length === 0) {
      parts.push(node.getText(source));
      return;
    }
    children.forEach(visit);
  };
  visit(source);
  return parts.join(' ');
}

const relative = (file: string) => path.relative(APP_DIR, file);

describe('the comment remover used by this guard', () => {
  it('drops line comments, block comments and JSDoc', () => {
    const code = withoutComments(
      'sample.ts',
      ['// costs $29.99 a year', '/* or $9.99 a month */', '/** e.g. "$39.99" */', 'export const label = "Annual";', 'export const n = 1; // $1.99'].join('\n')
    );
    expect(code).not.toMatch(LITERAL_PRICE);
    expect(code).toContain('"Annual"');
  });

  it('keeps string literals, template literals and JSX text (a price there is found)', () => {
    expect(withoutComments('a.ts', "export const a = 'Only $29.99';")).toMatch(LITERAL_PRICE);
    expect(withoutComments('b.ts', 'export const b = `Now $9.99 a ${unit}`;')).toMatch(LITERAL_PRICE);
    expect(withoutComments('c.tsx', 'export const C = () => <p>$179.99 once</p>;')).toMatch(LITERAL_PRICE);
    expect(withoutComments('d.tsx', 'export const D = () => <p title="$4.99">x</p>;')).toMatch(LITERAL_PRICE);
  });

  it('does not treat // inside a string or JSX text as a comment', () => {
    expect(withoutComments('e.ts', "export const e = 'https://x.test/a $29.99';")).toMatch(LITERAL_PRICE);
    expect(withoutComments('f.tsx', 'export const F = () => <p>see // $29.99</p>;')).toMatch(LITERAL_PRICE);
  });

  it('the trial-length pattern finds a typed length and leaves the neutral sentence alone', () => {
    for (const typed of [
      'which you can try free for 7 days.',
      'FitCircle Pro (free for 7 days) adds more',
      'Start your 7-day free trial',
      'a 14 day trial of Pro',
      '3 days free, then billed yearly',
      'The trial lasts 7 days.',
    ]) {
      expect(typed, typed).toMatch(LITERAL_TRIAL_LENGTH);
    }
    for (const fine of [
      'New subscribers may get a free trial; its length is shown before you subscribe.',
      'Free to download. Browsing the exercise library is free.',
      'The free plan is free for good. It includes 5 free AI meal analyses.',
      'Keep your streak for 30 days. Free plan included.',
      'History: last 14 days on the free plan',
    ]) {
      expect(fine, fine).not.toMatch(LITERAL_TRIAL_LENGTH);
    }
  });

  it('a computed price is fine', () => {
    expect(withoutComments('g.tsx', 'export const G = ({ price }: { price: string }) => <p>{price}/yr, $0 today</p>;')).not.toMatch(LITERAL_PRICE);
    expect(withoutComments('h.ts', 'export const h = (n: number) => `$${n.toFixed(2)}`;')).not.toMatch(LITERAL_PRICE);
  });
});

describe('no hard-coded prices on the web', () => {
  const all = sourceFiles(APP_DIR);

  it('finds the source it is meant to guard', () => {
    expect(all.length).toBeGreaterThan(200);
    for (const surface of PRICE_SURFACES) {
      expect(sourceFiles(path.join(APP_DIR, surface)).length, surface).toBeGreaterThan(0);
    }
  });

  it.each(REMOVED_NAMES)('%s is gone from the non-test source', (name) => {
    const offenders = all.filter((file) => readFileSync(file, 'utf8').includes(name)).map(relative);
    expect(offenders).toEqual([]);
  });

  it.each(PRICE_SURFACES)('no literal price outside comments under app/%s', (surface) => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(APP_DIR, surface))) {
      const code = withoutComments(file, readFileSync(file, 'utf8'));
      const found = code.match(new RegExp(LITERAL_PRICE, 'g'));
      if (found) offenders.push(`${relative(file)}: ${[...new Set(found)].join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it.each(MARKETING_SURFACES)('no typed free-trial length outside comments under app/%s', (surface) => {
    const files = sourceFiles(path.join(APP_DIR, surface));
    expect(files.length, surface).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of files) {
      const code = withoutComments(file, readFileSync(file, 'utf8'));
      const found = code.match(new RegExp(LITERAL_TRIAL_LENGTH, 'gi'));
      if (found) offenders.push(`${relative(file)}: ${[...new Set(found)].join(' | ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('the web price helpers hold no amount: nothing in pricing.ts or web-prices.ts looks like a price list', () => {
    for (const file of ['lib/config/pricing.ts', 'lib/billing/web-prices.ts', 'lib/billing/web-offer.ts', 'lib/billing/offer-dto.ts']) {
      const code = withoutComments(file, readFileSync(path.join(APP_DIR, file), 'utf8'));
      expect(code, file).not.toMatch(LITERAL_PRICE);
      // No cents constants either (999, 2999, 3999, 5999, 17999 and friends).
      expect(code, file).not.toMatch(/\b\d*999\b/);
    }
  });
});
