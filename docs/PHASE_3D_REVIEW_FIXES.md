# Phase 3D review fixes — 23 December 2026

This is a storage/reader migration and does not implement multi-phone cognitive-load fusion. The newest structurally valid phone snapshot is still selected; device-level totals remain stored independently. Protocol recovery uses the existing estimated debt-reduction heuristic, not a physiological measurement.

## Changes

- Reject invalid numerical hourly arrays, malformed required metrics, invalid day/installation identity and malformed additive fields before selecting a phone snapshot. The desktop IPC reader uses the same resolver and supplies the tray's expected time/switch fields.
- Persist completed protocol records and their day-level server-only `protocolBreakEvents` atomically. Device snapshots no longer contain newly injected protocol events. The merge trigger migrates any existing structured protocol event from the previous/next snapshot to durable storage, with exact time/type deduplication. Realtime derivations, recent-history cache and weekly rollups use the unified event list.
- The mobile companion PR independently replaces its own device leaf in a transaction; it never suppresses a different phone's offline write because the legacy mirror is newer. Deployment order: apply these rules and functions before releasing the companion writer.

## Verification

- Node 22 + pnpm 9, synthetic Firebase config: `pnpm build:all` and `pnpm test` passed (92 shared, 9 API-client, 14 sync-engine, 9 functions, 44 desktop tests = 168).
- New regression tests failed on the previous implementation before repairs and passed after.
- Local demo Firebase Auth/Firestore emulators: `scripts/smoke-phone-schema-emulator.cjs` passed. Verifies both phone entries, preservation of desktop and protocol fields, replacement of optional fields, rejection of malformed candidate, and cross-account/server-owned field protection. Run from repository root with `firebase emulators:exec --project demo-cognitrack --only auth,firestore "node scripts/smoke-phone-schema-emulator.cjs"`; script refuses non-local emulator addresses.
- Existing Android capture wire fixture accepted by resolver.
- macOS Electron storage smoke passed using cached locally built Electron 30 SQLite native module. GUI startup smoke aborted with SIGABRT; an unrelated minimal Electron app aborted identically in this sandbox. Therefore actual GUI startup still needs verification on a Mac runner. No production deployment or real user data used.
