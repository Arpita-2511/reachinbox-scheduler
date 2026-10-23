import path from 'node:path';
import dotenv from 'dotenv';
import { defineConfig } from 'prisma/config';

// The single .env file lives in the repository root and is shared with docker-compose.
// Variables already set in the environment win, which is how tests point Prisma at the test database.
dotenv.config({ path: path.resolve(import.meta.dirname, '..', '.env'), quiet: true });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx src/scripts/seed.ts',
  },
  // Not using env() here: it throws when unset, which would break `prisma generate` on a fresh clone.
  datasource: { url: process.env.DATABASE_URL },
});
