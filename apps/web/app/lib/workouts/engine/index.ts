/**
 * Deterministic workouts engine (docs/WORKOUTS_SPEC.md §4.3, §5.6, §6, §7).
 * PURE: no DB, no network, no clock reads, no randomness. Every number a
 * prescription carries (sets / reps / loads / RIR) comes from here or from
 * the plan row — never from LLM text.
 */
export * from './types';
export * from './units';
export * from './e1rm';
export * from './rules';
export * from './reasons';
export * from './dates';
export * from './progression';
export * from './prescription';
export * from './warmups';
export * from './volume';
export * from './recovery';
export * from './prs';
export * from './shorten';
export * from './substitution';
