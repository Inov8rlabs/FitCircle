#!/usr/bin/env node
// Canonical muscle-map art (docs/WORKOUTS_SPEC.md §11.6): front + back body, one <path> per
// muscle group, `id` = the muscle_group key (19 ids, §1.1; side = §3.2 `region`). Original,
// flat two-tone art in a 100 × 220 unit space; the geometry below is the single source and was
// taken over from the iOS interim art (Features/Workouts/Shared/MuscleMap.swift) so the shipped
// iOS figure already matches. Android ports these paths (ids unchanged).
//
//   node design/muscle-map/build.mjs           write muscle-map-front.svg + muscle-map-back.svg
//   node design/muscle-map/build.mjs --check   exit 1 if either file is stale
//
// Fills: body parts `surface-1`, muscles `surface-2` (= muscle-base), seams `bg`. Clients colour
// a muscle by id: muscle-primary lime #A3E635 (100%), muscle-secondary #22C55E at 35% opacity.
// Never ship scraped ExerciseDB / GymVisual / MuscleWiki art in place of this file.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const W = 100;
const H = 220;
const TOKENS = { body: '#11162A', base: '#1A2036', seam: '#070A1A' };

const f = (n) => String(Math.round(n * 100) / 100);

/** Shapes: ellipse(cx, cy, w, h), rounded(x, y, w, h, r), polygon([[x, y], …]). */
const ellipse = (cx, cy, w, h) => ({ kind: 'ellipse', cx, cy, w, h });
const rounded = (x, y, w, h, r) => ({ kind: 'rounded', x, y, w, h, r });
const polygon = (points) => ({ kind: 'polygon', points });
const mirror = (s) => {
  if (s.kind === 'ellipse') return { ...s, cx: W - s.cx };
  if (s.kind === 'rounded') return { ...s, x: W - s.x - s.w };
  return { ...s, points: s.points.map(([x, y]) => [W - x, y]) };
};
/** A shape and its mirror image (left + right side of the body). */
const mirrored = (s) => [s, mirror(s)];

function d(s) {
  if (s.kind === 'ellipse') {
    const rx = s.w / 2;
    const ry = s.h / 2;
    return `M${f(s.cx - rx)} ${f(s.cy)}a${f(rx)} ${f(ry)} 0 1 0 ${f(2 * rx)} 0a${f(rx)} ${f(ry)} 0 1 0 ${f(-2 * rx)} 0Z`;
  }
  if (s.kind === 'rounded') {
    const r = Math.min(s.r, s.w / 2, s.h / 2);
    const { x, y, w, h } = s;
    return (
      `M${f(x + r)} ${f(y)}H${f(x + w - r)}a${f(r)} ${f(r)} 0 0 1 ${f(r)} ${f(r)}V${f(y + h - r)}` +
      `a${f(r)} ${f(r)} 0 0 1 ${f(-r)} ${f(r)}H${f(x + r)}a${f(r)} ${f(r)} 0 0 1 ${f(-r)} ${f(-r)}V${f(y + r)}a${f(r)} ${f(r)} 0 0 1 ${f(r)} ${f(-r)}Z`
    );
  }
  return `M${s.points.map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}Z`;
}
const pathD = (shapes) => [shapes].flat().map(d).join('');

const BODY_COMMON = [
  ellipse(50, 13, 16, 19), // head
  rounded(45, 20, 10, 10, 3), // neck
  ...mirrored(ellipse(18.5, 98, 7, 11)), // hands
  ...mirrored(ellipse(40, 154, 9, 9)), // knees
  ...mirrored(rounded(35.5, 204, 10, 9, 4)), // feet
  rounded(39, 92, 22, 14, 6), // pelvis
];

const SIDES = {
  front: {
    body: [...BODY_COMMON, ...mirrored(rounded(36, 158, 9, 44, 4.5))], // shins (calves are a back region)
    muscles: [
      ['side_delts', mirrored(ellipse(24.5, 37, 8, 13))],
      ['front_delts', mirrored(ellipse(31, 34, 10, 11))],
      ['chest', mirrored(rounded(35.5, 29, 14, 18, 6))],
      ['biceps', mirrored(ellipse(24, 56, 8, 19))],
      ['forearms', mirrored(polygon([[17, 67], [25, 67], [23, 92], [17.5, 92]]))],
      ['obliques', mirrored(polygon([[36, 50], [42.5, 52], [42.5, 88], [38, 90], [35, 70]]))],
      ['abs', rounded(43.5, 49, 13, 41, 4)],
      ['quads', mirrored(polygon([[33.5, 104], [46, 108], [45, 150], [36, 150], [32.5, 124]]))],
      ['adductors', mirrored(polygon([[46, 108], [49.5, 106], [49, 132], [45.5, 140]]))],
    ],
  },
  back: {
    body: [
      ...BODY_COMMON,
      ...mirrored(ellipse(22, 59, 7.5, 17)), // biceps side (a front region)
      ...mirrored(ellipse(19.5, 81, 6.5, 20)), // forearms (a front region)
      ...mirrored(rounded(37, 176, 8, 26, 4)), // lower shin
      rounded(37, 52, 26, 22, 6), // mid back behind the lats
    ],
    muscles: [
      ['traps', polygon([[50, 22], [61, 29], [57, 47], [50, 52], [43, 47], [39, 29]])],
      ['rear_delts', mirrored(ellipse(28.5, 35, 11, 11))],
      ['upper_back', mirrored(polygon([[36, 37], [43, 47], [46, 58], [38, 56], [34.5, 44]]))],
      ['lats', mirrored(polygon([[34.5, 46], [38, 57], [46, 60], [44, 74], [39, 80], [35, 64]]))],
      ['lower_back', rounded(43, 66, 14, 24, 4)],
      ['triceps', mirrored(ellipse(23, 55, 8.5, 20))],
      ['abductors', mirrored(ellipse(33.5, 101, 6, 14))],
      ['glutes', mirrored(ellipse(42.5, 103, 15, 18))],
      ['hamstrings', mirrored(polygon([[34, 112], [49, 113], [47, 150], [37, 150], [33.5, 128]]))],
      ['calves', mirrored(ellipse(41, 170, 10, 28))],
    ],
  },
};

export const MUSCLE_IDS = Object.values(SIDES).flatMap((s) => s.muscles.map(([id]) => id));

export function renderSvg(side) {
  const s = SIDES[side];
  const body = s.body.map((shape) => `    <path d="${d(shape)}"/>`).join('\n');
  const muscles = s.muscles.map(([id, shapes]) => `    <path id="${id}" d="${pathD(shapes)}"/>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- GENERATED by design/muscle-map/build.mjs — do not edit. FitCircle original art (WORKOUTS_SPEC §11.6). -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" data-side="${side}">
  <g id="body" fill="${TOKENS.body}">
${body}
  </g>
  <g id="muscles" fill="${TOKENS.base}" stroke="${TOKENS.seam}" stroke-width="0.8" stroke-linejoin="round">
${muscles}
  </g>
</svg>
`;
}

export const SVG_PATHS = { front: resolve(here, 'muscle-map-front.svg'), back: resolve(here, 'muscle-map-back.svg') };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const stale = [];
  for (const side of ['front', 'back']) {
    const body = renderSvg(side);
    const p = SVG_PATHS[side];
    if (check) {
      if (!existsSync(p) || readFileSync(p, 'utf8') !== body) stale.push(p);
    } else writeFileSync(p, body);
  }
  if (stale.length) {
    console.error(`muscle map out of date (run node design/muscle-map/build.mjs): ${stale.join(', ')}`);
    process.exit(1);
  }
  console.log(`muscle map ${check ? 'up to date' : 'written'}: ${MUSCLE_IDS.length} muscle paths`);
}
