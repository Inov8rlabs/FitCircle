/** Runs FitzyService.resolveMeta (the production chip/action filter) for a raw META block. */
import { FitzyService } from '@/lib/services/fitzy-service';

export function resolveMetaForTest(metaRaw: string, workoutActions: boolean): string[] {
  return FitzyService.resolveMeta(
    { userMessage: 'what should I train today?', growthAllowed: false, circleId: undefined, workoutActions },
    { answer: 'Here is an idea.', metaRaw, tripped: false }
  ).actions.map((a) => a.type);
}
