import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

import {
  AnalyticsEvents,
  analytics,
  signupUserProperties,
  toErrorKind,
  userPropertiesFor,
  type LogoutReason,
} from '@/lib/analytics';
import { supabase } from '@/lib/supabase';

export interface User {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  username: string;
  bio?: string;
  height?: number;
  currentWeight?: number;
  targetWeight?: number;
  dateOfBirth?: string;
  gender?: 'male' | 'female' | 'other';
  fitnessLevel?: 'beginner' | 'intermediate' | 'advanced';
  goals?: string[];
  isPremium: boolean;
  xp: number;
  level: number;
  streak: number;
  achievements: Achievement[];
  joinedAt: string;
  lastCheckIn?: string;
  onboardingCompleted?: boolean;
  preferences: UserPreferences;
}

export interface Achievement {
  id: string;
  name: string;
  description: string;
  icon: string;
  unlockedAt: string;
  rarity: 'common' | 'rare' | 'epic' | 'legendary';
  xpReward: number;
}

export interface UserPreferences {
  notifications: {
    dailyReminder: boolean;
    challengeUpdates: boolean;
    socialActivity: boolean;
    achievements: boolean;
  };
  privacy: {
    profileVisibility: 'public' | 'friends' | 'private';
    showWeight: boolean;
    showProgress: boolean;
  };
  units: {
    weight: 'kg' | 'lbs';
    height: 'cm' | 'inches';
  };
  theme: 'light' | 'dark' | 'system';
  language: string;
}

export type AuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'EMAIL_NOT_CONFIRMED'
  | 'UNKNOWN';

interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  errorCode: AuthErrorCode | null;

  // Actions
  login: (email: string, password: string) => Promise<void>;
  register: (data: RegisterData) => Promise<void>;
  logout: (reason?: LogoutReason) => void;
  updateUser: (updates: Partial<User>) => void;
  updatePreferences: (preferences: Partial<UserPreferences>) => void;
  refreshToken: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  resendConfirmation: (email: string) => Promise<void>;
  checkAuth: () => Promise<void>;
  clearError: () => void;
}

interface RegisterData {
  email: string;
  password: string;
  name: string;
  username: string;
  /** Year of birth from the sign-up age gate (18+), kept in auth metadata as the age attestation. */
  birthYear?: number;
  /**
   * Invite the person signed up through (/join/{circle}?ref=…). Stored in the
   * auth user's metadata so /api/referrals/claim can still seat them in the
   * circle when the signup finishes elsewhere (email confirmation in another
   * browser, cleared cookies). Cleared by the claim once settled.
   */
  invite?: { ref: string | null; circle: string | null } | null;
  /** Came through the web funnel: the email-confirmation link then lands on /start/ready. */
  flow?: 'funnel';
}

const defaultPreferences: UserPreferences = {
  notifications: {
    dailyReminder: true,
    challengeUpdates: true,
    socialActivity: true,
    achievements: true,
  },
  privacy: {
    profileVisibility: 'public',
    showWeight: true,
    showProgress: true,
  },
  units: {
    weight: 'lbs',
    height: 'inches',
  },
  theme: 'system',
  language: 'en',
};

// Build a User from the authenticated Supabase auth user, hydrating the
// gamification/profile fields from the real `profiles` table row.
async function buildUserFromAuth(authUser: {
  id: string;
  email?: string | null;
  created_at?: string;
  user_metadata?: Record<string, any> | null;
}): Promise<User> {
  const email = authUser.email || '';
  const fallbackUsername = email ? email.split('@')[0] : 'user';

  let profile: any = null;
  try {
    const { data } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', authUser.id)
      .single();
    profile = data;
  } catch (error) {
    console.error('Failed to fetch profile:', error);
  }

  const preferences: UserPreferences =
    profile?.preferences && typeof profile.preferences === 'object'
      ? { ...defaultPreferences, ...profile.preferences }
      : defaultPreferences;

  return {
    id: authUser.id,
    email,
    name:
      profile?.display_name ||
      authUser.user_metadata?.name ||
      'User',
    username:
      profile?.username ||
      authUser.user_metadata?.username ||
      fallbackUsername,
    avatar:
      profile?.avatar_url ||
      `https://api.dicebear.com/7.x/avataaars/svg?seed=${authUser.id}`,
    bio: profile?.bio || '',
    height: profile?.height_cm ?? undefined,
    currentWeight: profile?.weight_kg ?? undefined,
    dateOfBirth: profile?.date_of_birth ?? undefined,
    fitnessLevel: profile?.fitness_level ?? undefined,
    goals: Array.isArray(profile?.goals) ? profile.goals : undefined,
    isPremium:
      profile?.subscription_tier === 'premium' ||
      profile?.subscription_tier === 'enterprise',
    xp: profile?.total_xp ?? 0,
    level: profile?.current_level ?? 1,
    streak: profile?.current_streak ?? 0,
    achievements: [],
    joinedAt: profile?.created_at || authUser.created_at || new Date().toISOString(),
    onboardingCompleted:
      typeof profile?.onboarding_completed === 'boolean' ? profile.onboarding_completed : undefined,
    preferences,
  };
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      isAuthenticated: false,
      isLoading: false,
      error: null,
      errorCode: null,

      login: async (email: string, password: string) => {
        set({ isLoading: true, error: null, errorCode: null });
        analytics.track(AnalyticsEvents.loginStarted({ method: 'email' }));
        try {
          // Sign in with Supabase Auth
          const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
            email,
            password,
          });

          if (authError) throw authError;

          if (authData.user) {
            // Fetch the real profile row and populate user fields from it
            const user = await buildUserFromAuth(authData.user);

            // Identify before the Completed event (analytics/README.md → Identity).
            analytics.identify(user.id, userPropertiesFor(user));
            analytics.track(AnalyticsEvents.loginCompleted({ method: 'email' }));

            set({
              user,
              token: authData.session?.access_token || null,
              isAuthenticated: true,
              isLoading: false,
            });
          }
        } catch (error: any) {
          const lower = String(error?.message || '').toLowerCase();
          const isEmailNotConfirmed =
            lower.includes('email not confirmed') || lower.includes('not confirmed');
          const isInvalidCredentials =
            lower.includes('invalid login credentials') ||
            lower.includes('invalid credentials') ||
            lower.includes('invalid email or password');

          let errorCode: AuthErrorCode = 'UNKNOWN';
          let friendly = error?.message || 'Something went wrong. Please try again.';
          if (isEmailNotConfirmed) {
            errorCode = 'EMAIL_NOT_CONFIRMED';
            friendly = "We need to verify your email before you can sign in. Check your inbox for a confirmation link from FitCircle.";
          } else if (isInvalidCredentials) {
            errorCode = 'INVALID_CREDENTIALS';
            friendly = "The email or password you entered is incorrect. Try again, or reset your password if you've forgotten it.";
          }
          analytics.track(
            AnalyticsEvents.loginFailed({
              method: 'email',
              error_kind: isInvalidCredentials
                ? 'invalid_credentials'
                : isEmailNotConfirmed
                  ? 'forbidden'
                  : toErrorKind(error, typeof error?.status === 'number' ? error.status : undefined),
            })
          );

          set({
            error: friendly,
            errorCode,
            isLoading: false,
          });
          throw error;
        }
      },

      register: async (data: RegisterData) => {
        set({ isLoading: true, error: null });
        analytics.track(AnalyticsEvents.signUpStarted({ method: 'email' }));
        let accountCreated = false;
        let existingAccount = false;
        try {
          // Create the account on the server (POST /api/auth/register: Auth admin API,
          // profile row, welcome email, invite claim). Public sign-up is off in Supabase
          // Auth, so the browser can't call supabase.auth.signUp itself. The username is
          // derived server-side (the email local part often isn't a valid username).
          const res = await fetch('/api/auth/register', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: data.email,
              password: data.password,
              fullName: data.name,
              ...(data.birthYear ? { birthYear: data.birthYear } : {}),
              ...(data.invite?.ref ? { ref: data.invite.ref } : {}),
              ...(data.invite?.circle ? { circle: data.invite.circle } : {}),
              ...(data.flow ? { flow: data.flow } : {}),
            }),
          });
          const payload: any = await res.json().catch(() => ({}));
          if (!res.ok) {
            const message = typeof payload?.error === 'string' ? payload.error : 'Registration failed';
            if (res.status === 400 && /already exists/i.test(message)) existingAccount = true;
            const err: any = new Error(message);
            err.status = res.status;
            throw err;
          }

          const authData: { user: { id: string } | null; session: any } = {
            user: payload?.user?.id ? { id: payload.user.id } : null,
            session: null,
          };
          if (payload?.session?.access_token && payload?.session?.refresh_token) {
            const { data: set } = await supabase.auth.setSession({
              access_token: payload.session.access_token,
              refresh_token: payload.session.refresh_token,
            });
            authData.session = set.session ?? null;
          }

          if (authData.user) {
            accountCreated = true;
            analytics.identify(authData.user.id, {
              ...signupUserProperties('email'),
              plan: 'free',
              onboarding_completed: false,
            });
            analytics.track(AnalyticsEvents.signUpCompleted({ method: 'email' }));
          }

          // If no session (email confirmation required), sign in immediately for dev/testing
          if (authData.user && !authData.session) {
            console.log('No session from signup - attempting auto sign in');
            const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
              email: data.email,
              password: data.password,
            });

            if (signInError) {
              console.log('Auto sign in failed:', signInError.message);
              // Email confirmation required - show message
              throw new Error('Please check your email to confirm your account');
            }

            // Use the sign in session
            if (signInData.session) {
              authData.session = signInData.session;
            }
          }

          if (authData.user && authData.session) {
            // New account: ask the server for the one welcome email (it re-checks the
            // account is new and sends at most once per user). Never blocks sign-up.
            if (accountCreated) {
              fetch('/api/auth/welcome', {
                method: 'POST',
                credentials: 'include',
                headers: { Authorization: `Bearer ${authData.session.access_token}` },
              }).catch(() => undefined);
            }

            // Create user profile
            const newUser: User = {
              id: authData.user.id,
              email: data.email,
              name: data.name,
              username: data.username,
              avatar: `https://api.dicebear.com/7.x/avataaars/svg?seed=${data.username}`,
              bio: '',
              isPremium: false,
              xp: 0,
              level: 1,
              streak: 0,
              achievements: [],
              joinedAt: new Date().toISOString(),
              preferences: {
                notifications: {
                  dailyReminder: true,
                  challengeUpdates: true,
                  socialActivity: true,
                  achievements: true,
                },
                privacy: {
                  profileVisibility: 'public',
                  showWeight: true,
                  showProgress: true,
                },
                units: {
                  weight: 'lbs',
                  height: 'inches',
                },
                theme: 'system',
                language: 'en',
              },
            };

            set({
              user: newUser,
              token: authData.session.access_token,
              isAuthenticated: true,
              isLoading: false,
            });
          } else {
            throw new Error('Registration succeeded but could not create session');
          }
        } catch (error: any) {
          if (!accountCreated) {
            analytics.track(
              AnalyticsEvents.signUpFailed({
                method: 'email',
                error_kind: existingAccount
                  ? 'account_exists'
                  : toErrorKind(error, typeof error?.status === 'number' ? error.status : undefined),
              })
            );
          }
          set({
            error: error.message || 'Registration failed',
            isLoading: false,
          });
          throw error;
        }
      },

      logout: (reason: LogoutReason = 'user') => {
        // Track Logout BEFORE reset() so it is attributed to the user.
        if (get().user || analytics.userId) {
          analytics.track(AnalyticsEvents.logout({ reason }));
          analytics.reset();
        }
        void (async () => {
        try {
          await supabase.auth.signOut();
          set({
            user: null,
            token: null,
            isAuthenticated: false,
            error: null,
          });
        } catch (error) {
          console.error('Logout error:', error);
        }
        })();
      },

      updateUser: (updates: Partial<User>) => {
        const { user } = get();
        if (user) {
          set({ user: { ...user, ...updates } });
        }
      },

      updatePreferences: (preferences: Partial<UserPreferences>) => {
        const { user } = get();
        if (user) {
          set({
            user: {
              ...user,
              preferences: {
                ...user.preferences,
                ...preferences,
              },
            },
          });
        }
      },

      refreshToken: async () => {
        const { token } = get();
        if (!token) return;

        try {
          const { data, error } = await supabase.auth.refreshSession();
          if (error) throw error;

          const newToken = data.session?.access_token;
          if (!newToken) {
            throw new Error('No session returned from refresh');
          }

          set({ token: newToken });
        } catch (error) {
          set({ error: 'Failed to refresh token' });
          get().logout('session_expired');
        }
      },

      resetPassword: async (email: string) => {
        set({ isLoading: true, error: null });
        try {
          const baseUrl = process.env.NEXT_PUBLIC_APP_URL ||
            (typeof window !== 'undefined' ? window.location.origin : '');
          const { error } = await supabase.auth.resetPasswordForEmail(email, {
            redirectTo: `${baseUrl}/auth/reset-password`,
          });

          if (error) throw error;

          analytics.track(AnalyticsEvents.passwordResetRequested());
          set({ isLoading: false });
        } catch (error: any) {
          set({
            error: error?.message || 'Failed to send reset email',
            isLoading: false,
          });
          throw error;
        }
      },

      resendConfirmation: async (email: string) => {
        // Always resolves successfully — Supabase already protects against
        // email enumeration on resend.
        await supabase.auth.resend({
          type: 'signup',
          email,
          options: {
            emailRedirectTo:
              typeof window !== 'undefined'
                ? `${window.location.origin}/auth/callback`
                : undefined,
          },
        });
      },

      clearError: () => set({ error: null, errorCode: null }),

      checkAuth: async () => {
        set({ isLoading: true });
        try {
          // Get the current session from Supabase
          const { data: { session } } = await supabase.auth.getSession();

          if (session?.user) {
            // User is logged in. Populate the in-memory token from the session
            // (it is never persisted to localStorage) and hydrate the user from
            // the real profile row.
            const user = await buildUserFromAuth(session.user);

            set({
              user,
              token: session.access_token,
              isAuthenticated: true,
              isLoading: false,
            });
          } else {
            set({
              isAuthenticated: false,
              token: null,
              user: null,
              isLoading: false,
            });
          }
        } catch (error) {
          set({
            isAuthenticated: false,
            token: null,
            user: null,
            isLoading: false,
          });
        }
      },
    }),
    {
      name: 'auth-storage',
      storage: createJSONStorage(() => localStorage),
      // Do NOT persist the raw Supabase access token to localStorage — it is
      // readable by any XSS and localStorage has no httpOnly protection.
      // The token is rehydrated in-memory on app load via checkAuth(),
      // which reads the real session from Supabase's own storage.
      partialize: (state) => ({
        user: state.user,
        isAuthenticated: state.isAuthenticated,
      }),
    }
  )
);