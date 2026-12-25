import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type LivePrices = { currency: string; monthlyAmount: number; annualAmount: number } | null;
const { getAppCalls, live } = vi.hoisted(() => ({
  getAppCalls: [] as Array<Record<string, unknown>>,
  live: { prices: null as { currency: string; monthlyAmount: number; annualAmount: number } | null, calls: 0 },
}));

// The landing page reads the live web prices (Stripe) on the server; tests never reach Stripe.
vi.mock('@/lib/billing/web-prices', () => ({
  publicWebPrices: async () => {
    live.calls += 1;
    return live.prices;
  },
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' }),
}));
vi.mock('@/components/app-links/QrCode', () => ({
  QrCode: ({ value }: { value: string }) => <div data-testid="qr" data-value={value} />,
}));
vi.mock('@/components/app-links/AppBanner', () => ({ AppBanner: () => null }));
vi.mock('@/components/app-links/GetAppButton', () => ({
  GetAppButton: (p: Record<string, unknown>) => {
    getAppCalls.push(p);
    return <a href="/get">{String(p.label ?? 'Get the app')}</a>;
  },
}));
vi.mock('@/components/app-links/StoreBadge', () => ({
  StoreBadge: ({ store, href }: { store: string; href: string }) => <a data-testid={`badge-${store}`} href={href} />,
}));
vi.mock('@/components/landing/LandingNav', () => ({ LandingNav: () => null, WebCta: () => <a href="/register">Use it on the web</a> }));
vi.mock('@/components/landing/HeroPhones', () => ({ HeroPhones: () => <div data-testid="hero-phones" /> }));
vi.mock('@/components/landing/PricingViewTracker', () => ({ PricingViewTracker: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/components/landing/Reveal', () => ({ Reveal: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import { faqItems, faqJsonLd, webPriceNote } from '../../app/components/landing/faq';
import LandingPage, { metadata } from '../../app/page';

async function renderLanding(search: Record<string, string> = {}) {
  getAppCalls.length = 0;
  render(await LandingPage({ searchParams: Promise.resolve(search) }));
}

/** Test inputs on purpose unlike any real price, so a constant in the page would be caught. */
const PRICES: LivePrices = { currency: 'usd', monthlyAmount: 876, annualAmount: 4321 };
const A_PRICE = /[$£€¥]\s?\d+[.,]\d{2}/;
const ldOf = () => JSON.parse(document.querySelector('script[type="application/ld+json"]')?.textContent ?? '{}');

beforeEach(() => {
  live.prices = PRICES;
  live.calls = 0;
});

describe('landing page', () => {
  it('carries invite and UTM params into every Get the app CTA, the store badges and the QR', async () => {
    await renderLanding({ ref: 'anki7qx', utm_source: 'meta', utm_campaign: 'htl', evil: '<x>' });
    expect(getAppCalls.length).toBe(2); // hero + final (the nav one is mocked out with LandingNav)
    for (const call of getAppCalls) {
      expect(call.params).toEqual({ ref: 'ANKI7QX', circle: null, utm: { utm_source: 'meta', utm_campaign: 'htl' } });
    }
    expect(screen.getByTestId('qr').getAttribute('data-value')).toContain('ref=ANKI7QX');
    const play = screen.getAllByTestId('badge-play_store')[0].getAttribute('href') ?? '';
    expect(decodeURIComponent(play)).toContain('fc_ref=ANKI7QX');
    expect(decodeURIComponent(play)).toContain('utm_source=meta');
  });

  it('shows the live web prices, named as web prices, and makes no social-proof claims', async () => {
    await renderLanding();
    expect(live.calls).toBe(1);
    expect(screen.getByTestId('landing-pro-annual')).toHaveTextContent('$43.21/ year');
    expect(screen.getByTestId('landing-pro-monthly')).toHaveTextContent('or $8.76 / month');
    expect(screen.getByTestId('landing-pro-price-note')).toHaveTextContent(
      'Web prices in USD. App Store and Google Play show their own prices before you subscribe.'
    );
    const text = document.body.textContent ?? '';
    // Every figure on the page is one of the two live prices: nothing is typed into the page.
    expect(new Set(text.match(new RegExp(A_PRICE, 'g')))).toEqual(new Set(['$43.21', '$8.76']));
    expect(text).not.toMatch(/testimonial|\breviews\b|\bratings?\b|\brated\b|★|\d+[kKmM]?\+? (users|downloads|people|members)|as seen in|loved by|trusted by/i);
  });

  it('prints another currency as that currency', async () => {
    live.prices = { currency: 'cad', monthlyAmount: 1299, annualAmount: 5499 };
    await renderLanding();
    expect(screen.getByTestId('landing-pro-annual')).toHaveTextContent('CA$54.99/ year');
    expect(screen.getByTestId('landing-pro-monthly')).toHaveTextContent('or CA$12.99 / month');
    expect(screen.getByTestId('landing-pro-price-note')).toHaveTextContent('Web prices in CAD.');
  });

  it('states no Pro price at all when the live prices cannot be read', async () => {
    live.prices = null;
    await renderLanding();
    expect(screen.queryByTestId('landing-pro-annual')).toBeNull();
    expect(screen.queryByTestId('landing-pro-monthly')).toBeNull();
    expect(screen.queryByTestId('landing-pro-price-note')).toBeNull();
    expect(screen.getByTestId('landing-pro-price-unavailable')).toHaveTextContent('The price is shown before you subscribe.');
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(A_PRICE);
    expect(JSON.stringify(ldOf())).not.toMatch(A_PRICE);
    // The rest of the page is unaffected.
    expect(text).toContain('FitCircle Pro');
    expect(faqItems(null).length).toBeGreaterThanOrEqual(10);
  });

  it('promises no fixed trial length: the length depends on the person and the store', async () => {
    await renderLanding();
    const text = document.body.textContent ?? '';
    expect(text).toContain('New subscribers may get a free trial; its length is shown before you subscribe.');
    expect(text).not.toMatch(/try (it |pro )?free for \d+ days/i);
    expect(text).not.toMatch(/\d+-day free trial/i);
  });


  it('has a canonical URL, OG and Twitter images', () => {
    expect(metadata.alternates?.canonical).toBe('/');
    expect(JSON.stringify(metadata.openGraph)).toContain('/landing/og.jpg');
    expect(JSON.stringify(metadata.twitter)).toContain('summary_large_image');
  });

  it('publishes the FAQ as FAQPage JSON-LD matching the visible questions', async () => {
    await renderLanding();
    const ld = ldOf();
    const items = faqItems(PRICES);
    expect(ld['@type']).toBe('FAQPage');
    expect(ld.mainEntity.map((q: { name: string }) => q.name)).toEqual(items.map((f) => f.q));
    for (const f of items) expect(screen.getByText(f.q)).toBeInTheDocument();
    expect(items.length).toBeGreaterThanOrEqual(10);
  });

  it('the FAQ and its JSON-LD state the same web prices as the price block, and say they are web prices', async () => {
    await renderLanding();
    const ld = ldOf();
    expect(ld).toEqual(faqJsonLd(PRICES));
    const priced = ld.mainEntity.find((q: { name: string }) => q.name === 'Is FitCircle free?').acceptedAnswer.text as string;
    expect(priced).toContain('on the web it is $8.76 a month or $43.21 a year');
    expect(priced).toContain(webPriceNote('usd'));
    expect(priced.match(new RegExp(A_PRICE, 'g'))).toEqual(['$8.76', '$43.21']);
    // The visible answer is the very same string.
    expect(document.body.textContent).toContain(priced);
    // Every other answer states no price.
    for (const q of ld.mainEntity as Array<{ name: string; acceptedAnswer: { text: string } }>) {
      if (q.name !== 'Is FitCircle free?') expect(q.acceptedAnswer.text).not.toMatch(A_PRICE);
    }
  });

  it('without live prices the FAQ answer names no figure, on the page and in the JSON-LD alike', async () => {
    live.prices = null;
    await renderLanding();
    const ld = ldOf();
    expect(ld).toEqual(faqJsonLd(null));
    const answer = ld.mainEntity.find((q: { name: string }) => q.name === 'Is FitCircle free?').acceptedAnswer.text as string;
    expect(answer).toContain('FitCircle Pro is optional, with monthly and annual plans; the price is shown before you subscribe.');
    expect(answer).not.toMatch(/\d+[.,]\d{2}/);
    expect(document.body.textContent).toContain(answer);
  });

  it('never implies a refund on cancel and never promises lifetime as always available', async () => {
    await renderLanding();
    const text = document.body.textContent ?? '';
    // Every "cancel any time" is qualified with what cancelling actually does.
    for (const m of text.matchAll(/cancel any ?time/gi)) {
      expect(text.slice(m.index, m.index + 80)).toMatch(/stop the next renewal/i);
    }
    expect(text).toMatch(/no refunds for partial periods/i);
    // Lifetime is mentioned without a figure, and only as something that is sometimes offered.
    expect(text).toMatch(/a one-time lifetime option is sold when it’s offered/);
    expect(text).not.toMatch(/unlimited AI/i);
  });
});
