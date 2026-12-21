/** Public Firebase Web application settings shared by desktop build and runtime. */
export const FIREBASE_ENV_KEYS = [
  'FIREBASE_API_KEY',
  'FIREBASE_AUTH_DOMAIN',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_STORAGE_BUCKET',
  'FIREBASE_MESSAGING_SENDER_ID',
  'FIREBASE_APP_ID',
] as const;

export type FirebaseEnvKey = typeof FIREBASE_ENV_KEYS[number];
export type FirebaseEnvironment = Record<FirebaseEnvKey, string>;

// These are example values, not substrings that may occur in real project IDs
// or API keys. Treat empty/whitespace values as missing separately.
const PLACEHOLDER = /^(?:your[-_].*|replace[-_]with.*|placeholder|123456789|abcdef)$/i;

export function validateFirebaseEnvironment(
  env: Partial<Record<FirebaseEnvKey, string | undefined>>,
): FirebaseEnvironment {
  const validated = {} as FirebaseEnvironment;
  for (const key of FIREBASE_ENV_KEYS) {
    const raw = env[key];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value || PLACEHOLDER.test(value)) {
      throw new Error(
        `[CogniTrack] Firebase config "${key}" is missing or still a placeholder. ` +
        'Set the public Web app configuration in apps/desktop/.env or the build environment.',
      );
    }
    validated[key] = value;
  }
  return validated;
}
