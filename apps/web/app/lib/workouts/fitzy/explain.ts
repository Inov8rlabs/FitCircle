/**
 * Deterministic explain (docs/WORKOUTS_SPEC.md §3.13): catalog content assembly (no LLM) and
 * the engine's last progression decision. Pure.
 */
import { REASON_TEXT, reasonText, type ReasonCode } from '@/lib/workouts/engine';
import type { GlobalCatalog } from '@/lib/workouts/services/library-service';
import type { ExerciseRow, ExplainResponse, ProgressDecision } from '@/lib/workouts/types';

const label = (m: string) => m.replace(/_/g, ' ');
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export function variationNames(row: Pick<ExerciseRow, 'variations'>, catalog: GlobalCatalog | null): { easier: string[]; harder: string[] } {
  const name = (slug: string) => catalog?.bySlug.get(slug)?.name ?? null;
  return {
    easier: (row.variations?.easier ?? []).map(name).filter((n): n is string => !!n),
    harder: (row.variations?.harder ?? []).map(name).filter((n): n is string => !!n),
  };
}

/** `source: catalog` — the exercise's own written content, sectioned. */
export function catalogExplain(row: ExerciseRow, catalog: GlobalCatalog | null): ExplainResponse {
  const primary = (row.primary_muscle_groups ?? []).map(label);
  const secondary = (row.secondary_muscle_groups ?? []).map(label);
  const text = primary.length
    ? `${row.name} works your ${list(primary)}${secondary.length ? `, with help from your ${list(secondary)}` : ''}.`
    : `${row.name}.`;
  const sections: ExplainResponse['sections'] = [];
  const add = (title: string, items: string[] | null) => {
    if (items && items.length) sections.push({ title, items: [...items] });
  };
  add('Steps', row.instructions);
  add('Setup', row.setup);
  add('Form cues', row.cues);
  add('Common mistakes', row.mistakes);
  add('Safety', row.safety);
  add('Breathing', row.breathing);
  const v = variationNames(row, catalog);
  if (v.easier.length) sections.push({ title: 'Easier options', items: v.easier });
  if (v.harder.length) sections.push({ title: 'Harder options', items: v.harder });
  return { text, sections, source: 'catalog' };
}

/** Pain / medical question → fixed safety answer, never the model (§8.8 "pain → stop, check with a professional"). */
export const PAIN_ANSWER_TEXT = 'Stop the exercise if it hurts. If it keeps bothering you, check with a doctor or physical therapist before you do it again.';

/** `source: catalog` — the safety answer plus the exercise's own Safety section when it has one. */
export function painExplain(row: Pick<ExerciseRow, 'safety'>): ExplainResponse {
  const sections: ExplainResponse['sections'] = row.safety?.length ? [{ title: 'Safety', items: [...row.safety] }] : [];
  return { text: PAIN_ANSWER_TEXT, sections, source: 'catalog' };
}

export const NO_DECISION_TEXT = 'No automatic change yet. Finish a session with this exercise and FitCircle sets your next target.';

/** `source: engine` — the reason text of the engine's last decision (§6.13). */
export function engineExplain(decision: ProgressDecision | null): ExplainResponse {
  if (!decision) return { text: NO_DECISION_TEXT, sections: [], source: 'engine' };
  if (!(decision.reason in REASON_TEXT)) return { text: NO_DECISION_TEXT, sections: [], source: 'engine' };
  return { text: reasonText(decision.reason as ReasonCode), sections: [], source: 'engine' };
}
