const assert = require('node:assert/strict');
const { test } = require('node:test');
const { FIREBASE_ENV_KEYS, validateFirebaseEnvironment } = require('../dist/firebaseConfig');

const fixture = {
  FIREBASE_API_KEY: 'test-key-abcdef123456789-suffix',
  FIREBASE_AUTH_DOMAIN: 'demo-cognitrack.firebaseapp.com',
  FIREBASE_PROJECT_ID: 'demo-cognitrack',
  FIREBASE_STORAGE_BUCKET: 'demo-cognitrack.appspot.com',
  FIREBASE_MESSAGING_SENDER_ID: '123456789012',
  FIREBASE_APP_ID: '1:123456789012:web:abcdef123456789',
};

test('accepts legitimate values containing former placeholder substrings', () => {
  assert.deepEqual(validateFirebaseEnvironment(fixture), fixture);
});

for (const key of FIREBASE_ENV_KEYS) {
  test(`rejects missing, blank and example values for ${key}`, () => {
    for (const value of [undefined, '', '  ', 'your_firebase_api_key_here_placeholder', 'your-project', 'REPLACE_WITH_VALUE']) {
      assert.throws(() => validateFirebaseEnvironment({ ...fixture, [key]: value }),
        error => error.message.includes(key));
    }
  });
}

test('normalizes whitespace and excludes unrelated environment variables', () => {
  assert.deepEqual(validateFirebaseEnvironment({
    ...fixture,
    FIREBASE_PROJECT_ID: ' demo-cognitrack ',
    GOOGLE_OAUTH_CLIENT_SECRET: 'do-not-copy',
  }), fixture);
});

test('real Firebase SDK initializes with the validated configuration', () => {
  // A subprocess avoids contaminating other test cases with a default app
  // singleton. Initialization here does not sign in or make a Firestore write.
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { auth, db } = require('./dist/firebase');
    assert.equal(auth.app.options.projectId, 'demo-cognitrack');
    assert.equal(db.app.options.apiKey, 'test-key-abcdef123456789-suffix');
    assert.equal(auth.currentUser, null);
  `], { env: { ...process.env, ...fixture }, cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});
