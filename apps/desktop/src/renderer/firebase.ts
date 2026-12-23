import { initializeApp, getApps, getApp } from 'firebase/app';
import { initializeAuth, inMemoryPersistence, browserPopupRedirectResolver } from 'firebase/auth';

// ─── Singleton guard: safe to import multiple times or in hot-reload ──────────
const firebaseConfig = {
  apiKey:            process.env.FIREBASE_API_KEY!,
  authDomain:        process.env.FIREBASE_AUTH_DOMAIN!,
  projectId:         process.env.FIREBASE_PROJECT_ID!,
  storageBucket:     process.env.FIREBASE_STORAGE_BUCKET!,
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID!,
  appId:             process.env.FIREBASE_APP_ID!,
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

// The renderer is only an OAuth credential broker, never the trusted account
// owner. Do not retain a separate browser Firebase session across restarts.
export const auth = initializeAuth(app, {
  persistence: inMemoryPersistence,
  popupRedirectResolver: browserPopupRedirectResolver,
});