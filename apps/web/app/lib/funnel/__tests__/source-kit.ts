/**
 * Reads the web funnel's own source for the static guards in this folder: which files there are,
 * and their code without comments (so a comment may quote an example without tripping a guard).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

export const APP_DIR = path.resolve(__dirname, '../../..');

/** Everything the funnel owns: its pages, its components, its library. */
export const FUNNEL_DIRS = ['start', 'components/funnel', 'lib/funnel'];

/** Funnel code that lives beside the other pixel components. */
export const FUNNEL_EXTRA_FILES = ['components/ad-landing/FunnelConversionPixel.tsx'];

const isSource = (file: string) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts');
export const isTestFile = (file: string) => file.split(path.sep).includes('__tests__');

function walk(target: string): string[] {
  const stat = statSync(target);
  if (stat.isFile()) return isSource(target) ? [target] : [];
  const out: string[] = [];
  for (const entry of readdirSync(target)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    out.push(...walk(path.join(target, entry)));
  }
  return out;
}

/** Every TypeScript file of the funnel, tests and fixtures included. */
export function funnelFiles(): string[] {
  return [...FUNNEL_DIRS.flatMap((dir) => walk(path.join(APP_DIR, dir))), ...FUNNEL_EXTRA_FILES.map((file) => path.join(APP_DIR, file))].sort();
}

/** The funnel's production files (no tests, no test fixtures). */
export function funnelProductionFiles(): string[] {
  return funnelFiles().filter((file) => !isTestFile(file));
}

export const relative = (file: string) => path.relative(APP_DIR, file).split(path.sep).join('/');

export const read = (file: string) => readFileSync(file, 'utf8');

/** The file's code without comments: the text of every token the parser found (comments are trivia). */
export function withoutComments(fileName: string, text: string): string {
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

/** Code of a file, comments removed. */
export const codeOf = (file: string) => withoutComments(file, read(file));

/** `relative path: matches` for every file whose code matches `pattern`. */
export function offenders(files: string[], pattern: RegExp, code: (file: string) => string = codeOf): string[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const out: string[] = [];
  for (const file of files) {
    const found = code(file).match(new RegExp(pattern.source, flags));
    if (found) out.push(`${relative(file)}: ${[...new Set(found)].join(' | ')}`);
  }
  return out;
}
