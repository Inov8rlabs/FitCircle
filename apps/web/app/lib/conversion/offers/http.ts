/**
 * Request side of the four offers endpoints (docs/CONVERSION_SPRINT_SPEC.md §4.3): the Zod bodies,
 * the caller's context, and the envelope for a refusal.
 *
 * The bodies are the contract three clients are built against (iOS, Android, the web's
 * lib/api/offers-client.ts); their request tests parse through these same schemas.
 */
import { type NextResponse } from 'next/server';
import { z } from 'zod';

import { readExperimentRequestInfo } from '@/lib/experiments/request-info';
import { fail, failFrom, ok } from '@/lib/referrals/http';

import { CLIENT_OFFER_EVENTS, OFFER_PLATFORMS, OFFER_SURFACES, UNAVAILABLE_REASONS, type OfferError, type OfferRequestContext } from './types';

export { fail, failFrom, ok };

type HeaderSource = { headers: { get(name: string): string | null } };

/** POST /api/mobile/offers/{id}/open */
export const openOfferBodySchema = z.object({
  surface: z.enum(OFFER_SURFACES),
});

/** POST /api/mobile/offers/{id}/claim */
export const claimOfferBodySchema = z.object({
  platform: z.enum(OFFER_PLATFORMS),
});

/**
 * POST /api/mobile/offers/{id}/events. `reason` is read only for `unavailable`; a report without
 * one is stored as it is and holds nothing.
 */
export const offerEventBodySchema = z.object({
  event: z.enum(CLIENT_OFFER_EVENTS),
  surface: z.enum(OFFER_SURFACES).optional(),
  reason: z.enum(UNAVAILABLE_REASONS).optional(),
});

/**
 * Platform, app version and country of the calling request: the values the pricing resolver and
 * the deadline decision are made for. Whatever the cron decided when it created a row, these are
 * the ones that count when the offer is served.
 */
export function offerContext(request: HeaderSource): OfferRequestContext {
  const info = readExperimentRequestInfo(request);
  return { platform: info.platform, appVersion: info.appVersion, country: info.ipCountry };
}

/** The JSON body, or {} when absent or unparseable (the caller's schema then refuses it with a 400). */
export async function readBody(request: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await request.json();
  } catch (error: unknown) {
    console.warn('[conversion/offers] unparseable JSON body:', error instanceof Error ? error.message : String(error));
    return {};
  }
}

/** `?peek=1`: read only. */
export function isPeek(request: { nextUrl: { searchParams: { get(name: string): string | null } } }): boolean {
  const raw = (request.nextUrl.searchParams.get('peek') ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** The answer to a caller without offer capability, and to anyone with nothing to show. */
export function noOffers(now: Date = new Date()): { serverNow: string; offers: [] } {
  return { serverNow: now.toISOString(), offers: [] };
}

/** 404 / 410 / 409 / 403 with the code the clients switch on. An expected answer, not an error to report. */
export function offerRefusal(error: OfferError): NextResponse {
  return fail(error.status, error.code, error.message);
}

/** The 404 of a caller without offer capability: to them no offer exists. */
export function offerNotFound(): NextResponse {
  return fail(404, 'OFFER_NOT_FOUND', 'Offer not found.');
}
