import { z } from 'zod';

/**
 * A list query's `start_date` / `end_date`: a calendar day (`2026-11-30`) or,
 * as shipped iOS builds send it, an ISO instant (`2026-11-30T05:00:00Z`, from
 * ISO8601DateFormatter). Strict `.date()` rejected every iOS history fetch
 * (Vercel "Get food log entries error: Invalid date", 571 / 111 users a week).
 */
export const QueryDaySchema = z.union([z.string().date(), z.string().datetime({ offset: true })]);
