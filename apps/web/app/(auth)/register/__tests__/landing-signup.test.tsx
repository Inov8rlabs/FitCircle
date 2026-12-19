/**
 * /register after an ad landing page's "Start free" (?lp=<page>[&lpt=1]): page-specific copy, no
 * invented social proof, the consent-gated report, then straight to /welcome/app. Without `lp`
 * (and for invites) the existing flow to /onboarding is unchanged.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: '' as string,
  push: vi.fn(),
  register: vi.fn(async () => undefined),
  report: vi.fn(() => ({ handoff: false, counted: false })),
}));

// The global setup's next/image mock returns a plain object React can't render.
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.query),
}));
vi.mock('@/stores/auth-store', () => ({ useAuthStore: () => ({ register: h.register, isLoading: false }) }));
vi.mock('@/stores/ui-store', () => ({ useUIStore: () => ({ showToast: vi.fn() }) }));
vi.mock('@/components/ad-landing/report-landing-signup', () => ({ reportLandingSignup: (...a: unknown[]) => h.report(...(a as [])) }));
vi.mock('@/hooks/useAuthEmailField', () => ({
  EMAIL_INPUT_ATTRS: {},
  EmailSuggestionChip: () => null,
  useAuthEmailField: () => ({ resolveForSubmit: (v: string) => v, onChange: () => {}, onBlur: () => {}, hint: null, applySuggestion: () => {} }),
}));
vi.mock('@/components/legal/TermsModal', () => ({ TermsModal: () => null }));
vi.mock('@/components/legal/PrivacyModal', () => ({ PrivacyModal: () => null }));

import RegisterPage from '../page';

async function fillAndSubmit() {
  fireEvent.change(screen.getByPlaceholderText('Enter your full name'), { target: { value: 'Test Person' } });
  fireEvent.change(document.getElementById('birthYear')!, { target: { value: '1990' } });
  fireEvent.change(screen.getByTestId('register-email'), { target: { value: 'person@example.test' } });
  fireEvent.change(document.querySelector('input[name="password"]')!, { target: { value: 'correct-horse-9' } });
  fireEvent.click(document.getElementById('terms')!);
  await act(async () => {
    fireEvent.submit(document.querySelector('form')!);
  });
}

beforeEach(() => {
  h.push.mockClear();
  h.register.mockClear();
  h.report.mockClear();
  sessionStorage.clear();
  document.cookie = 'fc_ref=;max-age=0;path=/';
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

describe('register after "Start free"', () => {
  it('shows the page’s next step and no invented social proof', () => {
    h.query = 'lp=food_log&lpt=1';
    render(<RegisterPage />);
    expect(screen.getByTestId('register-landing-subtitle').textContent).toContain('snap your first meal');
    expect(screen.getByTestId('register-landing-steps').textContent).toContain('First meal');
    expect(document.body.textContent).not.toMatch(/thousands/i);
  });

  it('reports the sign-up (page + tagged) and goes to /welcome/app, with the web onboarding next', async () => {
    h.query = 'lp=food_log&lpt=1';
    render(<RegisterPage />);
    await fillAndSubmit();
    await waitFor(() => expect(h.register).toHaveBeenCalledTimes(1));
    expect(h.report).toHaveBeenCalledWith('food_log', true);
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/welcome/app?next=%2Fonboarding'));
  });

  it('an untagged landing visit reports tagged=false', async () => {
    h.query = 'lp=new_year';
    render(<RegisterPage />);
    await fillAndSubmit();
    await waitFor(() => expect(h.report).toHaveBeenCalledWith('new_year', false));
  });

  it('an unknown lp is ignored: ordinary copy and the ordinary flow', async () => {
    h.query = 'lp=jane%40example.com&lpt=1';
    render(<RegisterPage />);
    expect(screen.queryByTestId('register-landing-subtitle')).toBeNull();
    await fillAndSubmit();
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/onboarding'));
    expect(h.report).not.toHaveBeenCalled();
  });

  it('without lp nothing changes', async () => {
    h.query = '';
    render(<RegisterPage />);
    expect(document.body.textContent).not.toMatch(/thousands/i);
    await fillAndSubmit();
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/onboarding'));
    expect(h.report).not.toHaveBeenCalled();
  });

  it('an invite return URL still wins over the landing handoff (the report still runs)', async () => {
    h.query = 'lp=new_year&returnUrl=%2Fjoin%2FABCD1234';
    render(<RegisterPage />);
    await fillAndSubmit();
    await waitFor(() => expect(h.push).toHaveBeenCalledWith('/onboarding?returnUrl=%2Fjoin%2FABCD1234'));
    expect(h.report).toHaveBeenCalledWith('new_year', false);
  });
});
