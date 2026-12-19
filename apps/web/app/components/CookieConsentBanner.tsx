'use client';

import { motion, AnimatePresence } from 'framer-motion';
import { Shield, BarChart3, Megaphone, ChevronDown, ChevronUp } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useState, useEffect, useRef } from 'react';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { CHATGPT_CAMPAIGNS } from '@/lib/ad-landing/campaigns';
import { applyMarketingConsent } from '@/lib/ad-landing/oppref';
import { analytics, announceConsentChange } from '@/lib/analytics';
import { createBrowserSupabase } from '@/lib/supabase';

interface ConsentPreferences {
  essential: boolean; // Always true, cannot be disabled
  analytics: boolean;
  marketing: boolean;
}

const COOKIE_NAME = 'fc_consent';
const COOKIE_EXPIRY_DAYS = 365;
const CONSENT_VERSION = 'privacy-policy-v1.0';

/** Paid-ad landing pages get the one-line banner: same choices, far less of the phone screen. */
const AD_LANDING_PATHS: ReadonlySet<string> = new Set(Object.values(CHATGPT_CAMPAIGNS).map((c) => c.path));
/** CSS variable with the open banner's height, so bottom-pinned UI (StickyStoreBar) can sit above it. */
const BANNER_HEIGHT_VAR = '--fc-consent-h';

// Simple cookie utilities
const setCookie = (name: string, value: string, days: number) => {
  const expires = new Date();
  expires.setTime(expires.getTime() + days * 24 * 60 * 60 * 1000);
  const isSecure = window.location.protocol === 'https:';
  const secureFlag = isSecure ? ';secure' : '';
  document.cookie = `${name}=${value};expires=${expires.toUTCString()};path=/;samesite=strict${secureFlag}`;
};

const getCookie = (name: string): string | null => {
  const nameEQ = name + '=';
  const ca = document.cookie.split(';');
  for (let i = 0; i < ca.length; i++) {
    let c = ca[i];
    while (c.charAt(0) === ' ') c = c.substring(1, c.length);
    if (c.indexOf(nameEQ) === 0) return c.substring(nameEQ.length, c.length);
  }
  return null;
};

export function CookieConsentBanner() {
  const [showBanner, setShowBanner] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [preferences, setPreferences] = useState<ConsentPreferences>({
    essential: true,
    analytics: false,
    marketing: false,
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pathname = usePathname();
  const compact = AD_LANDING_PATHS.has(pathname ?? '') && !showDetails;
  const bannerRef = useRef<HTMLDivElement>(null);

  // Publish the banner's height while it is open (0 when closed).
  useEffect(() => {
    const root = document.documentElement;
    const el = bannerRef.current;
    if (!showBanner || !el) {
      root.style.setProperty(BANNER_HEIGHT_VAR, '0px');
      return;
    }
    const publish = () => root.style.setProperty(BANNER_HEIGHT_VAR, `${el.offsetHeight}px`);
    publish();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(publish) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      root.style.setProperty(BANNER_HEIGHT_VAR, '0px');
    };
  }, [showBanner]);

  useEffect(() => {
    // Check if user has already made a choice
    const consentCookie = getCookie(COOKIE_NAME);

    // Check for Global Privacy Control (GPC)
    const gpcEnabled = (navigator as any).globalPrivacyControl === true;

    if (!consentCookie) {
      if (gpcEnabled) {
        // Honor GPC signal - automatically reject non-essential cookies
        handleRejectAll(true);
      } else {
        // First visit - show banner
        setTimeout(() => {
          setShowBanner(true);
        }, 500);
      }
    } else {
      // Load preferences from cookie
      try {
        const saved = JSON.parse(decodeURIComponent(consentCookie));
        setPreferences(saved);
        initializeScripts(saved);
      } catch (e) {
        // Invalid cookie, show banner
        console.error('Invalid consent cookie, showing banner:', e);
        setShowBanner(true);
      }
    }
  }, []);

  const saveConsent = async (
    prefs: ConsentPreferences,
    method: 'banner' | 'settings' | 'gpc',
    gpcSignal: boolean = false
  ) => {
    setIsSubmitting(true);

    try {
      // Save to cookie (client-side, immediate)
      const cookieValue = encodeURIComponent(JSON.stringify(prefs));
      setCookie(COOKIE_NAME, cookieValue, COOKIE_EXPIRY_DAYS);

      // Save to database (server-side, audit trail)
      const supabase = createBrowserSupabase();
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (user) {
        // Store consent record for each type
        const consentRecords = Object.entries(prefs).map(([type, given]) => ({
          user_id: user.id,
          consent_type: type,
          consent_given: given,
          consent_version: CONSENT_VERSION,
          consent_text: getConsentText(type),
          consent_method: method,
          gpc_signal: gpcSignal,
          expires_at: new Date(Date.now() + COOKIE_EXPIRY_DAYS * 24 * 60 * 60 * 1000).toISOString(),
        }));

        await supabase.from('user_consent').insert(consentRecords);

        // Update privacy settings
        await supabase.from('privacy_settings').upsert({
          user_id: user.id,
          analytics_enabled: prefs.analytics,
          marketing_enabled: prefs.marketing,
          gpc_honored: gpcSignal,
          gpc_detected_at: gpcSignal ? new Date().toISOString() : null,
        });
      }

      // Initialize scripts based on consent
      initializeScripts(prefs);
      setShowBanner(false);
    } catch (error) {
      console.error('Error saving consent:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  const initializeScripts = (prefs: ConsentPreferences) => {
    // Analytics providers start only on consent; revoking opts them all out.
    analytics.setOptOut(!prefs.analytics);
    // Marketing: the ad landing pages load the OpenAI ads pixel and keep the ad click id only
    // with marketing consent; withdrawing it deletes the stored click id.
    applyMarketingConsent(prefs.marketing);
    announceConsentChange(prefs);
  };

  const handleAcceptAll = () => {
    const prefs = { essential: true, analytics: true, marketing: true };
    void saveConsent(prefs, 'banner');
  };

  const handleRejectAll = (gpcSignal: boolean = false) => {
    const prefs = { essential: true, analytics: false, marketing: false };
    void saveConsent(prefs, gpcSignal ? 'gpc' : 'banner', gpcSignal);
  };

  const handleSavePreferences = () => {
    void saveConsent(preferences, 'banner');
  };

  if (!showBanner) return null;

  return (
    <AnimatePresence>
      {showBanner && (
        <motion.div
          initial={{ y: 100, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 100, opacity: 0 }}
          transition={{ type: 'spring', damping: 25, stiffness: 200 }}
          ref={bannerRef}
          data-testid="cookie-consent-banner"
          data-compact={compact ? 'true' : 'false'}
          className={`fixed bottom-0 left-0 right-0 z-50 ${compact ? 'p-2 sm:p-4' : 'p-3 sm:p-6'}`}
        >
          <div className="max-w-7xl mx-auto">
            <div className="bg-gradient-to-br from-slate-900/98 via-slate-900/95 to-slate-800/98 backdrop-blur-xl rounded-2xl border border-slate-700/50 shadow-2xl overflow-hidden">
              {/* Header Section */}
              <div className={compact ? 'p-3' : 'p-4 sm:p-6'}>
                <div className={compact ? 'flex items-center gap-3' : 'flex flex-col gap-4'}>
                  <div className="flex-1 min-w-0">
                    {!compact && (
                      <h3 className="text-base sm:text-lg font-semibold text-white mb-2 flex items-center gap-2">
                        <Shield className="h-4 w-4 text-cyan-400 flex-shrink-0" />
                        We value your privacy
                      </h3>
                    )}
                    <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                      {compact
                        ? 'We use cookies for analytics and to measure our ads.'
                        : 'We use cookies to enhance your experience and analyze site usage. Essential cookies are required for the site to function.'}{' '}
                      <button
                        onClick={() => setShowDetails(!showDetails)}
                        className="text-cyan-400 hover:text-cyan-300 underline underline-offset-2 transition-colors inline-flex items-center gap-1"
                      >
                        Customize
                        {showDetails ? (
                          <ChevronUp className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                      </button>
                    </p>
                  </div>

                  {/* Action Buttons - Full width on mobile */}
                  <div className={compact ? 'flex shrink-0 gap-2' : 'flex gap-2 w-full sm:w-auto'}>
                    <Button
                      onClick={() => handleRejectAll()}
                      variant="outline"
                      disabled={isSubmitting}
                      size="sm"
                      className="flex-1 sm:flex-initial border-slate-600 text-slate-300 hover:bg-slate-800 hover:text-white transition-all text-xs sm:text-sm"
                    >
                      Reject
                    </Button>
                    <Button
                      onClick={() => handleAcceptAll()}
                      disabled={isSubmitting}
                      size="sm"
                      className="flex-1 sm:flex-initial bg-gradient-to-r from-cyan-500 to-purple-500 hover:from-cyan-600 hover:to-purple-600 text-white font-semibold transition-all text-xs sm:text-sm"
                    >
                      {isSubmitting ? 'Saving...' : 'Accept'}
                    </Button>
                  </div>
                </div>
              </div>

              {/* Detailed Settings */}
              <AnimatePresence>
                {showDetails && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.3 }}
                    className="border-t border-slate-700/50 bg-slate-900/50"
                  >
                    <div className="p-4 sm:p-6 lg:p-8 space-y-4 sm:space-y-5">
                      {/* Essential Cookies */}
                      <div className="flex items-start justify-between gap-3 p-3 sm:p-4 rounded-xl bg-slate-800/30 border border-slate-700/30">
                        <div className="flex items-start gap-2 sm:gap-3 flex-1 min-w-0">
                          <Shield className="h-4 w-4 sm:h-5 sm:w-5 text-green-400 mt-0.5 flex-shrink-0" />
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-white mb-1 text-sm sm:text-base">Essential</p>
                            <p className="text-xs text-slate-400 leading-relaxed">
                              Required for the site to function.
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center flex-shrink-0">
                          <Switch checked={true} disabled className="opacity-50 scale-90 sm:scale-100" />
                          <span className="hidden sm:inline ml-2 text-xs text-green-400 font-medium whitespace-nowrap">Always On</span>
                        </div>
                      </div>

                      {/* Analytics Cookies */}
                      <div className="flex items-start justify-between gap-3 p-3 sm:p-4 rounded-xl bg-slate-800/30 border border-slate-700/30 hover:border-indigo-500/30 transition-colors">
                        <div className="flex items-start gap-2 sm:gap-3 flex-1 min-w-0">
                          <BarChart3 className="h-4 w-4 sm:h-5 sm:w-5 text-indigo-400 mt-0.5 flex-shrink-0" />
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-white mb-1 text-sm sm:text-base">Analytics</p>
                            <p className="text-xs text-slate-400 leading-relaxed">
                              Help us improve your experience.
                            </p>
                          </div>
                        </div>
                        <Switch
                          checked={preferences.analytics}
                          onCheckedChange={(checked) =>
                            setPreferences({ ...preferences, analytics: checked })
                          }
                          className="flex-shrink-0 scale-90 sm:scale-100"
                        />
                      </div>

                      {/* Marketing Cookies */}
                      <div className="flex items-start justify-between gap-3 p-3 sm:p-4 rounded-xl bg-slate-800/30 border border-slate-700/30 hover:border-orange-500/30 transition-colors">
                        <div className="flex items-start gap-2 sm:gap-3 flex-1 min-w-0">
                          <Megaphone className="h-4 w-4 sm:h-5 sm:w-5 text-orange-400 mt-0.5 flex-shrink-0" />
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-white mb-1 text-sm sm:text-base">Marketing</p>
                            <p className="text-xs text-slate-400 leading-relaxed">
                              Measure our ads, such as the OpenAI pixel on our ChatGPT ad pages and the sign-up that follows.
                            </p>
                          </div>
                        </div>
                        <Switch
                          checked={preferences.marketing}
                          onCheckedChange={(checked) =>
                            setPreferences({ ...preferences, marketing: checked })
                          }
                          className="flex-shrink-0 scale-90 sm:scale-100"
                        />
                      </div>

                      {/* Save Preferences Button */}
                      <div className="flex flex-col sm:flex-row justify-between items-stretch sm:items-center gap-3 pt-2">
                        <a
                          href="/privacy"
                          target="_blank"
                          className="text-xs text-cyan-400 hover:text-cyan-300 underline underline-offset-2 text-center sm:text-left"
                        >
                          Privacy Policy
                        </a>
                        <Button
                          onClick={() => handleSavePreferences()}
                          disabled={isSubmitting}
                          size="sm"
                          className="w-full sm:w-auto bg-gradient-to-r from-purple-500 to-indigo-500 hover:from-purple-600 hover:to-indigo-600 text-white font-semibold transition-all shadow-lg shadow-purple-500/20 text-xs sm:text-sm"
                        >
                          {isSubmitting ? 'Saving...' : 'Save Preferences'}
                        </Button>
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function getConsentText(type: string): string {
  const texts = {
    essential: 'Cookies necessary for authentication, security, and core functionality',
    analytics: 'Cookies to track usage patterns and improve user experience (Amplitude Analytics, Session Replay)',
    marketing: 'Cookies and pixels that measure our ad campaigns (OpenAI ChatGPT ads pixel, ad click id, sign-ups from our ad pages)',
  };
  return texts[type as keyof typeof texts] || '';
}
