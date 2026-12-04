-- Each letter an invoice is emailed with gets a row (payments.md §12, mailouts.md "Invoices"), so a
-- bounce can be matched to it by its Message-ID and the card can say Sent, Delivered or Not
-- delivered with the reason.
--
-- Additive: a new, empty table. Nothing existing is rewritten, and the three letters sent before it
-- keep only their activity rows. The foreign keys take a brief lock on "Invoice", "MailSenderAccount"
-- and "User" while they are added to an empty table; all three are small.

-- CreateTable
CREATE TABLE "InvoiceLetter" (
    "id" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "senderAccountId" UUID NOT NULL,
    "messageId" TEXT,
    "status" "MailoutStatus" NOT NULL DEFAULT 'sent',
    "reason" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentById" UUID NOT NULL,
    "bouncedAt" TIMESTAMP(3),
    "bounceCode" TEXT,
    "bounceKind" "BounceKind",

    CONSTRAINT "InvoiceLetter_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InvoiceLetter_invoiceId_sentAt_idx" ON "InvoiceLetter"("invoiceId", "sentAt");

-- CreateIndex
CREATE INDEX "InvoiceLetter_messageId_idx" ON "InvoiceLetter"("messageId");

-- CreateIndex
CREATE INDEX "InvoiceLetter_senderAccountId_idx" ON "InvoiceLetter"("senderAccountId");

-- CreateIndex
CREATE INDEX "InvoiceLetter_sentById_idx" ON "InvoiceLetter"("sentById");

-- AddForeignKey
ALTER TABLE "InvoiceLetter" ADD CONSTRAINT "InvoiceLetter_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceLetter" ADD CONSTRAINT "InvoiceLetter_senderAccountId_fkey" FOREIGN KEY ("senderAccountId") REFERENCES "MailSenderAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceLetter" ADD CONSTRAINT "InvoiceLetter_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
