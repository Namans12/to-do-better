import { createClient } from "@supabase/supabase-js";
import { SUPABASE_ANON_KEY, SUPABASE_URL, isSupabaseSyncEnabled } from "./config";

// supabase-js's default key, spelled out because auth.ts reads it when offline.
export const AUTH_STORAGE_KEY = isSupabaseSyncEnabled
  ? `sb-${new URL(SUPABASE_URL).hostname.split(".")[0]}-auth-token`
  : "";

export const supabase = isSupabaseSyncEnabled
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        storageKey: AUTH_STORAGE_KEY,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        // Email links then carry a code that only works on the device that asked
        // for it, instead of the login itself.
        flowType: "pkce",
      },
      realtime: {
        params: {
          eventsPerSecond: 10,
        },
      },
    })
  : null;
