import { GoogleAuthProvider, signInWithCredential } from 'firebase/auth';
import { auth, getCurrentUser, signIn, signOut } from '@cognitrack/api-client';
import type { AuthBackend } from './accounts';

/** Main-process Firebase session. A bare renderer UID is not a credential. */
export const firebaseAuthBackend: AuthBackend = {
  currentUid: () => getCurrentUser()?.uid ?? null,
  signIn: async request => {
    if (request.kind === 'email') return (await signIn(request.email, request.password)).uid;
    // Exchange the provider credential, not a Firebase ID token or UID.
    const credential = GoogleAuthProvider.credential(request.idToken, request.accessToken);
    return (await signInWithCredential(auth, credential)).user.uid;
  },
  signOut,
};
