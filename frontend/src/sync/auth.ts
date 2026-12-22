import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { Capacitor } from "@capacitor/core";
import { isBrowserOnline, syncDebugEnabled } from "./config";
import { AUTH_STORAGE_KEY, supabase } from "./supabase";

const NATIVE_AUTH_REDIRECT_URL = "com.namans.todo://auth/callback";
const EMAIL_OTP_TYPES = new Set([
  "signup",
  "invite",
  "magiclink",
  "recovery",
  "email_change",
  "email",
] as const);
const SESSION_RENEW_TIMEOUT_MS = 4_000;
let sessionPromise: Promise<Session | null> | null = null;
let redirectPromise: Promise<boolean> | null = null;

function debugAuthLog(...args: unknown[]) {
  if (!syncDebugEnabled) return;
  console.info("[nodes-sync][auth]", ...args);
}

function isNativeShell() {
  return Capacitor.isNativePlatform() || isTauriDesktopShell();
}

function isTauriDesktopShell() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function getNativeAuthParams(url: string) {
  const parsed = new URL(url);
  const wrappedUrl = parsed.hostname.includes("google.") ? parsed.searchParams.get("q") : null;
  if (wrappedUrl) {
    return getNativeAuthParams(wrappedUrl);
  }
  const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  const hashParams = new URLSearchParams(hash);
  return {
    code: parsed.searchParams.get("code"),
    tokenHash: parsed.searchParams.get("token_hash") ?? hashParams.get("token_hash"),
    type: parsed.searchParams.get("type") ?? hashParams.get("type"),
    failed: parsed.searchParams.has("error") || hashParams.has("error"),
  };
}

export function normalizeAuthRedirectUrl(url: string): string {
  const parsed = new URL(url);
  const wrappedUrl = parsed.hostname.includes("google.") ? parsed.searchParams.get("q") : null;
  return wrappedUrl ? normalizeAuthRedirectUrl(wrappedUrl) : parsed.toString();
}

export function getAuthRedirectUrl() {
  return isNativeShell() ? NATIVE_AUTH_REDIRECT_URL : window.location.origin;
}

/**
 * The saved login, even if it has expired. Renewing it needs the network, but
 * showing this device's own cached tasks does not. The server still rejects it.
 */
function readStoredSession(): Session | null {
  try {
    const session = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? "null") as Session | null;
    return session?.user?.id ? session : null;
  } catch {
    return null;
  }
}

export async function getSyncSession() {
  if (!supabase) return null;
  if (sessionPromise) return sessionPromise;
  sessionPromise = (async () => {
    debugAuthLog("getSession:start");
    const stored = readStoredSession();
    if (!isBrowserOnline()) return stored;
    const request = supabase.auth.getSession();
    // Renewing an expired login keeps retrying for a long time on a dead
    // network. Start from the saved one; onAuthStateChange reports the outcome.
    const result = stored
      ? await Promise.race([
          request,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), SESSION_RENEW_TIMEOUT_MS)),
        ])
      : await request;
    if (!result) return stored;
    const { data, error } = result;
    if (error) {
      // supabase-js removes the saved login when the server rejects it, so one
      // that is still there only failed to renew.
      const remaining = readStoredSession();
      if (remaining) return remaining;
      throw error;
    }
    debugAuthLog("getSession:done", { hasSession: !!data.session });
    return data.session;
  })().finally(() => {
    sessionPromise = null;
  });
  return sessionPromise;
}

export async function signInWithEmailPassword(email: string, password: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });
  if (error) throw error;
}

export async function signUpWithEmailPassword(email: string, password: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: getAuthRedirectUrl(),
    },
  });
  if (error) throw error;
  return data;
}

function mapEmailOtpType(type: string | null) {
  if (!type) return null;
  if (type === "magiclink" || type === "signup") return "email";
  if (EMAIL_OTP_TYPES.has(type as (typeof EMAIL_OTP_TYPES extends Set<infer T> ? T : never))) {
    return type as "invite" | "recovery" | "email_change" | "email";
  }
  return null;
}

/** Signs in with an email link that opened the app. False if it is not one. */
export async function handleAuthRedirect(url: string) {
  if (!supabase || !isNativeShell()) return false;
  if (redirectPromise) return redirectPromise;
  redirectPromise = (async () => {
    const { code, tokenHash, type, failed } = getNativeAuthParams(url);
    debugAuthLog("handleAuthRedirect:start", { hasCode: !!code, hasTokenHash: !!tokenHash, type });
    const mappedType = mapEmailOtpType(type);
    if (!code && !(tokenHash && mappedType) && !failed) return false;

    // Any website or app can open such a link, so it must not swap the account
    // under someone who is signed in. This also covers the system handing over
    // the same link twice.
    const { data } = await supabase.auth.getSession();
    if (data.session) return false;

    if (!failed) {
      const { error } = code
        ? await supabase.auth.exchangeCodeForSession(code)
        : await supabase.auth.verifyOtp({ token_hash: tokenHash!, type: mappedType! });
      if (!error) return true;
      console.warn("Live sync could not use the sign-in link.", error);
    }
    throw new Error("That sign-in link did not work. It may have expired or been used already.");
  })().finally(() => {
    redirectPromise = null;
  });
  return redirectPromise;
}

export async function signOutSync() {
  if (!supabase) return;
  // Only this device; the default would sign the user out everywhere.
  const { error } = await supabase.auth.signOut({ scope: "local" });
  if (error) {
    console.warn("Live sync could not sign out.", error);
    throw new Error("Could not sign out. Check your connection and try again.");
  }
}

export function onSyncAuthStateChange(
  callback: (event: AuthChangeEvent, session: Session | null) => void
) {
  if (!supabase) {
    return {
      unsubscribe() {},
    };
  }
  const {
    data: { subscription },
  } = supabase.auth.onAuthStateChange(callback);
  return subscription;
}
