# Native Wrapper Plan

This project keeps the current `frontend` as the single MVP UI source of truth.

## Targets

- Web/PWA: existing Vite frontend
- Desktop: Tauri wrapper around the same frontend
- Android: Capacitor wrapper around the same frontend

## Commands

From `frontend/`:

- Web dev: `npm run dev`
- Web build: `npm run build:web`
- Desktop dev: `npm run desktop:dev`
- Desktop check: `npm run desktop:check`
- Desktop build: `npm run desktop:build`
- Android sync: `npm run android:sync`
- Android open: `npm run android:open`
- Android build: `npm run android:build`

## Notes

- The current app UI is intentionally reused exactly.
- Shared sync/auth stays in Supabase.
- Platform-specific optimization should happen after wrapper stability is verified.
- Tauri bundle packaging is intentionally disabled for the first pass to avoid blocking on native icon generation.

## Native auth redirect

For email links to open the Android or desktop app, add this redirect URL in Supabase Auth URL configuration:

- `com.namans.todo://auth/callback`

The app registers that address and signs in with the link. It ignores links while someone is signed in, and a link requested in the app only works on the device that asked for it.
