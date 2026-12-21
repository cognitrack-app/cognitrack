import fs from 'node:fs';
import path from 'node:path';
import { validateFirebaseEnvironment } from '@cognitrack/api-client/firebase-config';

// This module must execute before importing the Firebase API client. Use the
// same build-generated settings as Vite, including when launched outside the
// project directory in a packaged installation.
const configPath = path.resolve(__dirname, '../../firebase-config.json');
const config = validateFirebaseEnvironment(JSON.parse(fs.readFileSync(configPath, 'utf8')));
Object.assign(process.env, config);
