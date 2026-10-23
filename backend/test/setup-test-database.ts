// Applies all migrations to the test database before integration tests run.
// Never touches the development database: the URL must point at a *_test database.
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testDatabaseUrl } from './helpers/integration.js';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

execSync('npx prisma migrate deploy', {
  cwd: backendDir,
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
});
