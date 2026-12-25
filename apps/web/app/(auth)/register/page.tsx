'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { motion } from 'framer-motion';
import {
  Mail,
  Lock,
  User,
  ArrowRight,
  Eye,
  EyeOff,
  Sparkles,
  Trophy,
  Users,
  TrendingUp,
  Check,
  Loader2,
} from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState, useEffect, useMemo, useCallback, Suspense } from 'react';
import { useForm } from 'react-hook-form';
import * as z from 'zod';

import { reportLandingSignup } from '@/components/ad-landing/report-landing-signup';
import { PrivacyModal } from '@/components/legal/PrivacyModal';
import { TermsModal } from '@/components/legal/TermsModal';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { LogoIcon } from '@/components/ui/logo';
import { EMAIL_INPUT_ATTRS, EmailSuggestionChip, useAuthEmailField } from '@/hooks/useAuthEmailField';
import { useFormPersistence } from '@/hooks/useFormPersistence';
import { parseLandingParam, parseLandingTagged } from '@/lib/ad-landing/signup-handoff';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { FUNNEL_FINISH_PATH, FUNNEL_FLOW, FUNNEL_READY_PATH, isFunnelFlow } from '@/lib/funnel/links';
import { normalizeCode } from '@/lib/referrals/links';
import type { ReferralPreview } from '@/lib/referrals/types';
import {
  inviterFirstName,
  postSignupReturnUrl,
  readPendingInviteFromCookieHeader,
  rewardLine,
} from '@/lib/referrals/web';
import { AGE_REQUIREMENT_MESSAGE, isUnderMinimumAgeByYear } from '@/lib/validation/age-requirement';
import { useAuthStore } from '@/stores/auth-store';
import { useUIStore } from '@/stores/ui-store';

const registerSchema = z.object({
  // Checked (and cleaned) by useAuthEmailField: keyboard artefacts like
  // `gmail com` are fixed, a likely typo is flagged once.
  email: z.string(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  name: z.string().min(2, 'Name must be at least 2 characters'),
  termsAccepted: z.boolean().refine((val) => val === true, {
    message: 'You must accept the terms and conditions',
  }),
  // Neutral 18+ gate (docs/PRIVACY_COMPLIANCE_SPEC.md §5): a plain year picker, no hint at the cut-off.
  birthYear: z
    .string()
    .regex(/^\d{4}$/, 'Please select your year of birth')
    .refine((v) => !isUnderMinimumAgeByYear(Number(v)), { message: AGE_REQUIREMENT_MESSAGE }),
});

const CURRENT_YEAR = new Date().getFullYear();
const BIRTH_YEARS = Array.from({ length: 101 }, (_, i) => String(CURRENT_YEAR - i));

type RegisterFormData = z.infer<typeof registerSchema>;

const benefits = [
  { icon: Sparkles, text: 'Log meals with a photo' },
  { icon: Users, text: 'Check in with friends in a circle' },
  { icon: Trophy, text: 'Take on challenges together' },
  { icon: TrendingUp, text: 'See your progress add up' },
];

/** After "Start free" on an ad landing page: what comes next, in that page's words. */
const LANDING_NEXT_STEP: Record<string, { text: string; label: string }> = {
  food_log: { text: 'snap your first meal', label: 'First meal' },
  new_year: { text: 'start your circle', label: 'Your circle' },
  workouts: { text: 'get your workout plan', label: 'Your plan' },
};

const FORM_STORAGE_KEY = 'fitcircle_signup_form';

// Only honor a returnUrl when it's a same-origin relative path to avoid open
// redirects. It must start with a single "/" (not "//" or "/\" which are
// protocol-relative) and must not contain a scheme (e.g. "https:").
function safeReturnUrl(value: string | null): string {
  if (!value) return '/dashboard';
  if (!value.startsWith('/')) return '/dashboard';
  if (value.startsWith('//') || value.startsWith('/\\')) return '/dashboard';
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '/dashboard';
  return value;
}

function RegisterForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryRef = searchParams.get('ref');
  const queryCircle = searchParams.get('circle');
  // Came from an ad landing page's "Start free" (?lp=<page>[&lpt=1]): page key + tagged flag only.
  const landing = parseLandingParam(searchParams.get('lp'));
  const landingTagged = landing ? parseLandingTagged(searchParams.get('lpt')) : false;
  // Came from the web funnel's Blueprint reveal (?flow=funnel, docs/CONVERSION_SPRINT_SPEC.md §5.4).
  const funnel = isFunnelFlow(searchParams.get('flow'));
  const [invite, setInvite] = useState<{ ref: string | null; circle: string | null } | null>(null);
  const [invitePreview, setInvitePreview] = useState<ReferralPreview | null>(null);
  // Circle invites land back on /join/{circle} after onboarding so the new member can join.
  const returnUrl = searchParams.get('returnUrl') ?? postSignupReturnUrl(invite?.circle, invite?.ref);
  const { register: registerUser, isLoading } = useAuthStore();
  const { showToast } = useUIStore();
  const [showPassword, setShowPassword] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    getValues,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<RegisterFormData>({
    resolver: zodResolver(registerSchema),
    defaultValues: {
      name: '',
      email: '',
      password: '',
      termsAccepted: false,
      birthYear: '',
    },
  });

  const setEmail = useCallback(
    (value: string) => setValue('email', value, { shouldDirty: true }),
    [setValue]
  );
  const emailField = useAuthEmailField('sign_up', setEmail);

  const name = watch('name');
  const email = watch('email');
  const termsAccepted = watch('termsAccepted');
  const password = watch('password', '');

  // Draft persistence (sessionStorage). The password is never part of the
  // draft: only name, email and the terms checkbox are saved.
  const draft = useMemo(() => ({ name, email, termsAccepted }), [name, email, termsAccepted]);
  const { loadForm, clearForm } = useFormPersistence(FORM_STORAGE_KEY, draft, {
    enabled: true,
    clearOnUnmount: false,
  });

  // Pending invite: ?ref=&circle= (propagated from the landing page) or the fc_ref cookie.
  useEffect(() => {
    const fromQuery =
      queryRef || queryCircle
        ? { ref: queryRef ? normalizeCode(queryRef) : null, circle: queryCircle ? normalizeCode(queryCircle) : null }
        : null;
    const cookie = fromQuery ? null : readPendingInviteFromCookieHeader(document.cookie);
    const pending = fromQuery ?? (cookie ? { ref: cookie.ref, circle: cookie.circle } : null);
    if (!pending) return;
    setInvite(pending);
    const code = pending.circle ?? pending.ref;
    if (!code) return;
    const qs = new URLSearchParams({ code });
    if (pending.circle && pending.ref) qs.set('ref', pending.ref);
    fetch(`/api/referrals/preview?${qs.toString()}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (body?.data?.valid) setInvitePreview(body.data as ReferralPreview);
      })
      .catch(() => {});
  }, [queryRef, queryCircle]);

  // Load saved form data on mount
  useEffect(() => {
    const savedData = loadForm();
    if (savedData) {
      if (savedData.name) setValue('name', savedData.name);
      if (savedData.email) setValue('email', savedData.email);
      if (savedData.termsAccepted) setValue('termsAccepted', savedData.termsAccepted);
    }
  }, [loadForm, setValue]);

  // Track unsaved changes
  useEffect(() => {
    setHasUnsavedChanges(isDirty);
  }, [isDirty]);

  // Warn before leaving with unsaved changes
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsavedChanges && !isSubmitting) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedChanges, isSubmitting]);

  const onSubmit = async (data: RegisterFormData) => {
    try {
      // `flow` selects where the email-confirmation link lands (POST /api/auth/register): the
      // funnel's /start/ready in place of /onboarding. Only ever the fixed value, never a URL.
      const account: Parameters<typeof registerUser>[0] = {
        email: data.email,
        password: data.password,
        name: data.name,
        username: data.email.split('@')[0],
        invite,
        birthYear: Number(data.birthYear),
        ...(funnel ? { flow: FUNNEL_FLOW } : {}),
      };
      await registerUser(account);

      // Accept the invite: referral attribution + joining the circle of a circle
      // invite, server-side, right now (best-effort; the route also falls back to
      // the fc_ref cookie / signup metadata and never errors for a signed-in caller).
      let joinedCircleName: string | null = null;
      try {
        const res = await fetch('/api/referrals/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(invite ?? {}),
        });
        const body = await res.json().catch(() => null);
        const circleJoin = body?.data?.circleJoin;
        if (circleJoin && (circleJoin.status === 'joined' || circleJoin.status === 'rejoined')) {
          joinedCircleName = circleJoin.circle?.name ?? null;
          analytics.track(AnalyticsEvents.fitCircleJoined({ source: 'invite_link' }));
        }
      } catch {
        // never block signup on attribution
      }

      // Clear saved form data after successful registration
      clearForm();
      setHasUnsavedChanges(false);

      showToast(
        joinedCircleName ? `Account created. You're in ${joinedCircleName}!` : 'Account created successfully!',
        'success'
      );

      const inviteReturn = returnUrl && safeReturnUrl(returnUrl) !== '/dashboard';
      if (landing) {
        // Consent-gated: the handoff note for OpenAI's registration_completed on /welcome/app
        // (marketing) and the Landing Signup count (analytics). Never sent from this page.
        reportLandingSignup(landing, landingTagged);
        if (!inviteReturn && !funnel) {
          // Straight to "get the app": the app runs its own onboarding on first sign-in; the
          // web onboarding stays one tap away ("Continue on the web").
          router.push(`/welcome/app?next=${encodeURIComponent('/onboarding')}`);
          return;
        }
      }

      // Web funnel: on to the field-free page that reports the registration (the note written just
      // above is consumed there), then the Blueprint. An invite's return URL still wins.
      if (funnel && !inviteReturn) {
        router.push(FUNNEL_READY_PATH);
        return;
      }

      // New users need to complete onboarding first, but preserve returnUrl
      // only when it's a safe same-origin path to avoid open redirects.
      if (inviteReturn) {
        router.push(`/onboarding?returnUrl=${encodeURIComponent(returnUrl)}`);
      } else {
        router.push('/onboarding');
      }
    } catch (error) {
      // Email confirmation on: the account exists; the invite rides along in the
      // signup metadata + fc_ref cookie and is accepted after confirming.
      const message = error instanceof Error ? error.message : '';
      showToast(
        /check your email/i.test(message) ? message : 'Registration failed. Please try again.',
        /check your email/i.test(message) ? 'success' : 'error'
      );
    }
  };

  return (
    <>
      <TermsModal open={showTermsModal} onClose={() => setShowTermsModal(false)} />
      <PrivacyModal open={showPrivacyModal} onClose={() => setShowPrivacyModal(false)} />

      <div className="min-h-screen flex bg-canvas bg-hero-glow">
        {/* Subtle circle background decoration */}
        <div className="fixed inset-0 overflow-hidden pointer-events-none">
          <div className="absolute top-20 left-0 w-[600px] h-[600px] bg-indigo-500/5 rounded-full blur-3xl" />
          <div className="absolute top-1/3 right-0 w-[700px] h-[700px] bg-purple-500/5 rounded-full blur-3xl" />
          <div className="absolute bottom-0 left-1/3 w-[500px] h-[500px] bg-orange-500/5 rounded-full blur-3xl" />
        </div>

        {/* Left Side - Form */}
        <div className="flex-1 flex items-center justify-center px-4 sm:px-6 lg:px-8 relative z-10">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
            className="w-full max-w-md space-y-8"
          >
            {/* Logo */}
            <div className="text-center">
              <div className="inline-flex items-center justify-center mb-8">
                <LogoIcon size="lg" />
              </div>

              <h1 className="text-3xl font-bold tracking-tight text-white">
                Welcome to{' '}
                <span className="bg-gradient-to-r from-indigo-400 via-purple-400 to-orange-400 bg-clip-text text-transparent">
                  FitCircle
                </span>
              </h1>
              {funnel ? (
                <p className="mt-2 text-gray-400" data-testid="register-funnel-subtitle">
                  Create your free account to save your 21-day Blueprint.
                </p>
              ) : landing ? (
                <p className="mt-2 text-gray-400" data-testid="register-landing-subtitle">
                  Create your free account, then get the app and {LANDING_NEXT_STEP[landing].text}.
                </p>
              ) : (
                <p className="mt-2 text-gray-400">Track meals, keep a streak and stay on it with friends.</p>
              )}
              {landing && !funnel && (
                <ol className="mx-auto mt-5 flex max-w-sm items-center justify-center gap-2 text-xs font-semibold" aria-label="Steps" data-testid="register-landing-steps">
                  {['Account', 'Get the app', LANDING_NEXT_STEP[landing].label].map((label, i) => (
                    <li key={label} className="flex items-center gap-2">
                      <span
                        className={
                          i === 0
                            ? 'flex h-6 items-center gap-1.5 rounded-full bg-gradient-brand px-2.5 text-white'
                            : 'flex h-6 items-center gap-1.5 rounded-full border border-white/10 px-2.5 text-gray-400'
                        }
                        aria-current={i === 0 ? 'step' : undefined}
                      >
                        {i + 1}. {label}
                      </span>
                      {i < 2 && <span aria-hidden className="h-px w-4 bg-white/15" />}
                    </li>
                  ))}
                </ol>
              )}
            </div>

            {invitePreview?.valid && (
              <div
                data-testid="register-invite-banner"
                className="rounded-2xl border border-pink-500/30 bg-gradient-to-br from-purple-600/20 to-pink-600/20 p-4 text-center"
              >
                <p className="font-semibold text-white">
                  {inviterFirstName(invitePreview)} saved you a seat 💜
                  {invitePreview.kind === 'circle' && invitePreview.circle?.name
                    ? ` in ${invitePreview.circle.name}`
                    : ''}
                </p>
                {rewardLine(invitePreview.inviteeRewardDays) && (
                  <p className="mt-1 text-sm text-gray-300">{rewardLine(invitePreview.inviteeRewardDays)}</p>
                )}
              </div>
            )}

            {/* Registration Form */}
            <form
              noValidate
              onSubmit={(e) => {
                const cleaned = emailField.resolveForSubmit(getValues('email'));
                return handleSubmit((data) => (cleaned ? onSubmit({ ...data, email: cleaned }) : undefined))(e);
              }}
              className="space-y-4"
            >
              <div className="space-y-4">
                <div>
                  <label htmlFor="name" className="block text-sm font-medium mb-2 text-gray-300">
                    Full Name
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <User className="h-5 w-5 text-gray-500" />
                    </div>
                    <input
                      {...register('name')}
                      type="text"
                      className="block w-full pl-10 pr-3 py-3 border border-slate-700 rounded-lg bg-slate-900/50 text-white placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
                      placeholder="Enter your full name"
                    />
                  </div>
                  {errors.name && <p className="mt-1 text-sm text-red-500">{errors.name.message}</p>}
                </div>

                <div>
                  <label htmlFor="birthYear" className="block text-sm font-medium mb-2 text-gray-300">
                    Year of birth
                  </label>
                  <select
                    {...register('birthYear')}
                    id="birthYear"
                    className="block w-full px-3 py-3 border border-slate-700 rounded-lg bg-slate-900/50 text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
                  >
                    <option value="" disabled>
                      Select year
                    </option>
                    {BIRTH_YEARS.map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>
                  {errors.birthYear && <p className="mt-1 text-sm text-red-500">{errors.birthYear.message}</p>}
                </div>

                <div>
                  <label htmlFor="email" className="block text-sm font-medium mb-2 text-gray-300">
                    Email Address
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <Mail className="h-5 w-5 text-gray-500" />
                    </div>
                    <input
                      {...register('email', {
                        onChange: (e) => emailField.onChange(e.target.value),
                        onBlur: (e) => emailField.onBlur(e.target.value),
                      })}
                      {...EMAIL_INPUT_ATTRS}
                      id="email"
                      data-testid="register-email"
                      className="block w-full pl-10 pr-3 py-3 border border-slate-700 rounded-lg bg-slate-900/50 text-white placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
                      placeholder="you@example.com"
                    />
                  </div>
                  {(emailField.hint?.message ?? errors.email?.message) && (
                    <p className="mt-1 text-sm text-red-500">{emailField.hint?.message ?? errors.email?.message}</p>
                  )}
                  <EmailSuggestionChip suggestion={emailField.hint?.suggestion} onApply={emailField.applySuggestion} />
                </div>

                <div>
                  <label htmlFor="password" className="block text-sm font-medium mb-2 text-gray-300">
                    Password
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <Lock className="h-5 w-5 text-gray-500" />
                    </div>
                    <input
                      {...register('password')}
                      type={showPassword ? 'text' : 'password'}
                      className="block w-full pl-10 pr-10 py-3 border border-slate-700 rounded-lg bg-slate-900/50 text-white placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
                      placeholder="Create a secure password"
                    />
                    <button
                      type="button"
                      className="absolute inset-y-0 right-0 pr-3 flex items-center"
                      onClick={() => setShowPassword(!showPassword)}
                    >
                      {showPassword ? (
                        <EyeOff className="h-5 w-5 text-gray-500 hover:text-white transition-colors" />
                      ) : (
                        <Eye className="h-5 w-5 text-gray-500 hover:text-white transition-colors" />
                      )}
                    </button>
                  </div>
                  {errors.password && <p className="mt-1 text-sm text-red-500">{errors.password.message}</p>}

                  {/* Password requirements */}
                  <div className="mt-2 space-y-1">
                    <div className="flex items-center text-xs">
                      <Check
                        className={`w-3 h-3 mr-2 ${password?.length >= 8 ? 'text-green-400' : 'text-gray-500'}`}
                      />
                      <span className={password?.length >= 8 ? 'text-green-400' : 'text-gray-500'}>
                        At least 8 characters
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Terms */}
              <div className="space-y-2">
                <div className="flex items-start">
                  <input
                    {...register('termsAccepted')}
                    id="terms"
                    type="checkbox"
                    className="mt-0.5 rounded border-slate-700 text-indigo-500 focus:ring-indigo-500 bg-slate-900"
                  />
                  <label htmlFor="terms" className="ml-2 text-sm text-gray-400">
                    I agree to the{' '}
                    <button
                      type="button"
                      onClick={() => setShowTermsModal(true)}
                      className="text-indigo-400 hover:underline"
                    >
                      Terms of Service
                    </button>{' '}
                    and{' '}
                    <button
                      type="button"
                      onClick={() => setShowPrivacyModal(true)}
                      className="text-indigo-400 hover:underline"
                    >
                      Privacy Policy
                    </button>
                  </label>
                </div>
                {errors.termsAccepted && (
                  <p className="text-sm text-red-500">{errors.termsAccepted.message}</p>
                )}
              </div>

              <Button
                type="submit"
                fullWidth
                size="lg"
                disabled={isSubmitting || isLoading}
                loading={isSubmitting || isLoading}
                className="group bg-gradient-brand shadow-glow transition hover:brightness-110"
              >
                Create Account
                <ArrowRight className="ml-2 h-4 w-4 transition-transform group-hover:translate-x-1" />
              </Button>
            </form>

            {/* Sign In Link */}
            <div className="text-center">
              <span className="text-sm text-gray-400">
                Already have an account?{' '}
                <a
                  href={
                    returnUrl && safeReturnUrl(returnUrl) !== '/dashboard'
                      ? `/login?returnUrl=${encodeURIComponent(returnUrl)}`
                      : funnel
                        ? // An existing account picks the funnel up at its first signed-in step with a form.
                          `/login?returnUrl=${encodeURIComponent(FUNNEL_FINISH_PATH)}`
                        : '/login'
                  }
                  className="font-medium text-indigo-400 hover:underline"
                >
                  Sign in
                </a>
              </span>
            </div>
          </motion.div>
        </div>

        {/* Right Side - Hero Image/Benefits */}
        <div className="hidden lg:flex lg:flex-1 relative z-10">
          <div className="flex-1 flex items-center justify-center px-12">
            <div className="max-w-lg">
              <h2 className="text-4xl font-bold mb-6 text-white">Start Your Fitness Journey Today</h2>

              <div className="space-y-4 mb-8">
                {benefits.map((benefit, index) => {
                  const colors = [
                    { bg: 'bg-indigo-500/20', icon: 'text-indigo-400' },
                    { bg: 'bg-purple-500/20', icon: 'text-purple-400' },
                    { bg: 'bg-orange-500/20', icon: 'text-orange-400' },
                    { bg: 'bg-green-500/20', icon: 'text-green-400' },
                  ];
                  return (
                    <motion.div
                      key={index}
                      initial={{ opacity: 0, x: -20 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: index * 0.1 }}
                      className="flex items-center"
                    >
                      <div
                        className={`w-10 h-10 rounded-full ${colors[index].bg} flex items-center justify-center mr-4`}
                      >
                        <benefit.icon className={`w-5 h-5 ${colors[index].icon}`} />
                      </div>
                      <span className="text-lg text-gray-300">{benefit.text}</span>
                    </motion.div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export default function RegisterPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-canvas bg-hero-glow">
          <Loader2 className="h-8 w-8 animate-spin text-purple-400" />
        </div>
      }
    >
      <RegisterForm />
    </Suspense>
  );
}
