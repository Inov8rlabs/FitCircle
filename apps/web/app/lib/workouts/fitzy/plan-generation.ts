/**
 * Plan generation pipeline (docs/WORKOUTS_SPEC.md §8.3–§8.5): attempt 1 → parse → auto-repair →
 * validate → (errors) attempt 2 with the problems listed → (still invalid / both errored) fallback
 * template. The model call is injectable so the live eval and unit tests run this exact code.
 */
import type { AiUsageContext } from '@/lib/ai/usage';
import { generateWithFallback, type AttemptInfo, type GenerationResult, type ModelCall } from '@/lib/fitzy/models';
import { stripEmoji } from '@/lib/text/strip-emoji';
import type { ProposePlanOutput } from '@/lib/workouts/schemas';
import type { GlobalCatalog } from '@/lib/workouts/services/library-service';
import type { PlanBuild } from '@/lib/workouts/services/plans-build';
import type { TemplateKey, ValidationError } from '@/lib/workouts/types';

import { FALLBACK_RATIONALE, fallbackBuild, outputToBuild, repairVolumeCap, type FitzyPlanCtx } from './plan-draft';
import { catalogBlock, catalogCandidates, needsClearanceLine, parsePlanOutput, planCall, planRequirements, withClearance } from './prompts';
import { trainableFloors, validatePlan } from './validator';

export type Generate = (call: ModelCall & { primary: string; usage?: AiUsageContext; onAttempt?: (a: AttemptInfo) => void }) => Promise<GenerationResult>;

export interface PlanGenerationInput {
  catalog: GlobalCatalog;
  ctx: FitzyPlanCtx;
  trainingContext: string;
  request?: string | null;
  revision?: { previous: ProposePlanOutput; message: string } | null;
  generate?: Generate;
  usage?: AiUsageContext;
  /** Telemetry for the eval (every model attempt of every call). */
  onAttempt?: (attempt: 1 | 2, a: AttemptInfo) => void;
}

export interface PlanAttemptLog {
  attempt: 1 | 2;
  model: string | null;
  parsed: boolean;
  ok: boolean;
  error: string | null;
  errors: ValidationError[];
}

export interface PlanGenerationResult {
  build: PlanBuild;
  rationale: string;
  fallback: boolean;
  fallbackKey: TemplateKey | null;
  attempts: number;
  /** Errors of the last failed attempt (empty when attempt 1 was valid). */
  errors: ValidationError[];
  model: string | null;
  log: PlanAttemptLog[];
  /** The model output the plan came from (null for fallback). */
  output: ProposePlanOutput | null;
}

export async function generatePlan(input: PlanGenerationInput): Promise<PlanGenerationResult> {
  const generate: Generate = input.generate ?? ((c) => generateWithFallback(c));
  const { ctx, catalog } = input;
  const candidates = catalogCandidates(catalog, ctx);
  const volumeFloors = trainableFloors(candidates);
  const callInput = {
    trainingContext: input.trainingContext,
    catalog: catalogBlock(candidates),
    requirements: planRequirements(ctx, volumeFloors),
    request: input.request ?? null,
    revision: input.revision ?? null,
  };
  const clearance = needsClearanceLine(ctx, [input.request, input.revision?.message].filter(Boolean).join(' '));
  const log: PlanAttemptLog[] = [];
  let retry: { previousText: string; errors: ValidationError[] } | undefined;
  let lastErrors: ValidationError[] = [];

  for (const attempt of [1, 2] as const) {
    let res: GenerationResult | null = null;
    try {
      res = await generate({ ...planCall(callInput, retry), usage: input.usage, onAttempt: (a) => input.onAttempt?.(attempt, a) });
    } catch (err) {
      log.push({ attempt, model: null, parsed: false, ok: false, error: (err as Error)?.message ?? String(err), errors: [] });
      retry = undefined; // nothing to show the model: plain retry
      continue;
    }
    const parsed = parsePlanOutput(res.text);
    if (!parsed.ok) {
      lastErrors = parsed.errors;
      log.push({ attempt, model: res.model, parsed: false, ok: false, error: null, errors: parsed.errors });
      retry = { previousText: res.text, errors: parsed.errors };
      continue;
    }
    const out = parsed.value;
    const { build, repairs } = outputToBuild(out, catalog, ctx);
    if (ctx.goal !== 'build_habit') repairs.push(...repairVolumeCap(build, ctx));
    const rationale = stripEmoji(out.rationale.trim());
    const v = validatePlan(build, ctx, { structural: true, volumeFloors, texts: [build.name, rationale, ...build.days.map((d) => d.name)] });
    if (v.ok) {
      log.push({ attempt, model: res.model, parsed: true, ok: true, error: null, errors: repairs });
      return {
        build,
        rationale: withClearance(rationale, clearance),
        fallback: false,
        fallbackKey: null,
        attempts: attempt,
        errors: [],
        model: res.model,
        log,
        output: out,
      };
    }
    lastErrors = [...repairs, ...v.errors];
    log.push({ attempt, model: res.model, parsed: true, ok: false, error: null, errors: lastErrors });
    retry = { previousText: res.text, errors: lastErrors };
  }

  const fb = fallbackBuild(catalog, ctx);
  return {
    build: fb.build,
    rationale: withClearance(FALLBACK_RATIONALE, clearance),
    fallback: true,
    fallbackKey: fb.key,
    attempts: log.length,
    errors: lastErrors,
    model: log.map((l) => l.model).filter(Boolean).pop() ?? null,
    log,
    output: null,
  };
}
