import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string } }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: { user: typeof h.user }) => unknown) => sel({ user: h.user }),
}));

import { EmailMeLinkButton } from '../EmailMeLinkButton';
import { TextMeLink } from '../TextMeLink';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function setUA(ua: string, touch = 0) {
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(ua);
  // jsdom has no maxTouchPoints.
  Object.defineProperty(window.navigator, 'maxTouchPoints', { value: touch, configurable: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TextMeLink', () => {
  it('appears on a Mac with the link filled in', async () => {
    setUA(MAC);
    render(<TextMeLink url="https://apps.apple.com/app/id6811432467" />);
    const link = await screen.findByTestId('text-me-link');
    expect(link.getAttribute('href')).toBe(`sms:?&body=${encodeURIComponent('Get FitCircle: https://apps.apple.com/app/id6811432467')}`);
  });

  it('is absent on Windows and on an iPad that reports a Mac', () => {
    setUA(WINDOWS);
    const a = render(<TextMeLink url="https://x.test" />);
    expect(screen.queryByTestId('text-me-link')).toBeNull();
    a.unmount();
    setUA(MAC, 5);
    render(<TextMeLink url="https://x.test" />);
    expect(screen.queryByTestId('text-me-link')).toBeNull();
  });
});

describe('EmailMeLinkButton', () => {
  beforeEach(() => {
    h.user = { id: 'u-1', email: 'owner@example.test' };
  });

  it('is hidden while nobody is signed in', () => {
    h.user = null;
    render(<EmailMeLinkButton />);
    expect(screen.queryByTestId('email-me-link')).toBeNull();
  });

  it('never shows the address itself (the OpenAI pixel may run on this page)', () => {
    render(<EmailMeLinkButton />);
    expect(document.body.textContent).not.toContain('owner@example.test');
    expect(screen.getByTestId('email-me-address').textContent).toBe('Sent to the email on your account');
  });

  it('posts once with no body and shows "Sent"; further taps do nothing', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<EmailMeLinkButton />);
    const button = screen.getByTestId('email-me-link');
    await act(async () => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(button.dataset.state).toBe('sent'));
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/app-links/email', { method: 'POST', credentials: 'include' });
  });

  it('429 reads as already sent; other failures offer the QR code instead', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429 })));
    const a = render(<EmailMeLinkButton />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('email-me-link'));
    });
    await waitFor(() => expect(screen.getByTestId('email-me-link').dataset.state).toBe('limited'));
    a.unmount();

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 502 })));
    render(<EmailMeLinkButton />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('email-me-link'));
    });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/scan the code instead/));
  });
});
