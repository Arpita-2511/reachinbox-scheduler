// Creates (or updates) an Ethereal Email sender for a user.
// Usage (from backend/):  npm run sender:ethereal -- [--email user@example.com] [--name "Display name"]
//
// Uses ETHEREAL_USER / ETHEREAL_PASS from .env when both are set (an account you created at
// https://ethereal.email). Otherwise asks Ethereal for a new throwaway test account.
// Credentials are stored encrypted and are never printed.
import { parseArgs } from 'node:util';
import nodemailer from 'nodemailer';
import { DEV_USER } from '../config/constants.js';
import { loadConfigOrExit } from '../config/env.js';
import { upsertSender } from '../domain/senders.js';
import { createSecretBox } from '../lib/crypto.js';
import { createDatabase } from '../lib/database.js';

const ETHEREAL_SMTP = { host: 'smtp.ethereal.email', port: 587, secure: false };

async function etherealAccount(): Promise<{ user: string; pass: string; host: string; port: number; secure: boolean }> {
  const user = process.env.ETHEREAL_USER?.trim();
  const pass = process.env.ETHEREAL_PASS?.trim();
  if (user && pass) return { user, pass, ...ETHEREAL_SMTP };
  const account = await nodemailer.createTestAccount();
  return { user: account.user, pass: account.pass, host: account.smtp.host, port: account.smtp.port, secure: account.smtp.secure };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { email: { type: 'string', default: DEV_USER.email }, name: { type: 'string' } },
  });
  const config = loadConfigOrExit();
  const db = createDatabase(config.databaseUrl);
  try {
    const ownerEmail = values.email.trim().toLowerCase();
    const owner = await db.prisma.user.findUnique({ where: { email: ownerEmail } });
    if (!owner) throw new Error(`No user with email ${ownerEmail}. Run "npm run db:seed" or sign in first.`);

    const account = await etherealAccount();
    const transport = nodemailer.createTransport({ host: account.host, port: account.port, secure: account.secure, auth: { user: account.user, pass: account.pass } });
    await transport.verify(); // confirms the credentials work before saving them
    transport.close();

    const sender = await upsertSender(db.prisma, createSecretBox(config.encryptionKey), owner.id, {
      displayName: values.name ?? 'ReachInbox Ethereal Sender',
      fromEmail: account.user,
      smtpHost: account.host,
      smtpPort: account.port,
      smtpSecure: account.secure,
      smtpUser: account.user,
      smtpPass: account.pass,
    });
    console.log(`Sender ready for ${owner.email}`);
    console.log(`  id:   ${sender.id}`);
    console.log(`  from: ${sender.fromEmail} (${sender.smtpHost}:${sender.smtpPort})`);
    console.log('SMTP credentials are stored encrypted. Each sent email gets an Ethereal preview link.');
  } finally {
    await db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
