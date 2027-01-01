'use client';

import React, {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useRef,
  ReactNode,
} from 'react';
import { isAuthRetryableFetchError, type Session } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { SUPERVISOR_CACHE_KEY } from '../lib/constants';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SupervisorProfile {
  email: string;
  full_name: string | null;
  role: string;
}

export type AuthStatus =
  | 'loading'       // initial check in progress
  | 'unauthenticated' // no Supabase session
  | 'checking'      // session found, querying allowlist
  | 'authorized'    // session + in allowlist
  | 'denied';       // session exists but not in allowlist

interface AuthContextValue {
  status: AuthStatus;
  session: Session | null;
  supervisor: SupervisorProfile | null;
  accessDeniedMessage: string | null;
  signOut: () => Promise<void>;
  /** Re-run the allowlist check against the current Supabase session */
  recheck: () => Promise<void>;
}

// ─── Context ──────────────────────────────────────────────────────────────────

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

// ─── Provider ─────────────────────────────────────────────────────────────────

// Approval saved on this phone at the last online login
const readCachedSupervisor = (): SupervisorProfile | null => {
  try {
    return JSON.parse(localStorage.getItem(SUPERVISOR_CACHE_KEY) || 'null');
  } catch {
    return null;
  }
};

const clearLocalAuth = () => {
  localStorage.removeItem('google_access_token');
  localStorage.removeItem('google_token_expiry');
  localStorage.removeItem('google_user_profile');
  localStorage.removeItem(SUPERVISOR_CACHE_KEY);
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [session, setSession] = useState<Session | null>(null);
  const [supervisor, setSupervisor] = useState<SupervisorProfile | null>(null);
  const [accessDeniedMessage, setAccessDeniedMessage] = useState<string | null>(null);
  // Email already approved in this app session: token refreshes and tab refocus don't re-check it
  const authorizedEmail = useRef<string | null>(null);

  // ── Allowlist check ──────────────────────────────────────────────────────
  // 'unknown' = couldn't reach the server (e.g. offline), which is not a denial
  const checkAllowlist = useCallback(async (email: string): Promise<'allowed' | 'denied' | 'unknown'> => {
    try {
      const { data, error } = await supabase
        .from('supervisor_accounts')
        .select('email, full_name, role, is_active')
        .eq('email', email)
        .eq('is_active', true)
        .maybeSingle();

      if (error) {
        console.error('AuthContext: allowlist query error', error.message);
        return 'unknown';
      }
      if (!data) return 'denied';

      const profile = { email: data.email, full_name: data.full_name, role: data.role };
      setSupervisor(profile);
      localStorage.setItem(SUPERVISOR_CACHE_KEY, JSON.stringify(profile));
      return 'allowed';
    } catch (err) {
      console.error('AuthContext: allowlist check failed', err);
      return 'unknown';
    }
  }, []);

  // ── Handle a resolved Supabase session ───────────────────────────────────
  const handleSession = useCallback(
    async (s: Session | null) => {
      const email = s?.user?.email;

      if (!email) {
        authorizedEmail.current = null;
        setSession(null);
        setSupervisor(null);
        setStatus('unauthenticated');
        return;
      }

      // Same user already approved: keep the page mounted (no loader), just take the new token
      if (authorizedEmail.current === email) {
        setSession(s);
        return;
      }

      setSession(s);
      setStatus('checking');
      setAccessDeniedMessage(null);

      const result = await checkAllowlist(email);

      if (result === 'allowed') {
        authorizedEmail.current = email;
        setStatus('authorized');
        return;
      }

      if (result === 'unknown') {
        // Server unreachable: use the approval saved on this phone at the last online login
        const cached = readCachedSupervisor();
        if (cached?.email === email) {
          authorizedEmail.current = email;
          setSupervisor(cached);
          setStatus('authorized');
          return;
        }
        // Not a denial: keep the session so the user can retry once online
        setStatus('denied');
        setAccessDeniedMessage('Could not check your access. Connect to the internet and try again.');
        return;
      }

      // Reject: sign out Supabase session + clear local tokens
      authorizedEmail.current = null;
      await supabase.auth.signOut().catch(() => {});
      clearLocalAuth();
      setSupervisor(null);
      setSession(null);
      setStatus('denied');
      setAccessDeniedMessage(
        'Access denied. Your account has not been registered. Contact your administrator.'
      );
    },
    [checkAllowlist]
  );

  // ── Public sign-out ──────────────────────────────────────────────────────
  const signOut = useCallback(async () => {
    authorizedEmail.current = null;
    await supabase.auth.signOut().catch(() => {});
    clearLocalAuth();
    setSupervisor(null);
    setSession(null);
    setStatus('unauthenticated');
    setAccessDeniedMessage(null);
  }, []);

  // ── recheck: re-reads the live Supabase session (e.g. after sign-up) ─────
  const recheck = useCallback(async () => {
    const { data: { session: s } } = await supabase.auth.getSession();
    await handleSession(s?.user?.email ? s : null);
  }, [handleSession]);

  // ── Bootstrap: subscribe to Supabase auth state ───────────────────────────
  useEffect(() => {
    // Initial session read
    const cached = readCachedSupervisor();
    const applySavedApproval = () => {
      if (!cached?.email) return false;
      authorizedEmail.current = cached.email;
      setSupervisor(cached);
      setStatus('authorized');
      return true;
    };
    // An expired token can't refresh offline, and the library retries for ~25s first:
    // open with the approval saved at the last online login after 3s instead of a long spinner
    let settled = false;
    const slowStart = setTimeout(() => {
      if (!settled) applySavedApproval();
    }, 3000);

    supabase.auth.getSession().then(async ({ data: { session: s }, error }) => {
      settled = true;
      clearTimeout(slowStart);
      if (s) {
        await handleSession(s);
        return;
      }
      // Offline with an expired token: the login is still on the phone, refresh waits for the network
      if (error && isAuthRetryableFetchError(error) && applySavedApproval()) return;
      authorizedEmail.current = null;
      setSupervisor(null);
      setStatus('unauthenticated');
    });

    // Live subscription. Deferred: calling Supabase inside this callback can deadlock.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === 'INITIAL_SESSION') return; // handled by getSession above
      setTimeout(() => {
        if (s) {
          handleSession(s);
        } else {
          authorizedEmail.current = null;
          // Don't clobber 'denied' status on SIGNED_OUT triggered by our own rejection
          setStatus((prev) => (prev === 'denied' ? 'denied' : 'unauthenticated'));
          setSession(null);
          setSupervisor(null);
        }
      }, 0);
    });

    return () => {
      clearTimeout(slowStart);
      subscription.unsubscribe();
    };
  }, [handleSession]);

  return (
    <AuthContext.Provider value={{ status, session, supervisor, accessDeniedMessage, signOut, recheck }}>
      {children}
    </AuthContext.Provider>
  );
}
