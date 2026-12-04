/**
 * The letters an invoice was emailed with (payments.md §12, 2026-12-04): written here beside the
 * sent mark, read onto the invoice's card, and marked by the bounce reader in Mailouts when a
 * report comes back.
 */
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../core/db.js";

/**
 * What the card needs of each letter, newest first. The mailbox's `bounceCheckedAt` is what lets a
 * letter be called Delivered (shared/delivery.ts): silence is evidence only once somebody looked.
 */
export const lettersInclude = {
  orderBy: [{ sentAt: "desc" }, { id: "desc" }],
  select: {
    id: true,
    email: true,
    status: true,
    reason: true,
    sentAt: true,
    senderAccount: { select: { name: true, bounceCheckedAt: true } },
    sentBy: { select: { firstName: true, lastName: true } },
  },
} satisfies Prisma.Invoice$lettersArgs;

export interface EmailedLetter {
  email: string;
  senderAccountId: string;
  messageId: string | null;
}

/**
 * The record of a letter that went: its row, and the sent mark written only when the invoice has
 * none, so the first hand-over, by hand or by letter, stays the one on record. One transaction, so
 * the card never shows a letter without the mark or the mark without the letter; the mark is one
 * conditional statement, so two sends cannot both write it.
 */
export function saveEmailed(invoiceId: string, userId: string, letter: EmailedLetter) {
  const sentAt = new Date();
  return prisma.$transaction([
    prisma.invoiceLetter.create({
      data: { invoiceId, sentById: userId, sentAt, ...letter },
    }),
    prisma.invoice.updateMany({
      where: { id: invoiceId, sentAt: null },
      data: { sentAt, sentById: userId },
    }),
  ]);
}
