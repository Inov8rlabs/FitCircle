/** Small route helpers for the Fitzy workout / proposals routes. */
import { z } from 'zod';

export const idParamSchema = z.object({ id: z.string().uuid() });
