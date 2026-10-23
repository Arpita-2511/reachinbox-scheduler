// Seeds development data. Idempotent: safe to run repeatedly.
// Usage (from backend/):  npm run db:seed
import { DEV_USER } from '../config/constants.js';
import { loadDotenvFile } from '../config/env.js';
import { createDatabase } from '../lib/database.js';

loadDotenvFile();

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed a production database');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');

  const db = createDatabase(url);
  try {
    const user = await db.prisma.user.upsert({
      where: { email: DEV_USER.email },
      update: {},
      create: { email: DEV_USER.email, name: DEV_USER.name },
    });
    console.log(`Seeded development user ${user.email} (id ${user.id})`);
  } finally {
    await db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
