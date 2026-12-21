const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const { validateFirebaseEnvironment } = require('@cognitrack/api-client/firebase-config');

// Bundle only public Firebase Web configuration. Never include a whole .env,
// service account credentials, or Google OAuth client secrets.
const appDir = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(appDir, '.env') });
const config = validateFirebaseEnvironment(process.env);
const output = path.join(appDir, 'dist-electron', 'firebase-config.json');
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(config, null, 2) + '\n');
