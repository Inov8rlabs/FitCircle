/**
 * The optional body step of /start/finish (docs/CONVERSION_SPRINT_SPEC.md §5.4): what the person
 * typed, as metric values the plan engine and the profile accept. Pure.
 *
 * These values are health details. They go to the profile update (after the health-data consent)
 * and into the plan computed in the browser. They are never stored in the browser and never sent
 * to analytics or a pixel.
 */
import { bodyInRange, isFunnelSex, type FunnelBody } from './answers';

export type UnitSystem = 'metric' | 'imperial';

export interface BodyFormValues {
  units: UnitSystem;
  /** Metric: centimetres. Imperial: feet (with `heightInches`). */
  height: string;
  /** Imperial only: the inches beside the feet. Empty counts as 0. */
  heightInches: string;
  /** Metric: kilograms. Imperial: pounds. */
  weight: string;
  /** One of FUNNEL_SEX, or empty for "not answered". */
  sex: string;
}

export const EMPTY_BODY_FORM: Omit<BodyFormValues, 'units'> = { height: '', heightInches: '', weight: '', sex: '' };

export type BodyParse = { ok: true; body: FunnelBody } | { ok: false; field: 'height' | 'weight' };

const CM_PER_INCH = 2.54;
const KG_PER_POUND = 0.453592;

function numberOf(raw: string): number | null {
  const text = raw.trim().replace(',', '.');
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * Height in whole centimetres (the profile column is an integer) and weight in kilograms to one
 * decimal, when both are numbers inside the ranges the plan engine accepts. Otherwise the first
 * field that needs another look.
 */
export function parseBodyForm(values: BodyFormValues): BodyParse {
  const sex = isFunnelSex(values.sex) ? values.sex : null;
  let heightCm: number | null = null;
  if (values.units === 'metric') {
    heightCm = numberOf(values.height);
  } else {
    const feet = numberOf(values.height);
    const inches = values.heightInches.trim() === '' ? 0 : numberOf(values.heightInches);
    heightCm = feet !== null && inches !== null && inches < 12 ? (feet * 12 + inches) * CM_PER_INCH : null;
  }
  if (heightCm === null) return { ok: false, field: 'height' };
  heightCm = Math.round(heightCm);

  const rawWeight = numberOf(values.weight);
  if (rawWeight === null) return bodyInRange({ heightCm, weightKg: 70 }) ? { ok: false, field: 'weight' } : { ok: false, field: 'height' };
  const weightKg = Math.round((values.units === 'metric' ? rawWeight : rawWeight * KG_PER_POUND) * 10) / 10;

  if (bodyInRange({ heightCm, weightKg })) return { ok: true, body: { heightCm, weightKg, sex } };
  // Say which of the two is out of range (70 kg and 170 cm are the engine's reference body, always in range).
  return { ok: false, field: bodyInRange({ heightCm, weightKg: 70 }) ? 'weight' : 'height' };
}

/** The unit system to start with: US customary where it is the everyday one, metric elsewhere. */
export function defaultUnits(language: string | null | undefined): UnitSystem {
  return /-(US|LR|MM)$/i.test((language ?? '').trim()) ? 'imperial' : 'metric';
}

/** One of the two was left empty: the targets need both. */
export const BODY_FIELD_MISSING = 'Enter both your height and your weight, or skip for now.';

export const BODY_FIELD_MESSAGES: Record<'height' | 'weight', string> = {
  height: 'Check the height you entered.',
  weight: 'Check the weight you entered.',
};
