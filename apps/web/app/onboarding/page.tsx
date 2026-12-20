'use client';

import { motion, AnimatePresence } from 'framer-motion';
import {
  User,
  Target,
  Activity,
  Calendar,
  ChevronRight,
  ChevronLeft,
  Check,
  Scale,
  Ruler,
  CalendarDays,
  Dumbbell,
  Loader2,
  Users,
} from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState, Suspense } from 'react';
import { toast } from 'sonner';

import Celebration from '@/components/Celebration';
import { CONSENT_COPY } from '@/components/privacy/ConsentDialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DatePicker } from '@/components/ui/date-picker';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { useEntitlements } from '@/hooks/useEntitlements';
import { useProfile } from '@/hooks/useProfile';
import { AnalyticsEvents, analytics } from '@/lib/analytics';
import { useTrackOnce } from '@/lib/analytics/react';
import { consentClient } from '@/lib/api/consent-client';
import { wave0Client } from '@/lib/api/wave0-client';
import { computeBlueprint, type BlueprintEquipment } from '@/lib/onboarding/blueprint';
import { computePlan } from '@/lib/onboarding/plan';
import { postSignupReturnUrl, readPendingInviteFromCookieHeader } from '@/lib/referrals/web';
import { spotsFilledBand, trackForGoal } from '@/lib/squads/matching';
import type { SquadJoinResult, SquadMatchPreview } from '@/lib/squads/types';
import { AGE_REQUIREMENT_MESSAGE, isUnderMinimumAge } from '@/lib/validation/age-requirement';
import { useAuthStore } from '@/stores/auth-store';


const steps = [
  {
    id: 'personal',
    title: 'Personal Information',
    description: 'Tell us a bit about yourself',
    icon: User,
  },
  {
    id: 'goals',
    title: 'Your Goals',
    description: 'What would you like to achieve?',
    icon: Target,
  },
  {
    id: 'activity',
    title: 'Activity Level',
    description: 'How active are you currently?',
    icon: Activity,
  },
  {
    id: 'preferences',
    title: 'Preferences',
    description: 'Customize your experience',
    icon: Calendar,
  },
  {
    id: 'blueprint',
    title: 'Your 21-Day Plan',
    description: 'Tailored to your equipment and weekly schedule',
    icon: Dumbbell,
  },
];

/**
 * Analytics step ids, index-aligned with `steps`. Stable ids shared with iOS/Android
 * (profile, goals, questionnaire, ...); `preferences` and `blueprint` are web steps.
 */
const ONBOARDING_STEP_IDS = ['profile', 'goals', 'questionnaire', 'preferences', 'blueprint'] as const;

const activityLevels = [
  { value: 'sedentary', label: 'Sedentary', description: 'Little to no exercise' },
  { value: 'light', label: 'Lightly Active', description: '1-3 days per week' },
  { value: 'moderate', label: 'Moderately Active', description: '3-5 days per week' },
  { value: 'very_active', label: 'Very Active', description: '6-7 days per week' },
];

const goals = [
  { value: 'weight_loss', label: 'Lose Weight', icon: Scale },
  { value: 'muscle_gain', label: 'Build Muscle', icon: Activity },
  { value: 'endurance', label: 'Improve Endurance', icon: Target },
  { value: 'health', label: 'General Health', icon: User },
];

// Only honor same-origin relative return paths — never an absolute/protocol-relative
// URL — so a crafted /onboarding?returnUrl=https://evil.com can't open-redirect.
function safeReturnUrl(value: string | null): string {
  if (!value) return '/dashboard';
  if (!value.startsWith('/')) return '/dashboard';
  if (value.startsWith('//') || value.startsWith('/\\')) return '/dashboard';
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '/dashboard';
  return value;
}

function OnboardingForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryReturnUrl = searchParams.get('returnUrl');
  const { user } = useAuthStore();
  const [inviteReturnUrl, setInviteReturnUrl] = useState<string | null>(null);
  const returnUrl = queryReturnUrl ?? inviteReturnUrl;

  // Invite fallback for signups that didn't go through /register's claim
  // (email confirmation, another browser): once signed in, ask the server to
  // accept any pending invite — it reads the landing page's fc_ref cookie or
  // the invite stored in the signup metadata, records the referral and joins
  // the circle. Circle invitees land on /join/{circle} afterwards ("You're in"
  // + get the app).
  useEffect(() => {
    if (!user) return;
    const pending = readPendingInviteFromCookieHeader(document.cookie);
    if (pending) setInviteReturnUrl(postSignupReturnUrl(pending.circle, pending.ref));
    fetch('/api/referrals/claim', { method: 'POST', credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        const circleJoin = body?.data?.circleJoin;
        if (!circleJoin?.circle?.inviteCode) return;
        if (circleJoin.status === 'joined' || circleJoin.status === 'rejoined') {
          analytics.track(AnalyticsEvents.fitCircleJoined({ source: 'invite_link' }));
        }
        setInviteReturnUrl((current) => current ?? postSignupReturnUrl(circleJoin.circle.inviteCode, null));
      })
      .catch(() => {});
  }, [user]);
  const { updateProfile, isLoading } = useProfile();
  const { entitlements } = useEntitlements();
  const blueprintEnabled = entitlements?.clientConfig?.onboardingBlueprint !== false;
  const starterCircleEnabled = entitlements?.clientConfig?.starterSquad !== false;
  const activeSteps = useMemo(() => (blueprintEnabled ? steps : steps.slice(0, 4)), [blueprintEnabled]);
  const [currentStep, setCurrentStep] = useState(0);
  const [showCelebration, setShowCelebration] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [formData, setFormData] = useState({
    // Personal
    displayName: '',
    dateOfBirth: '',
    height: '',
    weight: '',
    // Goals
    goals: [] as string[],
    targetWeight: '',
    targetDate: '',
    // Activity
    activityLevel: '',
    // Preferences
    units: 'metric',
    notifications: true,
    privacy: 'friends',
    // Explicit, unbundled health-data consent (docs/PRIVACY_COMPLIANCE_SPEC.md §3), recorded server-side.
    healthConsent: false,
    // Wave 0 21-day Blueprint
    equipment: 'home_dumbbells' as BlueprintEquipment,
    daysPerWeek: 3,
    commit21Days: true,
  });
  const [healthConsentRecorded, setHealthConsentRecorded] = useState(false);
  const [squadPreview, setSquadPreview] = useState<SquadMatchPreview | null>(null);
  const [joinedSquad, setJoinedSquad] = useState<SquadJoinResult | null>(null);
  const [joiningSquad, setJoiningSquad] = useState(false);

  const primaryGoalKey = useMemo(() => {
    const g = formData.goals[0];
    if (g === 'weight_loss') return 'lose_weight';
    if (g === 'muscle_gain') return 'build_muscle';
    if (g === 'endurance') return 'stay_active';
    return 'eat_healthier';
  }, [formData.goals]);

  const blueprintPreview = useMemo(() => {
    const hVal = parseFloat(formData.height) || 0;
    const wVal = parseFloat(formData.weight) || 0;
    const twVal = parseFloat(formData.targetWeight) || 0;
    const heightCm = hVal > 0 ? (formData.units === 'metric' ? hVal : Math.round(hVal * 2.54)) : null;
    const weightKg = wVal > 0 ? (formData.units === 'metric' ? wVal : Math.round(wVal * 0.453592 * 10) / 10) : null;
    const targetWeightKg = twVal > 0 ? (formData.units === 'metric' ? twVal : Math.round(twVal * 0.453592 * 10) / 10) : null;
    const activity = formData.activityLevel === 'moderate' ? 'active' : formData.activityLevel || null;
    const targets = computePlan({
      goal: primaryGoalKey,
      heightCm: heightCm && heightCm >= 100 && heightCm <= 250 ? heightCm : null,
      weightKg: weightKg && weightKg >= 30 && weightKg <= 300 ? weightKg : null,
      targetWeightKg: targetWeightKg && targetWeightKg >= 30 && targetWeightKg <= 300 ? targetWeightKg : null,
      activityLevel: activity,
    });
    const tz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'America/New_York';
    return computeBlueprint(
      {
        goal: primaryGoalKey,
        activityLevel: activity,
        equipment: formData.equipment,
        daysPerWeek: formData.daysPerWeek,
      },
      targets,
      tz
    );
  }, [formData.height, formData.weight, formData.targetWeight, formData.units, formData.activityLevel, formData.equipment, formData.daysPerWeek, primaryGoalKey]);

  useEffect(() => {
    if (currentStep !== 4) return;
    analytics.track(
      AnalyticsEvents.onboardingBlueprintViewed({
        goal: primaryGoalKey,
        equipment: blueprintPreview.workout.equipment,
        days_per_week: blueprintPreview.workout.daysPerWeek,
        template_key: blueprintPreview.workout.templateKey,
        surface: 'web_onboarding',
      })
    );
    const track = trackForGoal(primaryGoalKey);
    wave0Client
      .previewStarterSquad(track)
      .then((preview) => {
        setSquadPreview(preview);
        if (preview.eligible) {
          analytics.track(
            AnalyticsEvents.starterSquadPreviewed({
              track: preview.track,
              spots_filled_band: spotsFilledBand(preview.spots_filled),
              surface: 'web_onboarding',
            })
          );
        }
      })
      .catch(() => {});
  }, [currentStep, primaryGoalKey, blueprintPreview.workout.equipment, blueprintPreview.workout.daysPerWeek, blueprintPreview.workout.templateKey]);

  const handleJoinStarterSquad = async () => {
    setJoiningSquad(true);
    try {
      const res = await wave0Client.joinStarterSquad({
        track: squadPreview?.track ?? trackForGoal(primaryGoalKey),
        source: 'web_onboarding',
      });
      setJoinedSquad(res);
      analytics.track(
        AnalyticsEvents.starterSquadJoined({
          track: res.track,
          surface: 'web_onboarding',
          already_member: res.already_member,
        })
      );
      toast.success(`Joined ${res.circle_name}`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not join starter circle');
    } finally {
      setJoiningSquad(false);
    }
  };

  const progress = ((currentStep + 1) / activeSteps.length) * 100;

  useTrackOnce(AnalyticsEvents.onboardingStarted());
  useEffect(() => {
    analytics.track(
      AnalyticsEvents.onboardingStepViewed({ step_name: ONBOARDING_STEP_IDS[currentStep], step_number: currentStep + 1 })
    );
  }, [currentStep]);

  const trackStepCompleted = () =>
    analytics.track(
      AnalyticsEvents.onboardingStepCompleted({
        step_name: ONBOARDING_STEP_IDS[currentStep],
        step_number: currentStep + 1,
      })
    );

  const handleNext = async () => {
    if (currentStep === 0) {
      if (!formData.healthConsent) {
        toast.error('Please review and accept the health data consent to continue.');
        return;
      }
      // 18+ (neutral message, no hint). The server enforces it too (PUT /api/mobile/profile).
      if (formData.dateOfBirth && isUnderMinimumAge(formData.dateOfBirth)) {
        toast.error(AGE_REQUIREMENT_MESSAGE);
        return;
      }
      if (!healthConsentRecorded) {
        try {
          await consentClient.set('health_data', true);
          setHealthConsentRecorded(true);
        } catch (err) {
          toast.error(err instanceof Error ? err.message : 'We could not save your choice. Please try again.');
          return;
        }
      }
    }
    if (currentStep < activeSteps.length - 1) {
      trackStepCompleted();
      setCurrentStep(currentStep + 1);
    } else {
      // Complete onboarding - save to database
      setIsSaving(true);

      try {
        // Map activity level to fitness level
        const fitnessLevelMap: { [key: string]: 'beginner' | 'intermediate' | 'advanced' | 'expert' } = {
          'sedentary': 'beginner',
          'light': 'beginner',
          'moderate': 'intermediate',
          'very_active': 'advanced'
        };

        // Convert height and weight to numbers
        const heightValue = parseFloat(formData.height) || 0;
        const weightValue = parseFloat(formData.weight) || 0;

        const heightCm = formData.units === 'metric'
          ? heightValue
          : Math.round(heightValue * 2.54); // Convert inches to cm

        const weightKg = formData.units === 'metric'
          ? weightValue
          : Math.round(weightValue * 0.453592 * 100) / 100; // Convert lbs to kg

        // Date of birth goes through the API (18+ check server-side; migration 131 makes the
        // column server-only), never straight to the profiles table.
        if (formData.dateOfBirth) {
          const res = await fetch('/api/mobile/profile', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ dateOfBirth: formData.dateOfBirth }),
          });
          if (!res.ok) {
            const body = await res.json().catch(() => null);
            toast.error(body?.error?.code === 'AGE_REQUIREMENT' ? AGE_REQUIREMENT_MESSAGE : 'Failed to save profile. Please try again.');
            setIsSaving(false);
            return;
          }
        }

        const profileData = {
          display_name: formData.displayName,
          height_cm: heightCm,
          weight_kg: weightKg,
          goals: formData.goals,
          fitness_level: fitnessLevelMap[formData.activityLevel] || 'beginner',
          preferences: {
            units: {
              weight: formData.units === 'metric' ? 'kg' as const : 'lbs' as const,
              height: formData.units === 'metric' ? 'cm' as const : 'inches' as const,
            },
            privacy: {
              profileVisibility: formData.privacy as 'public' | 'friends' | 'private',
            },
          },
          onboarding_completed: true,
        };

        const success = await updateProfile(profileData);

        if (success) {
          if (blueprintEnabled && formData.commit21Days) {
            await wave0Client
              .saveCommitment({
                goal: primaryGoalKey,
                templateKey: blueprintPreview.workout.templateKey,
                equipment: blueprintPreview.workout.equipment,
                daysPerWeek: blueprintPreview.workout.daysPerWeek,
              })
              .then(() => {
                analytics.track(
                  AnalyticsEvents.onboardingCommitmentSaved({
                    commitment_key: blueprintPreview.commitmentKey,
                    duration_days: blueprintPreview.durationDays,
                    days_per_week: blueprintPreview.workout.daysPerWeek,
                    template_key: blueprintPreview.workout.templateKey,
                    surface: 'web_onboarding',
                  })
                );
              })
              .catch(() => {});
          }
          trackStepCompleted();
          analytics.setUserProperties({
            onboarding_completed: true,
            units_system: formData.units === 'metric' ? 'metric' : 'imperial',
            ...(formData.goals[0] ? { primary_goal: formData.goals[0] } : {}),
          });
          analytics.track(AnalyticsEvents.onboardingCompleted({ joined_circle: Boolean(joinedSquad) }));
          setShowCelebration(true);
        } else {
          toast.error('Failed to save profile. Please try again.');
          setIsSaving(false);
        }
      } catch (error) {
        console.error('Error saving profile:', error);
        toast.error('An error occurred. Please try again.');
        setIsSaving(false);
      }
    }
  };

  const handleCelebrationComplete = () => {
    // Redirect to returnUrl if provided (e.g., from invite link; those pages
    // carry their own app CTA). Otherwise offer the app first, with the
    // dashboard one tap away. Only same-origin relative paths are honored.
    const next = safeReturnUrl(returnUrl);
    router.push(next === '/dashboard' ? '/welcome/app?next=%2Fdashboard' : next);
  };

  const handleBack = () => {
    if (currentStep > 0) {
      setCurrentStep(currentStep - 1);
    }
  };

  const updateFormData = (field: string, value: any) => {
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  const toggleGoal = (goal: string) => {
    setFormData(prev => ({
      ...prev,
      goals: prev.goals.includes(goal)
        ? prev.goals.filter(g => g !== goal)
        : [...prev.goals, goal]
    }));
  };

  return (
    <>
      {showCelebration && (
        <Celebration
          onComplete={handleCelebrationComplete}
          userName={formData.displayName || user?.name || 'Champion'}
        />
      )}
      <div className="min-h-screen bg-canvas bg-hero-glow flex items-center justify-center p-4">
        <div className="w-full max-w-2xl">
        {/* Progress Bar */}
        <div className="mb-8">
          <Progress value={progress} className="h-2" />
          <div className="flex justify-between mt-2">
            {steps.map((step, index) => (
              <div
                key={step.id}
                className={`flex items-center ${
                  index <= currentStep ? 'text-primary' : 'text-muted-foreground'
                }`}
              >
                <div
                  className={`w-8 h-8 rounded-full flex items-center justify-center border-2 ${
                    index < currentStep
                      ? 'bg-primary border-primary text-primary-foreground'
                      : index === currentStep
                      ? 'border-primary'
                      : 'border-muted-foreground'
                  }`}
                >
                  {index < currentStep ? (
                    <Check className="w-4 h-4" />
                  ) : (
                    <span className="text-xs">{index + 1}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Step Content */}
        <AnimatePresence mode="wait">
          <motion.div
            key={currentStep}
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            transition={{ duration: 0.3 }}
          >
            <Card>
              <CardHeader>
                <div className="flex items-center gap-3">
                  {(() => {
                    const Icon = steps[currentStep].icon;
                    return <Icon className="w-8 h-8 text-primary" />;
                  })()}
                  <div>
                    <CardTitle>{steps[currentStep].title}</CardTitle>
                    <CardDescription>{steps[currentStep].description}</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {/* Step 1: Personal Information */}
                {currentStep === 0 && (
                  <div className="space-y-4">
                    <div className="rounded-xl border border-slate-700/60 bg-slate-900/60 p-4" data-testid="health-consent">
                      <p className="font-semibold text-white mb-1">{CONSENT_COPY.health_data.title}</p>
                      {CONSENT_COPY.health_data.body.map((p) => (
                        <p key={p} className="text-sm text-slate-300 mb-2">{p}</p>
                      ))}
                      <label className="flex items-start gap-2 text-sm text-white">
                        <input
                          type="checkbox"
                          className="mt-0.5 rounded border-slate-700 bg-slate-900"
                          checked={formData.healthConsent}
                          onChange={(e) => updateFormData('healthConsent', e.target.checked)}
                        />
                        <span>
                          {CONSENT_COPY.health_data.agree}.{' '}
                          <a href="/privacy" target="_blank" rel="noreferrer" className="text-cyan-400 hover:underline">
                            Privacy Policy
                          </a>
                        </span>
                      </label>
                      <p className="mt-2 text-xs text-slate-400">
                        FitCircle needs this to track your progress. If you prefer not to agree, you can delete your account in Settings &gt; Privacy.
                      </p>
                    </div>
                    <div>
                      <label className="text-sm font-medium mb-2 block">Display Name</label>
                      <Input
                        placeholder="How should we call you?"
                        value={formData.displayName}
                        onChange={(e) => updateFormData('displayName', e.target.value)}
                      />
                    </div>
                    <DatePicker
                      label="Date of Birth"
                      value={formData.dateOfBirth}
                      onChange={(value) => updateFormData('dateOfBirth', value)}
                      max={new Date().toISOString().split('T')[0]}
                      placeholder="Your date of birth"
                    />
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="text-sm font-medium mb-2 block">
                          Height (cm)
                        </label>
                        <div className="relative">
                          <Ruler className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                          <Input
                            type="number"
                            placeholder="170"
                            className="pl-10"
                            value={formData.height}
                            onChange={(e) => updateFormData('height', e.target.value)}
                          />
                        </div>
                      </div>
                      <div>
                        <label className="text-sm font-medium mb-2 block">
                          Weight (kg)
                        </label>
                        <div className="relative">
                          <Scale className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                          <Input
                            type="number"
                            placeholder="70"
                            className="pl-10"
                            value={formData.weight}
                            onChange={(e) => updateFormData('weight', e.target.value)}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Step 2: Goals */}
                {currentStep === 1 && (
                  <div className="space-y-4">
                    <div>
                      <label className="text-sm font-medium mb-3 block">Select Your Goals</label>
                      <div className="grid grid-cols-2 gap-3">
                        {goals.map((goal) => {
                          const Icon = goal.icon;
                          const isSelected = formData.goals.includes(goal.value);
                          return (
                            <button
                              key={goal.value}
                              onClick={() => toggleGoal(goal.value)}
                              className={`p-4 rounded-lg border-2 transition-all ${
                                isSelected
                                  ? 'border-primary bg-primary/10'
                                  : 'border-border hover:border-primary/50'
                              }`}
                            >
                              <Icon className={`w-6 h-6 mb-2 ${isSelected ? 'text-primary' : 'text-muted-foreground'}`} />
                              <p className={`text-sm font-medium ${isSelected ? 'text-primary' : ''}`}>
                                {goal.label}
                              </p>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="text-sm font-medium mb-2 block">
                          Target Weight (kg)
                        </label>
                        <Input
                          type="number"
                          placeholder="65"
                          value={formData.targetWeight}
                          onChange={(e) => updateFormData('targetWeight', e.target.value)}
                        />
                      </div>
                      <DatePicker
                        label="Target Date"
                        value={formData.targetDate}
                        onChange={(value) => updateFormData('targetDate', value)}
                        min={new Date().toISOString().split('T')[0]}
                        placeholder="When do you want to reach your goal?"
                      />
                    </div>
                  </div>
                )}

                {/* Step 3: Activity Level */}
                {currentStep === 2 && (
                  <div className="space-y-4">
                    <label className="text-sm font-medium block">How active are you?</label>
                    <div className="space-y-3">
                      {activityLevels.map((level) => (
                        <button
                          key={level.value}
                          onClick={() => updateFormData('activityLevel', level.value)}
                          className={`w-full p-4 rounded-lg border-2 text-left transition-all ${
                            formData.activityLevel === level.value
                              ? 'border-primary bg-primary/10'
                              : 'border-border hover:border-primary/50'
                          }`}
                        >
                          <p className={`font-medium ${
                            formData.activityLevel === level.value ? 'text-primary' : ''
                          }`}>
                            {level.label}
                          </p>
                          <p className="text-sm text-muted-foreground">{level.description}</p>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Step 4: Preferences */}
                {currentStep === 3 && (
                  <div className="space-y-4">
                    <div>
                      <label className="text-sm font-medium mb-3 block">Measurement Units</label>
                      <div className="grid grid-cols-2 gap-3">
                        <button
                          onClick={() => updateFormData('units', 'metric')}
                          className={`p-3 rounded-lg border-2 ${
                            formData.units === 'metric'
                              ? 'border-primary bg-primary/10'
                              : 'border-border'
                          }`}
                        >
                          <p className={formData.units === 'metric' ? 'text-primary font-medium' : ''}>
                            Metric (kg, cm)
                          </p>
                        </button>
                        <button
                          onClick={() => updateFormData('units', 'imperial')}
                          className={`p-3 rounded-lg border-2 ${
                            formData.units === 'imperial'
                              ? 'border-primary bg-primary/10'
                              : 'border-border'
                          }`}
                        >
                          <p className={formData.units === 'imperial' ? 'text-primary font-medium' : ''}>
                            Imperial (lbs, ft)
                          </p>
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="text-sm font-medium mb-3 block">Privacy Settings</label>
                      <div className="space-y-2">
                        {[
                          { value: 'public', label: 'Public', description: 'Everyone can see your progress' },
                          { value: 'friends', label: 'Friends Only', description: 'Only friends can see your progress' },
                          { value: 'private', label: 'Private', description: 'Only you can see your progress' },
                        ].map((option) => (
                          <button
                            key={option.value}
                            onClick={() => updateFormData('privacy', option.value)}
                            className={`w-full p-3 rounded-lg border-2 text-left ${
                              formData.privacy === option.value
                                ? 'border-primary bg-primary/10'
                                : 'border-border'
                            }`}
                          >
                            <p className={`text-sm font-medium ${
                              formData.privacy === option.value ? 'text-primary' : ''
                            }`}>
                              {option.label}
                            </p>
                            <p className="text-xs text-muted-foreground">{option.description}</p>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* Step 5: Wave 0 21-Day Blueprint & Starter Squad */}
                {currentStep === 4 && (
                  <div className="space-y-5" data-testid="onboarding-blueprint-step">
                    <div className="grid grid-cols-3 gap-2.5">
                      <div className="rounded-xl border border-white/10 bg-[#1A2036] p-3 text-center">
                        <div className="text-[11px] uppercase tracking-wider text-[#AEB6CC]">Calories</div>
                        <div className="mt-1 font-mono text-lg font-bold text-[#F97316]">{blueprintPreview.targets.dailyCalories}</div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-[#1A2036] p-3 text-center">
                        <div className="text-[11px] uppercase tracking-wider text-[#AEB6CC]">Protein</div>
                        <div className="mt-1 font-mono text-lg font-bold text-[#A78BFA]">{blueprintPreview.targets.dailyProteinG}g</div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-[#1A2036] p-3 text-center">
                        <div className="text-[11px] uppercase tracking-wider text-[#AEB6CC]">21d sessions</div>
                        <div className="mt-1 font-mono text-lg font-bold text-[#22C55E]">{blueprintPreview.targets.workoutsIn21Days}</div>
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/10 bg-[#1A2036] p-4">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#22D3EE]">MATCHED WORKOUT PLAN</p>
                          <p className="mt-0.5 text-base font-bold text-[#F5F7FF]">{blueprintPreview.workout.name}</p>
                        </div>
                        <span className="rounded-lg bg-[#11162A] px-2.5 py-1 font-mono text-xs text-[#AEB6CC]">
                          ~{blueprintPreview.workout.sessionMinutes} min
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-[#AEB6CC]">{blueprintPreview.workout.focusLabel}</p>

                      <div className="mt-3 space-y-2.5">
                        <div>
                          <label className="text-[11px] font-semibold uppercase tracking-wider text-[#8E97AE]">Equipment</label>
                          <div className="mt-1.5 grid grid-cols-3 gap-2">
                            {(
                              [
                                { id: 'full_gym', label: 'Full gym' },
                                { id: 'home_dumbbells', label: 'Dumbbells' },
                                { id: 'bodyweight', label: 'Bodyweight' },
                              ] as const
                            ).map((eq) => (
                              <button
                                key={eq.id}
                                type="button"
                                onClick={() => updateFormData('equipment', eq.id)}
                                className={`h-9 rounded-xl border text-xs font-semibold ${
                                  formData.equipment === eq.id
                                    ? 'border-[#8B5CF6] bg-[#1A1640] text-white'
                                    : 'border-white/10 bg-[#11162A] text-[#AEB6CC]'
                                }`}
                              >
                                {eq.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div>
                          <label className="text-[11px] font-semibold uppercase tracking-wider text-[#8E97AE]">Days per week</label>
                          <div className="mt-1.5 grid grid-cols-3 gap-2">
                            {[2, 3, 4].map((d) => (
                              <button
                                key={d}
                                type="button"
                                onClick={() => updateFormData('daysPerWeek', d)}
                                className={`h-9 rounded-xl border font-mono text-xs font-semibold ${
                                  formData.daysPerWeek === d
                                    ? 'border-[#8B5CF6] bg-[#1A1640] text-white'
                                    : 'border-white/10 bg-[#11162A] text-[#AEB6CC]'
                                }`}
                              >
                                {d}x / wk
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>

                    <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-[#8B5CF6]/40 bg-[#1A1640]/60 p-3.5">
                      <input
                        type="checkbox"
                        checked={formData.commit21Days}
                        onChange={(e) => updateFormData('commit21Days', e.target.checked)}
                        className="mt-1 h-4 w-4 accent-[#7C3AED]"
                      />
                      <div>
                        <div className="text-sm font-semibold text-[#F5F7FF]">Commit to 21 days</div>
                        <div className="text-xs text-[#AEB6CC]">
                          {blueprintPreview.startDate} to {blueprintPreview.endDate} — we will track your 21-day streak and offer 5-minute saves on busy days.
                        </div>
                      </div>
                    </label>

                    {starterCircleEnabled && (
                    <div className="rounded-2xl border border-white/10 bg-[#1A2036] p-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <Users className="h-5 w-5 shrink-0 text-[#A78BFA]" />
                          <div>
                            <div className="text-sm font-semibold text-[#F5F7FF]">
                              {joinedSquad ? `You're in · ${joinedSquad.circle_name}` : squadPreview?.title || 'Join a 21-day starter circle'}
                            </div>
                            <div className="text-xs text-[#AEB6CC]">
                              {joinedSquad
                                ? `${joinedSquad.member_count} of ${joinedSquad.max_members} members in your 21-day crew.`
                                : squadPreview?.subtitle || 'Starting solo? Match with 5 to 8 people on the same goal.'}
                            </div>
                          </div>
                        </div>
                        {!joinedSquad && (
                          <button
                            type="button"
                            disabled={joiningSquad}
                            onClick={() => void handleJoinStarterSquad()}
                            className="shrink-0 rounded-xl border border-[#8B5CF6] bg-[#1A1640] px-3 py-2 text-xs font-semibold text-white hover:bg-[#7C3AED]/30 disabled:opacity-60"
                          >
                            {joiningSquad ? 'Joining...' : 'Join circle'}
                          </button>
                        )}
                      </div>
                    </div>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          </motion.div>
        </AnimatePresence>

        {/* Navigation Buttons */}
        <div className="flex justify-between mt-6">
          <Button
            variant="outline"
            onClick={handleBack}
            disabled={currentStep === 0}
          >
            <ChevronLeft className="w-4 h-4 mr-2" />
            Back
          </Button>
          <Button onClick={handleNext} disabled={isSaving}>
            {isSaving ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                {currentStep === activeSteps.length - 1
                  ? blueprintEnabled && formData.commit21Days
                    ? 'Commit to 21 days & finish'
                    : 'Complete'
                  : 'Next'}
                <ChevronRight className="w-4 h-4 ml-2" />
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
    </>
  );
}

export default function OnboardingPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-canvas bg-hero-glow flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    }>
      <OnboardingForm />
    </Suspense>
  );
}