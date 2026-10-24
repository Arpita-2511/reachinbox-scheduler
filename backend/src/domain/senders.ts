import type { SecretBox } from '../lib/crypto.js';
import type { PrismaClient } from '../lib/database.js';

export interface NewSender {
  displayName: string;
  fromEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPass: string;
}

/** Public view of a sender. SMTP credentials are never returned by the API. */
export interface SenderDto {
  id: string;
  displayName: string;
  fromEmail: string;
  smtpHost: string;
  smtpPort: number;
  active: boolean;
  createdAt: Date;
}

export function toSenderDto(sender: SenderDto): SenderDto {
  const { id, displayName, fromEmail, smtpHost, smtpPort, active, createdAt } = sender;
  return { id, displayName, fromEmail, smtpHost, smtpPort, active, createdAt };
}

/** Creates the sender, or updates its settings if this user already has one with that address. */
export async function upsertSender(prisma: PrismaClient, box: SecretBox, userId: string, input: NewSender) {
  const fromEmail = input.fromEmail.trim().toLowerCase();
  const data = {
    displayName: input.displayName,
    smtpHost: input.smtpHost,
    smtpPort: input.smtpPort,
    smtpSecure: input.smtpSecure,
    smtpUser: input.smtpUser,
    smtpPassEnc: box.encrypt(input.smtpPass),
    active: true,
  };
  return prisma.senderAccount.upsert({
    where: { userId_fromEmail: { userId, fromEmail } },
    create: { userId, fromEmail, ...data },
    update: data,
  });
}

export async function listSenders(prisma: PrismaClient, userId: string): Promise<SenderDto[]> {
  const senders = await prisma.senderAccount.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
  return senders.map(toSenderDto);
}
