/**
 * Client mailouts (S10).
 *
 * ## The one rule everything else follows
 *
 * `commercial` and `transactional` mail are different in law, not in styling. Commercial mail must
 * carry the firm's postal address and a working unsubscribe, and must honour that unsubscribe.
 * Transactional mail — an invoice, a document request — must NOT be silenced by it, because a
 * client who unsubscribed from seasonal news still has to receive their bill. Every branch below
 * that looks at `kind` exists for that reason.
 *
 * ## Nothing is dropped silently
 *
 * A recipient who cannot be sent to is written into the log as `skipped` WITH a reason — no email
 * address, unsubscribed, a `{{variable}}` their card has no value for. A send of 40 that reaches
 * 37 says so, and names the three. The alternative — quietly mailing 37 and reporting success — is
 * how a firm discovers six months later that a client never heard from them.
 *
 * ## Sending happens after the response
 *
 * The rows are written and the request returns; delivery then runs in the background, flipping
 * each row to `sent` or `failed`. A hundred SMTP round-trips cannot happen inside a request. A row
 * still `queued` long after the fact means the process died mid-send — which the log shows
 * honestly, and the firm re-sends to exactly those.
 */
import type { CampaignRhythm, CampaignStatus, MailoutKind } from "@shared/schema/enums.js";
import type { ClientCampaign } from "@shared/schema/campaigns.js";
import type {
  ClientMailoutDetail,
  ClientMailState,
  CreateTemplateInput,
  MailoutDetail,
  MailoutList,
  MailoutListQuery,
  MailoutPreview,
  MailoutPreviewRow,
  MailoutTarget,
  MailSenderAccountDto,
  MailSenderOptions,
  MailSenderState,
  LetterPreview,
  PreviewLetterInput,
  SenderCheck,
  SenderTestInput,
  SenderTestResult,
  SendMailoutInput,
  SenderAccountInput,
  UpdateFirmMailInput,
  UpdateTemplateInput,
} from "@shared/schema/mailouts.js";
import { mailoutListQuery } from "@shared/schema/mailouts.js";
import {
  renderMailText,
  sampleVars,
  stripMarks,
  usedVariables,
  type MailVars,
} from "@shared/mailouts.js";
import { config } from "../../core/config.js";
import { escapeHtml } from "../../core/html.js";
import {
  envAccount,
  sendRawEmail,
  verifyAccount,
  webOrigin,
  type RawEmail,
  type SmtpAccount,
} from "../../core/email.js";
import { explainSendError } from "../../core/send-error.js";
import { notify } from "../../core/notify.js";
import { imapAuth, verifyImap, type ImapAccount } from "../../core/imap.js";
import { deliveryState, type DeliveryState } from "@shared/delivery.js";
import { readBounces } from "./bounce-reader.js";
import {
  applyHighlight,
  LOGO_CID,
  renderLetter,
  renderLetterText,
} from "../../core/email-layout.js";
import { ConflictError, NotFoundError, ValidationError } from "../../core/errors.js";
import { discardFile, readStoredFile, storeFile } from "../../core/files.js";
import { clientLabel, personName } from "../../core/names.js";
import { open, seal, secretsConfigured } from "../../core/secrets-crypto.js";
import type { User } from "../../generated/prisma/client.js";
import * as campaignRepo from "./campaigns.repository.js";
import { diff, record, setActivityActor } from "../../core/activity.js";
import * as repo from "./mailouts.repository.js";

/** A stored DATE as `YYYY-MM-DD`, read off the UTC-midnight instant days are stored on. */
const isoDay = (d: Date | null) =>
  d
    ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
        .toISOString()
        .slice(0, 10)
    : null;

/** How many of a client's letters the card tab shows. */

export type FirmProfile = Awaited<ReturnType<typeof repo.getFirmProfile>>;
type SendableClient = Awaited<ReturnType<typeof repo.findSendableClients>>[number];
type SendableCompany = SendableClient["companies"][number];

/**
 * Who one letter is actually addressed to.
 *
 * A client holds several companies, each with its own inbox, so "the client" was never enough to
 * name an addressee. The company is carried WITH its client rather than instead of it: the
 * address and `{{company}}` come from the company, but who to greet, what the letter may say and
 * whether they have opted out all still belong to the person.
 */
export interface Recipient {
  client: SendableClient;
  /** null = the client's own address */
  company: SendableCompany | null;
}

/** The inbox a letter goes to. A company target NEVER falls back to the client's own address. */
function addressOf(r: Recipient): string | null {
  return (r.company ? r.company.email : r.client.email) || null;
}

export function companyOf(
  client: SendableClient,
  companyId: string | null,
): SendableCompany | null {
  if (!companyId) return null;
  // matched within the client's OWN companies — one client can never address another's inbox,
  // and that is a property of the lookup rather than a check that could be forgotten
  return client.companies.find((c) => c.id === companyId) ?? null;
}

// ── templates ────────────────────────────────────────────────────────────────

function toTemplate(t: Awaited<ReturnType<typeof repo.findTemplate>> & object) {
  return {
    id: t.id,
    name: t.name,
    subject: t.subject,
    heading: t.heading,
    body: t.body,
    kind: t.kind as MailoutKind,
    active: t.active,
    senderAccountId: t.senderAccountId,
    isInvoiceTemplate: t.isInvoiceTemplate,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export async function listTemplates() {
  return (await repo.listTemplates()).map(toTemplate);
}

export async function createTemplate(input: CreateTemplateInput) {
  const clash = await repo.findTemplateByName(input.name);
  if (clash) throw new ConflictError(`A template named “${input.name}” already exists`);
  const created = await repo.createTemplate({
    name: input.name,
    subject: input.subject,
    heading: input.heading ?? null,
    body: input.body,
    kind: input.kind,
    senderAccount: input.senderAccountId
      ? { connect: { id: input.senderAccountId } }
      : undefined,
  });
  record("mailout.template_created", { subjectId: created.id, subjectLabel: created.name });
  return toTemplate(created);
}

/**
 * The invoice template stays usable for as long as it is the one (payments.md §12): no commercial
 * kind, which would silence it for a client who unsubscribed from news, and no switching it off or
 * deleting it, which would leave Send by email with no letter. Moving the mark is the way out, as
 * the default mailbox's is.
 */
function assertInvoiceTemplateKept(
  template: { name: string; isInvoiceTemplate: boolean },
  input: UpdateTemplateInput | "delete",
) {
  if (!template.isInvoiceTemplate) return;
  if (input === "delete" || input.active === false) {
    throw new ConflictError(
      `“${template.name}” is the invoice template. Mark another template for invoices first`,
    );
  }
  if (input.kind === "commercial") {
    throw new ValidationError(
      "The invoice template is always transactional, so it reaches a client who unsubscribed from news",
    );
  }
}

export async function updateTemplate(id: string, input: UpdateTemplateInput) {
  const existing = await repo.findTemplate(id);
  if (!existing) throw new NotFoundError("Template not found");
  assertInvoiceTemplateKept(existing, input);

  if (input.name && input.name.toLowerCase() !== existing.name.toLowerCase()) {
    const clash = await repo.findTemplateByName(input.name);
    if (clash) throw new ConflictError(`A template named “${input.name}” already exists`);
  }
  const updated = await repo.updateTemplate(id, input);
  record("mailout.template_updated", {
    subjectId: id,
    subjectLabel: updated.name,
    // never the BODY: §5.1 keeps this an index of events, and a letter's text is content
    changes:
      diff(existing as unknown as Record<string, unknown>, input as Record<string, unknown>, [
        "name",
        "subject",
        "heading",
        "kind",
      ]) ?? undefined,
  });
  return toTemplate(updated);
}

export async function deleteTemplate(id: string) {
  const existing = await repo.findTemplate(id);
  if (!existing) throw new NotFoundError("Template not found");
  assertInvoiceTemplateKept(existing, "delete");

  // A sent mailout keeps a snapshot of its text, but it still points at the template by id for the
  // log's "which template was this" column. Deactivate instead, so history stays readable.
  const scheduled = await repo.countCampaignsForTemplate(id);
  if (scheduled > 0) {
    throw new ConflictError(
      `“${existing.name}” is scheduled by ${scheduled} campaign${scheduled === 1 ? "" : "s"} — change or delete ${scheduled === 1 ? "it" : "them"} first`,
    );
  }

  const used = await repo.countMailoutsForTemplate(id);
  if (used > 0) {
    throw new ConflictError(
      `“${existing.name}” has been used by ${used} mailout${used === 1 ? "" : "s"} — deactivate it instead of deleting`,
    );
  }
  await repo.deleteTemplate(id);
  record("mailout.template_deleted", { subjectId: id, subjectLabel: existing.name });
}

/**
 * **Use for invoices**: the letter Send by email on an invoice goes with (payments.md §12). Only a
 * transactional one: turning a commercial letter into one here would leave it so when the mark
 * moves on, and it would then reach a list without its unsubscribe link. A campaign may not hold
 * it either: the invoice variables mean nothing in a letter to a list, and would reach every
 * client as `{{amount}}`.
 */
export async function makeInvoiceTemplate(id: string) {
  const template = await repo.findTemplate(id);
  if (!template) throw new NotFoundError("Template not found");
  if (!template.active) throw new ValidationError("Activate the template first");
  if (template.isInvoiceTemplate) return listTemplates();
  if (template.kind === "commercial") {
    throw new ValidationError(
      "Make it Transactional first: an invoice reaches a client who unsubscribed from news",
    );
  }
  const scheduled = await repo.countCampaignsForTemplate(id);
  if (scheduled > 0) {
    // every campaign that holds it, a stopped one too: starting it again would send it to a list
    throw new ConflictError(
      `“${template.name}” is held by ${scheduled} campaign${scheduled === 1 ? "" : "s"}. ` +
        "The invoice template goes with one invoice at a time, so pick another one",
    );
  }
  const previous = await repo.findInvoiceTemplate();
  await repo.makeInvoiceTemplate(id);
  record("mailout.invoice_template_changed", {
    subjectId: id,
    subjectLabel: template.name,
    // which letter invoices went with until now
    changes: { template: { from: previous?.name ?? null, to: template.name } },
  });
  return listTemplates();
}

// ── sender mailboxes ─────────────────────────────────────────────────────────
//
// A firm sends different kinds of letter from different addresses. Each mailbox carries its own
// From, its own signature — the block at the foot names a PERSON, and that differs by mailbox —
// and its own SMTP credentials. `smtpHost` null means "borrow the `.env` account", so a mailbox
// can be named and used before its own credentials exist.

export type SenderAccount = NonNullable<Awaited<ReturnType<typeof repo.findSenderAccount>>>;

/**
 * One sealed password out of the four columns that hold it.
 *
 * The moment a mailbox learned to be read there were two copies of this — the same five lines with
 * `smtp` swapped for `imap`. "These four columns are one secret" is a rule, and a rule written
 * twice drifts the first time the crypto changes.
 */
function openSealed(parts: {
  ciphertext: Uint8Array | null;
  iv: Uint8Array | null;
  authTag: Uint8Array | null;
  keyVersion: number | null;
}): string | null {
  if (!parts.ciphertext || !parts.iv || !parts.authTag) return null;
  return open({
    ciphertext: parts.ciphertext,
    iv: parts.iv,
    authTag: parts.authTag,
    keyVersion: parts.keyVersion ?? 1,
  });
}

function openSmtpPass(account: SenderAccount): string | null {
  return openSealed({
    ciphertext: account.smtpPass,
    iv: account.smtpPassIv,
    authTag: account.smtpPassTag,
    keyVersion: account.smtpKeyVersion,
  });
}

/** True when this mailbox has credentials of its own rather than borrowing the `.env` account. */
function hasOwnSmtp(account: SenderAccount): boolean {
  return !!account.smtpHost && !!account.smtpPort;
}

export function smtpFor(account: SenderAccount): SmtpAccount {
  if (!hasOwnSmtp(account)) return envAccount();
  return {
    host: account.smtpHost!,
    port: account.smtpPort!,
    secure: account.smtpSecure ?? false,
    user: account.smtpUser,
    pass: openSmtpPass(account),
  };
}

function openImapPass(account: SenderAccount): string | null {
  return openSealed({
    ciphertext: account.imapPass,
    iv: account.imapPassIv,
    authTag: account.imapPassTag,
    keyVersion: account.imapKeyVersion,
  });
}

/**
 * Whether bounces from this mailbox are read at all.
 *
 * A host with no port is not a configured mailbox — the same rule the SMTP side learned, and for
 * the same reason: a half-filled block looked configured while behaving as though it were empty.
 */
function readsBounces(account: SenderAccount): boolean {
  return !!account.imapHost && !!account.imapPort;
}

/**
 * The credentials to read this mailbox with.
 *
 * `imapUser` empty means reuse the SMTP ones, which is what almost every host expects: one mailbox,
 * one password, two protocols. Asking for them twice would invite a typo in the copy nobody tests.
 */
function imapFor(account: SenderAccount): ImapAccount {
  const auth = imapAuth(account);
  return {
    host: account.imapHost!,
    port: account.imapPort!,
    secure: account.imapSecure ?? true,
    user: auth.user,
    pass: auth.ownPassword ? openImapPass(account) : openSmtpPass(account),
  };
}

/**
 * The `From:` header.
 *
 * `fromEmail` falls back to `MAIL_FROM` because most SMTP servers only send as the address they
 * authenticated — a From the account is not entitled to use is rejected outright, or fails
 * alignment and lands in spam.
 */
export function fromHeader(account: SenderAccount): string {
  const address = account.fromEmail?.trim() || config.MAIL_FROM;
  return `"${account.fromName.replace(/"/g, "")}" <${address}>`;
}

/** The mailbox's contact fields, in the shape the letter shell wants. */
export function contactsOf(account: SenderAccount) {
  return {
    email: account.contactEmail,
    phone: account.contactPhone,
    telegram: account.contactTelegram,
    whatsapp: account.contactWhatsapp,
    viber: account.contactViber,
    website: account.contactWebsite,
  };
}

const domainOf = (address: string | null) => address?.split("@")[1]?.toLowerCase() ?? null;

/**
 * Everything wrong with one mailbox, found the moment it is saved.
 *
 * The one that matters most is the FROM MISMATCH. Almost every SMTP server refuses to send as an
 * address it did not authenticate; the ones that allow it produce mail that fails SPF and DKIM
 * alignment and lands in spam. Neither failure is visible in development, because Mailpit accepts
 * anything — it appears for the first time on the server, on the first real mailout.
 *
 * Advisory: the send path enforces its own rules separately. A check the UI could skip is not a
 * rule; this list exists to explain, early, what the send path would do.
 */
function accountChecks(account: SenderAccount, firm: FirmProfile): SenderCheck[] {
  const checks: SenderCheck[] = [];
  const own = hasOwnSmtp(account);
  const from = account.fromEmail?.trim() || config.MAIL_FROM;
  const authUser = own ? account.smtpUser : config.SMTP_USER || null;

  if (!account.fromEmail?.trim()) {
    checks.push({
      level: "error",
      field: "fromEmail",
      message: `No From address, so letters would go out as ${config.MAIL_FROM}.`,
    });
  }
  if (account.smtpHost && !account.smtpPort) {
    checks.push({ level: "error", field: "smtpPort", message: "An SMTP host but no port." });
  }
  if (own && !account.smtpUser) {
    checks.push({
      level: "error",
      field: "smtpUser",
      message: "No username, so this mailbox cannot authenticate.",
    });
  }
  if (own && account.smtpUser && !account.smtpPass) {
    checks.push({
      level: "error",
      field: "smtpPass",
      message: "No password stored. Enter it and save.",
    });
  }

  // Reading the mailbox back. A half-filled block is the failure worth naming: it looks configured
  // on the screen and is silently skipped by the reader, so a firm believes bounces are being
  // watched while nothing is watching them.
  if (account.imapHost && !account.imapPort) {
    checks.push({ level: "error", field: "imapPort", message: "An IMAP host but no port." });
  }
  if (account.imapPort && !account.imapHost) {
    checks.push({ level: "error", field: "imapHost", message: "An IMAP port but no host." });
  }
  if (account.imapHost && account.imapUser && !account.imapPass) {
    checks.push({
      level: "error",
      field: "imapPass",
      message: "An IMAP username of its own, but no password stored. Enter it and save.",
    });
  }
  if (readsBounces(account) && !account.imapUser && !account.smtpUser) {
    checks.push({
      level: "error",
      field: "imapUser",
      message: "Nothing to sign in with — this mailbox has no SMTP username to reuse.",
    });
  }
  if (!account.imapHost) {
    checks.push({
      level: "warning",
      field: "imapHost",
      message: "Bounces are not read. Letters that fail after sending will still read as sent.",
    });
  }

  if (authUser && from && authUser.toLowerCase() !== from.toLowerCase()) {
    const sameDomain = domainOf(authUser) === domainOf(from);
    checks.push({
      level: sameDomain ? "warning" : "error",
      field: "fromEmail",
      message: sameDomain
        ? `Sends as ${from} over the account ${authUser}. Many servers refuse to send as an address they did not authenticate — run the test.`
        : `Would claim to be ${from} while authenticating as ${authUser}, on a different domain. Most servers reject that, and the rest produce mail that fails SPF and DKIM. Either send as ${authUser}, or give this mailbox the credentials for ${from}.`,
    });
  }

  // A `noreply@` From with no Reply-to is a letter a client cannot answer. It fails in the worst
  // possible way — silently: the client believes they replied, and the firm never hears it.
  if (from && /^(no-?reply|donotreply|do-not-reply)@/i.test(from) && !account.replyTo?.trim()) {
    checks.push({
      level: "warning",
      field: "replyTo",
      message: `Sends as ${from} with no Reply-to, so a client who answers a letter reaches nobody. Name the inbox their replies should land in.`,
    });
  }

  if (!account.signature?.trim()) {
    checks.push({
      level: "warning",
      field: "signature",
      message: "No signature, so letters from here carry no contact block and no buttons.",
    });
  }
  if (!own) {
    checks.push({
      level: "warning",
      field: "smtpHost",
      message:
        "Borrows the server's own mail account — the one that sends password resets. A spam complaint here would damage the address your team needs to sign in.",
    });
  }
  // firm-wide, but it blocks sending from every mailbox, so it belongs on each card
  if (!firm.postalAddress?.trim()) {
    checks.push({
      level: "error",
      field: "postalAddress",
      message:
        "The firm has no postal address, so commercial mailouts are refused from any mailbox.",
    });
  }

  return checks.sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
}

function toSenderAccount(account: SenderAccount, firm: FirmProfile): MailSenderAccountDto {
  return {
    id: account.id,
    name: account.name,
    fromName: account.fromName,
    fromEmail: account.fromEmail || null,
    replyTo: account.replyTo,
    signature: account.signature,
    smtpHost: account.smtpHost,
    smtpPort: account.smtpPort,
    smtpSecure: account.smtpSecure,
    smtpUser: account.smtpUser,
    smtpPassSet: !!account.smtpPass,
    ownSmtp: hasOwnSmtp(account),
    imapHost: account.imapHost,
    imapPort: account.imapPort,
    imapSecure: account.imapSecure,
    imapUser: account.imapUser,
    imapPassSet: !!account.imapPass,
    readsBounces: readsBounces(account),
    contactEmail: account.contactEmail,
    contactPhone: account.contactPhone,
    contactTelegram: account.contactTelegram,
    contactWhatsapp: account.contactWhatsapp,
    contactViber: account.contactViber,
    contactWebsite: account.contactWebsite,
    isDefault: account.isDefault,
    isInvoiceSender: account.isInvoiceSender,
    active: account.active,
    effectiveFrom: fromHeader(account),
    effectiveAccount: hasOwnSmtp(account)
      ? `${account.smtpHost}:${account.smtpPort}${account.smtpUser ? ` as ${account.smtpUser}` : ""}`
      : `${config.SMTP_HOST}:${config.SMTP_PORT} (the server's own mailbox)`,
    checks: accountChecks(account, firm),
  };
}

/**
 * The From picker's read — the mailboxes a letter may leave from, by name and address.
 *
 * Deliberately NOT `listSenderAccounts()` with fields dropped at the call site: the credentials
 * must not leave the server at all for a dropdown. See the route for why this exists.
 */
export async function listSenderOptions(): Promise<MailSenderOptions> {
  const accounts = await repo.listSenderAccounts();
  return {
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      fromEmail: a.fromEmail,
      isDefault: a.isDefault,
      active: a.active,
    })),
  };
}

export async function listSenderAccounts(): Promise<MailSenderState> {
  const [accounts, firm] = await Promise.all([
    repo.listSenderAccounts(),
    repo.getFirmProfile(),
  ]);
  return {
    accounts: accounts.map((a) => toSenderAccount(a, firm)),
    postalAddress: firm.postalAddress,
    logo: firm.mailLogoFile ? { id: firm.mailLogoFile.id, name: firm.mailLogoFile.name } : null,
    server: {
      label: `${config.SMTP_HOST}:${config.SMTP_PORT}${config.SMTP_USER ? ` as ${config.SMTP_USER}` : ""}`,
      fromEmail: config.MAIL_FROM,
    },
  };
}

/** The firm's postal address — one address, not per mailbox, so it is saved on its own. */
export async function updateFirmMail(input: UpdateFirmMailInput): Promise<MailSenderState> {
  /**
   * An omitted field means "leave it", not "clear it". This was `input.postalAddress ?? null`, so a
   * PATCH that did not carry the field ERASED the address — and CAN-SPAM requires it in every
   * commercial letter, so an erased address stops the firm's mail-outs. Found by the activity-log
   * audit (2026-09-10): the access matrix's generic `{}` was clearing it in the test database.
   * `null`, or an empty string the schema turns into `null`, still clears it — on purpose.
   */
  if (input.postalAddress === undefined) return listSenderAccounts();
  const next = input.postalAddress;
  const before = (await repo.getFirmProfile()).postalAddress;
  await repo.updateFirmProfile({ postalAddress: next });
  // CAN-SPAM requires this address in every commercial letter, so it decides whether the firm may
  // send one at all — which is why it is worth a row of its own rather than a firm-profile diff
  if (before !== next) {
    record("settings.firm_mail_changed", {
      changes: { postalAddress: { from: before, to: next } },
    });
  }
  return listSenderAccounts();
}

/** Accepted letterhead formats. SVG is refused: mail clients do not render it. */
const MAIL_LOGO_MIME = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_MAIL_LOGO = 2 * 1024 * 1024;

/**
 * The mark that goes in letters, uploaded here rather than borrowed from Settings.
 *
 * Its own file because the two logos have different jobs: the sidebar mark is small, sits on a
 * dark panel and can be any shape; this one is 168px wide on white and wants a tight crop at the
 * lockup's aspect. Sharing one file means a firm that restyles its app silently restyles what its
 * clients receive.
 */
export async function setMailLogo(
  actor: User,
  file: { buffer: Buffer; filename: string; mimetype: string },
): Promise<MailSenderState> {
  if (!MAIL_LOGO_MIME.includes(file.mimetype)) {
    throw new ValidationError(
      "The letterhead must be a PNG, JPEG, WebP or GIF. SVG is not accepted — mail clients do not render it.",
    );
  }
  if (file.buffer.byteLength > MAX_MAIL_LOGO) {
    throw new ValidationError("The letterhead must be 2 MB or smaller");
  }

  const firm = await repo.getFirmProfile();
  const stored = await storeFile(file.buffer);
  const row = await repo.createFileRow({
    ...stored,
    name: file.filename,
    size: file.buffer.byteLength,
    mime: file.mimetype,
    uploadedById: actor.id,
  });
  await repo.updateFirmProfile({ mailLogoFile: { connect: { id: row.id } } });

  // the replaced file is dropped only after the new one is safely pointed at, and best effort
  if (firm.mailLogoFile) await discardFile(firm.mailLogoFile, repo.deleteFileRow, "letterhead");
  // what every client sees at the top of every letter — a change nobody in the firm may notice,
  // because the people who receive it are not the people who make it
  record("settings.mail_logo_changed", { subjectLabel: file.filename });
  return listSenderAccounts();
}

export async function getMailLogoFile() {
  const firm = await repo.getFirmProfile();
  if (!firm.mailLogoFile) throw new NotFoundError("No letterhead has been uploaded");
  return firm.mailLogoFile;
}

export async function removeMailLogo(): Promise<MailSenderState> {
  const firm = await repo.getFirmProfile();
  if (firm.mailLogoFile) {
    await repo.updateFirmProfile({ mailLogoFile: { disconnect: true } });
    await discardFile(firm.mailLogoFile, repo.deleteFileRow, "letterhead");
    record("settings.mail_logo_changed", { subjectLabel: "removed" });
  }
  return listSenderAccounts();
}

function sealFor(kind: "SMTP" | "IMAP", password: string) {
  if (!secretsConfigured()) {
    throw new ValidationError(
      `SECRETS_KEY is not configured — an ${kind} password cannot be stored safely without it`,
    );
  }
  return seal(password);
}

function sealImapPassword(password: string) {
  const sealed = sealFor("IMAP", password);
  return {
    imapPass: sealed.ciphertext,
    imapPassIv: sealed.iv,
    imapPassTag: sealed.authTag,
    imapKeyVersion: sealed.keyVersion,
  };
}

function sealPassword(password: string) {
  const sealed = sealFor("SMTP", password);
  return {
    smtpPass: sealed.ciphertext,
    smtpPassIv: sealed.iv,
    smtpPassTag: sealed.authTag,
    smtpKeyVersion: sealed.keyVersion,
  };
}

function accountWrite(input: SenderAccountInput) {
  const data: Record<string, unknown> = {};
  const blank = (v: string | null | undefined) =>
    v === undefined ? undefined : v?.trim() || null;

  if (input.name !== undefined) data.name = input.name.trim();
  if (input.fromName !== undefined) data.fromName = input.fromName.trim();
  if (input.fromEmail !== undefined) data.fromEmail = input.fromEmail.trim();
  if (input.replyTo !== undefined) data.replyTo = blank(input.replyTo);
  if (input.signature !== undefined) data.signature = blank(input.signature);
  if (input.smtpHost !== undefined) data.smtpHost = blank(input.smtpHost);
  if (input.smtpPort !== undefined) data.smtpPort = input.smtpPort ?? null;
  if (input.smtpSecure !== undefined) data.smtpSecure = input.smtpSecure ?? null;
  if (input.smtpUser !== undefined) data.smtpUser = blank(input.smtpUser);
  if (input.imapHost !== undefined) data.imapHost = blank(input.imapHost);
  if (input.imapPort !== undefined) data.imapPort = input.imapPort ?? null;
  if (input.imapSecure !== undefined) data.imapSecure = input.imapSecure ?? null;
  if (input.imapUser !== undefined) data.imapUser = blank(input.imapUser);
  if (input.active !== undefined) data.active = input.active;
  for (const key of ["Email", "Phone", "Telegram", "Whatsapp", "Viber", "Website"] as const) {
    const field = `contact${key}` as const;
    if (input[field] !== undefined) data[field] = blank(input[field]);
  }

  // "" clears a stored password; omitted leaves it alone, so saving the rest never wipes it
  if (input.smtpPass !== undefined) {
    Object.assign(
      data,
      input.smtpPass
        ? sealPassword(input.smtpPass)
        : { smtpPass: null, smtpPassIv: null, smtpPassTag: null, smtpKeyVersion: null },
    );
  }
  if (input.imapPass !== undefined) {
    Object.assign(
      data,
      input.imapPass
        ? sealImapPassword(input.imapPass)
        : { imapPass: null, imapPassIv: null, imapPassTag: null, imapKeyVersion: null },
    );
  }
  return data;
}

export async function createSenderAccount(input: SenderAccountInput): Promise<MailSenderState> {
  if (!input.name?.trim()) throw new ValidationError("Give the mailbox a name");
  const clash = await repo.findSenderAccountByName(input.name);
  if (clash) throw new ConflictError(`A mailbox named “${input.name.trim()}” already exists`);

  const first = (await repo.countSenderAccounts()) === 0;
  const created = await repo.createSenderAccount({
    name: input.name.trim(),
    fromName: input.fromName?.trim() || input.name.trim(),
    fromEmail: input.fromEmail?.trim() || "",
    ...accountWrite({ ...input, name: undefined, fromName: undefined, fromEmail: undefined }),
    // the very first mailbox becomes the default: a firm should never be one save away from
    // having mailboxes but no default, which is a state the send path cannot resolve
    isDefault: first,
  } as never);
  if (first) await repo.makeSenderAccountDefault(created.id);
  // `long` retention throughout this subject: whoever holds a mailbox holds where the firm's mail
  // appears to come from, and one of these accounts decides that for invoices
  record("mailbox.created", {
    subjectId: created.id,
    subjectLabel: created.name,
    changes: { fromEmail: created.fromEmail },
  });
  if (first)
    record("mailbox.default_changed", { subjectId: created.id, subjectLabel: created.name });
  return listSenderAccounts();
}

export async function updateSenderAccount(
  id: string,
  input: SenderAccountInput,
): Promise<MailSenderState> {
  const existing = await repo.findSenderAccount(id);
  if (!existing) throw new NotFoundError("Mailbox not found");

  if (input.name && input.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
    const clash = await repo.findSenderAccountByName(input.name);
    if (clash) throw new ConflictError(`A mailbox named “${input.name.trim()}” already exists`);
  }
  // The default must stay sendable — deactivating it would leave every send without a fallback.
  if (input.active === false && existing.isDefault) {
    throw new ConflictError("Make another mailbox the default before deactivating this one");
  }

  await repo.updateSenderAccount(id, accountWrite(input) as never);
  record("mailbox.updated", {
    subjectId: id,
    subjectLabel: existing.name,
    // the password is deliberately absent from the declared keys — this is the one place §5.1
    // would be most tempting to break, and a diff of a credential is a credential
    changes:
      diff(existing as unknown as Record<string, unknown>, input as Record<string, unknown>, [
        "name",
        "fromEmail",
        "fromName",
        "smtpHost",
        "smtpPort",
        "imapHost",
        "signature",
      ]) ?? undefined,
  });
  return listSenderAccounts();
}

export async function makeSenderAccountDefault(id: string): Promise<MailSenderState> {
  const account = await repo.findSenderAccount(id);
  if (!account) throw new NotFoundError("Mailbox not found");
  if (!account.active)
    throw new ValidationError("Activate the mailbox before making it default");
  await repo.makeSenderAccountDefault(id);
  if (!account.isDefault) {
    record("mailbox.default_changed", { subjectId: id, subjectLabel: account.name });
  }
  return listSenderAccounts();
}

/**
 * Point invoices at a mailbox.
 *
 * Stored now, used later: when Payments starts emailing invoices it reads this instead of growing
 * a second, competing setting of its own. That is the whole reason it exists before the feature
 * that consumes it.
 */
export async function makeInvoiceSender(id: string): Promise<MailSenderState> {
  const account = await repo.findSenderAccount(id);
  if (!account) throw new NotFoundError("Mailbox not found");
  if (!account.active) throw new ValidationError("Activate the mailbox first");
  await repo.makeInvoiceSender(id);
  record("mailbox.invoice_sender_changed", { subjectId: id, subjectLabel: account.name });
  return listSenderAccounts();
}

export async function deleteSenderAccount(id: string): Promise<MailSenderState> {
  const account = await repo.findSenderAccount(id);
  if (!account) throw new NotFoundError("Mailbox not found");
  if (account.isDefault) throw new ConflictError("The default mailbox cannot be deleted");

  // History points at accounts. A letter whose mailbox has vanished can no longer answer "where
  // did this come from" — so anything referenced is deactivated, never removed.
  const [mailouts, templates, invoiceLetters] = await repo.countSenderAccountUsage(id);
  if (mailouts || templates || invoiceLetters) {
    const parts = [
      mailouts ? `${mailouts} mailout${mailouts === 1 ? "" : "s"}` : null,
      templates ? `${templates} template${templates === 1 ? "" : "s"}` : null,
      invoiceLetters
        ? `${invoiceLetters} invoice letter${invoiceLetters === 1 ? "" : "s"}`
        : null,
    ].filter(Boolean);
    throw new ConflictError(
      `“${account.name}” is used by ${parts.join(" and ")} — deactivate it instead of deleting`,
    );
  }
  await repo.deleteSenderAccount(id);
  record("mailbox.deleted", { subjectId: id, subjectLabel: account.name });
  return listSenderAccounts();
}

/**
 * Which mailbox a send goes from: the one it names, else the template's, else the default.
 *
 * Throws rather than silently picking one — a letter leaving from a mailbox nobody chose is how a
 * client gets a reply-to nobody reads.
 */
async function resolveSenderAccount(
  explicitId: string | null | undefined,
  templateAccountId: string | null,
): Promise<SenderAccount> {
  const wanted = explicitId ?? templateAccountId;
  if (wanted) {
    const account = await repo.findSenderAccount(wanted);
    if (!account) throw new NotFoundError("That sender mailbox no longer exists");
    if (!account.active) throw new ValidationError(`“${account.name}” is deactivated`);
    return account;
  }
  const fallback = await repo.findDefaultSenderAccount();
  if (!fallback) {
    throw new ValidationError("No sender mailbox is set up — add one under Mailouts → Sender");
  }
  return fallback;
}

/**
 * Make a mailbox prove itself — connect, authenticate, and optionally deliver a real letter.
 *
 * String comparison catches one class of mistake; only a handshake catches a wrong password, a
 * firewall, a wrong port, or a server that refuses the From. This is the difference between
 * believing the settings are right and knowing.
 */
/**
 * How long a send may make no progress before it is called abandoned.
 *
 * Generous on purpose. A thousand recipients delivered sequentially takes five to ten minutes, and
 * the clock here measures SILENCE, not duration: a working send keeps flipping rows to `sent`, so
 * thirty minutes without one means nothing is delivering.
 */
const STALLED_AFTER_MS = 30 * 60_000;

/**
 * Close out sends that died mid-flight.
 *
 * Delivery happens in the background after the response, so a restart — a deploy, a crash — leaves
 * the rows it had not reached sitting at `queued` forever. They then read as still in flight, and
 * the firm has no way to tell "sending" from "never going to send" (2026-09-01 scale audit; at a
 * thousand recipients the window is ten minutes, which is long enough for a routine deploy to land
 * in the middle of one).
 *
 * The rows are marked FAILED, not re-sent. A process can die between the SMTP handoff and the row
 * update, so re-sending would duplicate letters precisely when we know least about what happened —
 * and a duplicate mailout is a complaint, which costs the sending domain. Failed is a definite
 * state a person can act on: the log shows exactly who missed it, and the firm re-sends to them.
 */
export async function sweepStalledSends(): Promise<{ closed: number }> {
  const since = new Date(Date.now() - STALLED_AFTER_MS);
  const rows = await repo.findStalledSends(since);
  let closed = 0;
  for (const row of rows) {
    // one row's failure must not stop the rest — the sweep is idempotent and retries next run
    const ok = await repo
      .markRecipient(row.id, {
        status: "failed",
        reason: "The sender stopped before this went out — re-send to pick it up",
      })
      .then(() => true)
      .catch(() => false);
    if (ok) closed++;
  }
  /**
   * The only thing in the product that ever says a send died. Delivery runs after the response
   * returns, so a restart leaves whatever it had not reached reading as still in flight, for ever
   * — and until now this sweep said so to a log nobody reads.
   */
  if (closed > 0) {
    record("mailout.send_abandoned", { outcome: "failed", changes: { closed } });
  }
  return { closed };
}

/**
 * **Recorded once, whatever the test decided.**
 *
 * The test itself returns from six places — every step it can fail at hands back its own sentence
 * — so a `record()` per return would be six chances to forget one. A wrapper records the verdict,
 * and the function underneath stays exactly as readable as it was.
 */
export async function testSenderAccount(
  actor: User,
  id: string,
  input: SenderTestInput,
): Promise<SenderTestResult> {
  const result = await runSenderTest(actor, id, input);
  // the NAME, not just the id: "tested the mailbox —" told a reader nothing they could act on
  const account = await repo.findSenderAccount(id).catch((error) => {
    console.error("activity: could not name the tested mailbox", error);
    return null;
  });
  record("mailbox.tested", {
    subjectId: id,
    subjectLabel: account?.name ?? null,
    changes: { ok: result.ok, detail: result.step },
  });
  return result;
}

async function runSenderTest(
  actor: User,
  id: string,
  input: SenderTestInput,
): Promise<SenderTestResult> {
  const account = await repo.findSenderAccount(id);
  if (!account) throw new NotFoundError("Mailbox not found");
  const firm = await repo.getFirmProfile();

  let smtp: SmtpAccount;
  try {
    smtp = smtpFor(account);
  } catch (err) {
    return {
      ok: false,
      step: "connect",
      message: `Could not read the stored password: ${err instanceof Error ? err.message : String(err)}`,
      sentTo: null,
    };
  }

  try {
    await verifyAccount(smtp);
  } catch (err) {
    // The whole point of a test button is to hand back an instruction, not a diagnosis. The same
    // translator the delivery log uses runs here, so a wrong password reads the same way in both
    // places — and the raw text stays in the server log for whoever needs the protocol detail.
    console.error(`[mailouts] test connect failed for account=${id}:`, err);
    return {
      ok: false,
      step: "connect",
      message: explainSendError(err, { host: smtp.host, port: smtp.port }).message,
      sentTo: null,
    };
  }

  // Proving the mailbox can be READ is part of proving the mailbox, and it happens here rather
  // than behind its own button: a firm that fills the IMAP block and never presses a second
  // control would believe bounces were being watched on the strength of an untested guess.
  let inbox = "";
  if (readsBounces(account)) {
    try {
      const imap = imapFor(account);
      const box = await verifyImap(imap);
      inbox = ` Bounces will be read from ${imap.host}:${imap.port} — ${box.messages} message${box.messages === 1 ? "" : "s"} in ${box.mailbox}.`;
    } catch (err) {
      console.error(`[mailouts] IMAP check failed for account=${id}:`, err);
      return {
        ok: false,
        step: "connect",
        message: `Sending works, but the mailbox could not be read. ${explainSendError(err, { host: account.imapHost, port: account.imapPort, protocol: "imap" }).message}`,
        sentTo: null,
      };
    }
  }

  if (!input.sendTestLetter) {
    return {
      ok: true,
      step: "connect",
      message: `Connected and signed in to ${smtp.host}:${smtp.port}.${inbox}`,
      sentTo: null,
    };
  }
  if (!actor.email) {
    return {
      ok: false,
      step: "send",
      message: "Your account has no email address.",
      sentTo: null,
    };
  }

  const logo = await loadLogo(firm);
  const shell = {
    heading: "This is a test letter",
    body:
      `If you are reading this, the “${account.name}” mailbox is working.\n\n` +
      `Sent as ${fromHeader(account)} over ${smtp.host}:${smtp.port}.\n\n` +
      `Check the sender name, that the buttons below open the right places, and — on the real ` +
      `server — that this did not land in spam.`,
    firmName: account.fromName,
    signature: account.signature,
    contacts: contactsOf(account),
    postalAddress: firm.postalAddress,
    unsubscribeUrl: null, // a test is not commercial mail; nobody should unsubscribe from it
    logoSrc: cidSrc(logo),
    // a mailout carries neither: its body is written in a textarea, and its contact block IS the
    // signature card below it
    cta: null,
    facts: [],
  };

  try {
    await sendRawEmail({
      to: actor.email,
      subject: `Test letter from ${account.fromName}`,
      html: renderLetter(shell),
      text: renderLetterText(shell),
      from: fromHeader(account),
      replyTo: account.replyTo,
      account: smtp,
      attachments: logo ? [{ ...logo, cid: LOGO_CID }] : undefined,
    });
  } catch (err) {
    console.error(`[mailouts] test send failed for account=${id}:`, err);
    return {
      ok: false,
      step: "send",
      message: `Signed in, but the letter did not go. ${explainSendError(err, { host: smtp.host, port: smtp.port }).message}`,
      sentTo: null,
    };
  }

  return {
    ok: true,
    step: "send",
    message: `Sent. Check ${actor.email} — including the spam folder, which is where a From the server dislikes will land it.${inbox}`,
    sentTo: actor.email,
  };
}

// ── rendering one letter ─────────────────────────────────────────────────────

export function varsFor({ client, company }: Recipient, account: SenderAccount): MailVars {
  return {
    first_name: client.firstName,
    last_name: client.lastName,
    full_name: clientLabel(client),
    // A letter sent TO a company is about that company: `{{company}}` must name the one being
    // written to, not the informational "trades as" label on the client card.
    company: company ? company.name : client.companyName,
    email: addressOf({ client, company }),
    // the company's own line when it has one — a letter to the business should not print the
    // owner's personal number
    phone: company?.phone || client.phone,
    // companies carry no postal address of their own; the client's is the firm's only record
    address: client.address,
    firm_name: account.fromName,
    firm_email: account.fromEmail?.trim() || config.MAIL_FROM,
  };
}

interface Letter {
  subject: string;
  heading: string | null;
  body: string;
  kind: MailoutKind;
  templateId: string | null;
  /** the mailbox this template usually goes from; a send may override it */
  senderAccountId: string | null;
}

/**
 * The one-click unsubscribe endpoint (RFC 8058).
 *
 * A GET on this URL shows a confirmation page; only a POST actually unsubscribes. That split is
 * not ceremony: corporate mail scanners follow every link in an incoming message, and a GET that
 * mutated would unsubscribe clients who never opened the letter.
 */
function unsubscribeUrl(token: string, fromMailoutId: string | null = null): string {
  const base = `${webOrigin()}/api/mailouts/unsubscribe/${token}`;
  // The letter's own id, so an opt-out can name what prompted it — "unsubscribed from the March
  // newsletter" rather than just "unsubscribed". The token belongs to the CLIENT and is the same
  // in every letter they ever get, so it cannot answer that on its own.
  //
  // A URL is a claim, not proof: anyone can edit one. The server stores this only after checking
  // that the mailout really did write to that client — see `unsubscribeByToken`.
  return fromMailoutId ? `${base}?m=${fromMailoutId}` : base;
}

function buildEmail(
  letter: Letter,
  recipient: Recipient,
  account: SenderAccount,
  firm: FirmProfile,
  token: string | null,
  /** stamped into the unsubscribe link so an opt-out can say which letter prompted it */
  mailoutId: string | null,
  /**
   * How the masthead image is referenced — NOT derived here.
   *
   * A real send points at its own attachment with `cid:`; a browser preview has no attachment and
   * must inline the bytes. This function is called by both, so a default would be right for one of
   * them and a broken image for the other — which is exactly what happened.
   */
  logoSrc: string | null,
): { subject: string; html: string; text: string; headers: Record<string, string> } {
  const vars = varsFor(recipient, account);
  const subject = renderMailText(letter.subject, vars).text;
  const heading = letter.heading ? renderMailText(letter.heading, vars).text : subject;
  const body = renderMailText(letter.body, vars).text;
  const commercial = letter.kind === "commercial";
  const unsub = commercial && token ? unsubscribeUrl(token, mailoutId) : null;

  const shell = {
    heading,
    body,
    firmName: account.fromName,
    signature: account.signature,
    contacts: contactsOf(account),
    postalAddress: commercial ? firm.postalAddress : null,
    unsubscribeUrl: unsub,
    logoSrc,
    cta: null,
    facts: [],
  };

  const headers: Record<string, string> = {};
  if (unsub) {
    // Gmail and Yahoo require these of bulk senders; without them commercial mail is
    // increasingly refused outright rather than merely filtered.
    headers["List-Unsubscribe"] = `<${unsub}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }

  return { subject, html: renderLetter(shell), text: renderLetterText(shell), headers };
}

export async function loadLogo(firm: FirmProfile) {
  if (!firm.mailLogoFile) return null;
  try {
    return {
      content: await readStoredFile(firm.mailLogoFile),
      filename: firm.mailLogoFile.name,
      contentType: firm.mailLogoFile.mime,
    };
  } catch (err) {
    // a letterhead that cannot be read must not stop a mailout — the shell falls back to the
    // wordmark. Said out loud: with the files in a bucket, an outage would otherwise swap every
    // letterhead for the wordmark without a word (backups-hardening.md §7.8).
    console.error(
      "[mailouts] the letterhead could not be read; letters use the wordmark:",
      err,
    );
    return null;
  }
}

/**
 * How the masthead image is referenced, which is NOT the same for the two callers.
 *
 * A delivered letter carries the image as an attachment and points at it with `cid:`. A browser
 * preview has no attachment, so the same `cid:` is a dead reference and renders as a broken-image
 * icon — which is exactly what the preview did until this was split.
 */
export const cidSrc = (logo: unknown) => (logo ? `cid:${LOGO_CID}` : null);

export function dataSrc(logo: { content: Buffer; contentType: string } | null): string | null {
  return logo ? `data:${logo.contentType};base64,${logo.content.toString("base64")}` : null;
}

// ── deciding who gets it ─────────────────────────────────────────────────────

interface Decision {
  clientId: string;
  /** null = the client's own address */
  companyId: string | null;
  clientName: string;
  companyName: string | null;
  email: string | null;
  subject: string;
  /** null = will be sent */
  blockedReason: string | null;
  /** the CLIENT's unsubscribe token — one opt-out covers every address of theirs */
  token: string | null;
}

async function resolveLetter(input: SendMailoutInput): Promise<Letter> {
  if (input.templateId) {
    const t = await repo.findTemplate(input.templateId);
    if (!t) throw new NotFoundError("Template not found");
    if (!t.active) throw new ValidationError(`“${t.name}” is inactive — activate it to send`);
    if (t.isInvoiceTemplate) {
      throw new ValidationError(
        `“${t.name}” is the invoice template. It goes from an invoice, with Send by email`,
      );
    }
    return {
      subject: t.subject,
      heading: t.heading,
      body: t.body,
      kind: t.kind as MailoutKind,
      templateId: t.id,
      senderAccountId: t.senderAccountId,
    };
  }
  const l = input.letter!;
  return {
    subject: l.subject,
    heading: l.heading ?? null,
    body: l.body,
    kind: l.kind,
    templateId: null,
    senderAccountId: null,
  };
}

/**
 * Collapse the asked-for targets to one row per addressee.
 *
 * The same client, or the same company, named twice would collide on the table's uniqueness and
 * fail the WHOLE send with a database error — one careless caller costing forty letters. Answered
 * here instead, where "you asked twice, they get one letter" is plainly what was meant. Order is
 * preserved so the preview lists people in the order they were picked.
 */
function dedupeTargets(
  targets: MailoutTarget[],
): { clientId: string; companyId: string | null }[] {
  const seen = new Map<string, { clientId: string; companyId: string | null }>();
  for (const t of targets) {
    const companyId = t.companyId ?? null;
    const key = `${t.clientId}:${companyId ?? ""}`;
    if (!seen.has(key)) seen.set(key, { clientId: t.clientId, companyId });
  }
  return [...seen.values()];
}

/**
 * Walk the chosen addressees and decide each one's fate, in the order the reasons matter: an
 * addressee with no address cannot be told anything, an unsubscribed client must not be, and a
 * client whose card is missing a value the letter needs would get a sentence with a hole in it.
 *
 * Two things about companies are deliberate. A company with no email of its own is **skipped with
 * a reason**, never quietly redirected to the client's inbox — somebody chose that company, and
 * silently mailing a person instead of their business is the kind of "help" that ends up in the
 * wrong hands. And the unsubscribe check is the CLIENT's, so one opt-out covers their own address
 * and every company they hold: the stricter reading, and the one a regulator would take.
 */
/**
 * One addressee's fate, decided from data already in hand.
 *
 * Pulled out of `decide` so the same rule can be asked about one client against several letters
 * without re-loading that client, their companies and their consent once per letter — which is
 * what the client card did, up to fifty times, on a screen that refetches whenever the window
 * regains focus. One rule, two callers, no second copy to drift.
 */
function judge(
  letter: Letter,
  client: SendableClient,
  companyId: string | null,
  account: SenderAccount,
  /** addresses a receiving server has told us are gone, lower-cased; empty when unknown */
  dead: Map<string, string> = new Map(),
): { decision: Decision; unknown: string[] } {
  const company = companyOf(client, companyId);
  if (companyId && !company) {
    return {
      decision: {
        clientId: client.id,
        companyId,
        clientName: clientLabel(client),
        companyName: null,
        email: null,
        subject: letter.subject,
        blockedReason: "That company is no longer on this client's card",
        token: null,
      },
      unknown: [],
    };
  }

  const recipient: Recipient = { client, company };
  const email = addressOf(recipient);
  const vars = varsFor(recipient, account);
  const subject = renderMailText(letter.subject, vars);
  const body = renderMailText(letter.body, vars);
  const heading = renderMailText(letter.heading ?? "", vars);
  const missing = [...new Set([...subject.missing, ...body.missing, ...heading.missing])];

  // In the order the reasons matter: an addressee with no address cannot be told anything, an
  // unsubscribed client must not be, and a card missing a value the letter needs would produce a
  // sentence with a hole in it.
  let blockedReason: string | null = null;
  if (!email) {
    blockedReason = company
      ? `No email address on ${company.name}`
      : "No email address on the client card";
  } else if (dead.has(email.toLowerCase())) {
    // The payoff of reading bounces: a letter that would fail is not sent at all, and the composer
    // says so BEFORE the send rather than the log saying it afterwards. Only an address a server
    // said does not exist reaches here — never one refused over our own greeting.
    blockedReason = dead.get(email.toLowerCase())!;
  } else if (letter.kind === "commercial" && client.mailPreference?.unsubscribedAt) {
    blockedReason = "Unsubscribed from commercial mail";
  } else if (missing.length) {
    blockedReason = `Client card has no ${missing.map((m) => `{{${m}}}`).join(", ")}`;
  }

  return {
    decision: {
      clientId: client.id,
      companyId,
      clientName: clientLabel(client),
      companyName: company?.name ?? null,
      email,
      subject: subject.text,
      blockedReason,
      token: client.mailPreference?.token ?? null,
    },
    unknown: [...subject.unknown, ...body.unknown, ...heading.unknown],
  };
}

/**
 * Which of these addresses a receiving server has told us are gone, as ready-made sentences.
 *
 * Loaded once per decision rather than per addressee: a mailout to two hundred clients would
 * otherwise ask the same question two hundred times. Only uncleared rows count — somebody who
 * vouches for a corrected address expects it to be writable again.
 */
export async function deadAddresses(emails: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [
    ...new Set(emails.filter((e): e is string => !!e).map((e) => e.toLowerCase())),
  ];
  if (!wanted.length) return new Map();
  const rows = await repo.listDeadAddresses(wanted);
  return new Map(
    rows.map((r) => [
      r.email,
      `Address rejected on ${r.lastSeenAt.toISOString().slice(0, 10)} — ${r.reason}`,
    ]),
  );
}

async function decide(
  letter: Letter,
  targets: MailoutTarget[],
  account: SenderAccount,
): Promise<{
  decisions: Decision[];
  unknownVariables: string[];
  /** the loaded clients, so callers that need to render one do not fetch them a second time */
  clients: Map<string, SendableClient>;
}> {
  const wanted = dedupeTargets(targets);
  const loaded = await repo.findSendableClients([...new Set(wanted.map((t) => t.clientId))]);
  const byId = new Map(loaded.map((c) => [c.id, c]));
  const unknown = new Set<string>();
  const decisions: Decision[] = [];
  const dead = await deadAddresses(
    loaded.flatMap((c) => [c.email, ...c.companies.map((co) => co.email)]),
  );

  for (const { clientId, companyId } of wanted) {
    const client = byId.get(clientId);
    if (!client) {
      decisions.push({
        clientId,
        companyId,
        clientName: "—",
        companyName: null,
        email: null,
        subject: letter.subject,
        blockedReason: "Archived or no longer exists",
        token: null,
      });
      continue;
    }
    const { decision, unknown: u } = judge(letter, client, companyId, account, dead);
    for (const v of u) unknown.add(v);
    decisions.push(decision);
  }

  return { decisions, unknownVariables: [...unknown], clients: byId };
}

/**
 * Commercial mail without the firm's postal address is unlawful in the US, so it is refused at the
 * boundary rather than sent and apologised for. Transactional mail is exempt and unaffected.
 */
function assertSendable(letter: Letter, firm: FirmProfile) {
  if (letter.kind === "commercial" && !firm.postalAddress?.trim()) {
    throw new ValidationError(
      "Add the firm's postal address in Settings → Mailouts. US law (CAN-SPAM) requires it in " +
        "every commercial email. Transactional letters are exempt.",
    );
  }
}

// ── preview ──────────────────────────────────────────────────────────────────

/**
 * The letter as a letter — full brand shell, sample values, no recipients.
 *
 * Answers "what does this look like", which the composer's preview cannot: that one needs clients
 * chosen first, and having to pick a recipient before you may look at your own layout is the wrong
 * shape for the question. It also reports up front whether a commercial send would be refused for
 * want of a postal address, rather than letting the firm discover that at the end of a send flow.
 */
export async function previewLetter(input: PreviewLetterInput): Promise<LetterPreview> {
  const firm = await repo.getFirmProfile();
  // The invoice template is drawn as an invoice goes: from the invoice mailbox, transactional, with
  // sample invoice values (payments.md §12)
  const invoice = input.isInvoiceTemplate;
  // Previewed through the mailbox it would go from — the signature and the sender's name differ
  // per mailbox, so a preview against "the firm" would show a letter no mailbox produces.
  const account = invoice
    ? await invoiceMailboxForPreview()
    : await resolveSenderAccount(input.senderAccountId, null);
  const vars = {
    ...sampleVars({ invoice }),
    firm_name: account.fromName,
    firm_email: account.fromEmail?.trim() || config.MAIL_FROM,
  };

  // Rendered ONCE, with the substituted values fenced. The two htmls below differ only in whether
  // those fences become a highlight or vanish — so flipping the toggle cannot show a letter
  // assembled differently from the one being described.
  const marked = { mark: true, invoice } as const;
  const subject = renderMailText(input.subject, vars, marked);
  const heading = renderMailText(input.heading || input.subject, vars, marked);
  const body = renderMailText(input.body, vars, marked);
  const commercial = !invoice && input.kind === "commercial";

  const shell = {
    heading: heading.text,
    body: body.text,
    firmName: account.fromName,
    signature: account.signature,
    contacts: contactsOf(account),
    postalAddress: commercial ? firm.postalAddress : null,
    unsubscribeUrl: commercial ? unsubscribeUrl("sample-token", null) : null,
    logoSrc: dataSrc(await loadLogo(firm)),
    cta: null,
    facts: [],
  };
  const html = renderLetter(shell);

  let blockedReason: string | null = null;
  if (commercial && !firm.postalAddress?.trim()) {
    blockedReason =
      "Add the firm's postal address in Sender — US law requires it in commercial email.";
  }

  return {
    subject: stripMarks(subject.text),
    html: applyHighlight(html, false),
    highlightedHtml: applyHighlight(html, true),
    /** what the highlight is pointing at, so the legend names the same thing the colour marks */
    variablesUsed: usedVariables([input.subject, input.heading, input.body], { invoice }),
    unknownVariables: [...new Set([...subject.unknown, ...heading.unknown, ...body.unknown])],
    sendable: !blockedReason,
    blockedReason,
    sender: { name: account.name, email: account.fromEmail?.trim() || null },
  };
}

async function invoiceMailboxForPreview(): Promise<SenderAccount> {
  const account = await repo.findInvoiceSenderAccount();
  if (!account) {
    throw new ValidationError("No mailbox sends invoices. Pick one under Mailouts → Sender");
  }
  return account;
}

export async function preview(input: SendMailoutInput): Promise<MailoutPreview> {
  const letter = await resolveLetter(input);
  const account = await resolveSenderAccount(input.senderAccountId, letter.senderAccountId);
  const { decisions, unknownVariables } = await decide(letter, input.recipients, account);

  // The subject as the first addressee who will actually receive it reads it — quoting a blocked
  // one would show exactly the letter the send is about to refuse. The company matters here as
  // much as the client: `{{company}}` names a different business in each.
  //
  // No shell is rendered and no logo is read from disk: this step answers "who", not "what does it
  // look like", and building a full letter nobody displays is work on every check.
  const shown = decisions.find((d) => !d.blockedReason) ?? decisions[0];

  const rows: MailoutPreviewRow[] = decisions.map((d) => ({
    clientId: d.clientId,
    companyId: d.companyId,
    clientName: d.clientName,
    companyName: d.companyName,
    email: d.email,
    subject: d.subject,
    blockedReason: d.blockedReason,
  }));

  return {
    subject: shown.subject,
    rows,
    sendable: rows.filter((r) => !r.blockedReason).length,
    blocked: rows.filter((r) => r.blockedReason).length,
    unknownVariables,
    senderAccountId: account.id,
    senderAccountName: account.name,
    senderFrom: fromHeader(account),
  };
}

// ── send ─────────────────────────────────────────────────────────────────────

/** Who or what caused a send — a person at the composer, or a campaign whose date came round. */
export interface Provenance {
  actorId: string | null;
  campaignId: string | null;
  /** which of the campaign's dates, `YYYY-MM-DD`. The unique key that makes a double run fail. */
  periodKey: string | null;
}

/**
 * Write the rows, then start delivering. **The one send path.**
 *
 * A person pressing Send and a campaign's date arriving differ in exactly two things: who to
 * record as the cause, and whether an empty list is an error. Everything else — the addressee
 * decisions, the unsubscribe tokens, the snapshot, the background delivery — is identical, and
 * keeping it identical is the point. A second path that only nearly matched is how the two would
 * drift until a scheduled letter quietly stopped honouring an opt-out.
 *
 * Never throws on "nobody is reachable": that judgement belongs to the caller. The composer
 * refuses it, because a person is standing there and can fix the list; a campaign records the run
 * with every row skipped and its reason, because the occurrence happened and pretending otherwise
 * would make it fire again tomorrow, and the day after.
 */
async function dispatch(
  letter: Letter,
  account: SenderAccount,
  firm: FirmProfile,
  targets: MailoutTarget[],
  provenance: Provenance,
  /** forced onto every row, whatever the addressee's own state — see `runCampaign` */
  blockAllBecause: string | null = null,
): Promise<string> {
  const { decisions } = await decide(letter, targets, account);
  for (const d of decisions) if (blockAllBecause) d.blockedReason = blockAllBecause;
  const going = decisions.filter((d) => !d.blockedReason);

  // Everyone actually being mailed needs a stable unsubscribe token before the letter is built,
  // since the token goes inside it. Minted for the whole batch at once — see the repository.
  //
  // Distinct CLIENTS, not rows: a client written to at three of their companies has one token,
  // because one click must take all three addresses off the list. Passing the row list instead
  // would ask the database to insert the same client three times.
  if (letter.kind === "commercial" && going.length > 0) {
    const tokens = await repo.ensureMailPreferences([...new Set(going.map((d) => d.clientId))]);
    for (const d of going) d.token = tokens.get(d.clientId) ?? d.token;
  }

  const mailout = await repo.createMailout(
    {
      subject: letter.subject,
      heading: letter.heading,
      body: letter.body,
      kind: letter.kind,
      template: letter.templateId ? { connect: { id: letter.templateId } } : undefined,
      senderAccount: { connect: { id: account.id } },
      createdBy: provenance.actorId ? { connect: { id: provenance.actorId } } : undefined,
      campaign: provenance.campaignId ? { connect: { id: provenance.campaignId } } : undefined,
      periodKey: provenance.periodKey,
    },
    decisions.map((d) => ({
      clientId: d.clientId,
      companyId: d.companyId,
      email: d.email ?? "",
      status: d.blockedReason ? ("skipped" as const) : ("queued" as const),
      reason: d.blockedReason,
    })),
  );

  // Deliver after the response. `void` is the point: a hundred SMTP round-trips cannot happen
  // inside a request, and the log is what reports the outcome.
  if (going.length > 0) {
    void deliver(mailout.id, letter, account, firm, provenance.actorId ?? null).catch((err) => {
      console.error(`[mailouts] delivery run failed for mailout=${mailout.id}:`, err);
    });
  }
  return mailout.id;
}

export async function send(actor: User, input: SendMailoutInput): Promise<MailoutDetail> {
  const firm = await repo.getFirmProfile();
  const letter = await resolveLetter(input);
  const account = await resolveSenderAccount(input.senderAccountId, letter.senderAccountId);
  assertSendable(letter, firm);

  // Checked BEFORE any row is written: a person is standing at the composer and can fix the list,
  // so an empty send is a refusal to their face rather than a log entry they may never open.
  const { decisions } = await decide(letter, input.recipients, account);
  if (decisions.every((d) => d.blockedReason)) {
    throw new ValidationError(
      "Nobody on this list can be sent to — see the reasons beside each name",
    );
  }

  const id = await dispatch(letter, account, firm, input.recipients, {
    actorId: actor.id,
    campaignId: null,
    periodKey: null,
  });
  /**
   * **One summary with a count** — §4.2's second clause. The per-recipient record already exists in
   * `MailoutRecipient`, which is the largest table in the product, and a row each here would double
   * it for an answer it already gives.
   *
   * `recipients` is what was ADDRESSED, not what arrived: delivery happens after this returns, and
   * a count here that claimed otherwise would be the log's own lie. `mailout.send_failed` is the
   * other half of the story.
   */
  record("mailout.sent", {
    subjectId: id,
    subjectLabel: letter.subject,
    changes: { recipients: input.recipients.length, kind: letter.kind },
  });
  return detail(id);
}

// ── what a campaign needs from the send path ─────────────────────────────────
//
// Exported here rather than re-implemented next door: a campaign IS a mailout with a date, and the
// moment it grows its own copy of "who can be written to" the two start drifting.

/**
 * What would happen to ONE client under several planned letters, in a fixed number of queries.
 *
 * The client card lists every campaign a client is on and says, per campaign, whether they would
 * actually be reached. Asking `assessTargets` once per campaign re-read that client, their
 * companies, their consent, the template and the mailbox every time — up to fifty rounds of five
 * queries on a screen that refetches whenever the window regains focus.
 *
 * Here the client is loaded once, the templates in one query, and each distinct mailbox once.
 * The rule itself is `judge`, the same one a real send goes through.
 */
export async function assessClientPlans(
  clientId: string,
  plans: {
    templateId: string;
    kind: MailoutKind;
    senderAccountId: string | null;
    companyId: string | null;
  }[],
): Promise<(string | null)[]> {
  if (plans.length === 0) return [];

  const [clients, templates] = await Promise.all([
    repo.findSendableClients([clientId]),
    repo.findTemplatesByIds([...new Set(plans.map((p) => p.templateId))]),
  ]);
  const client = clients[0];
  if (!client) return plans.map(() => "Archived or no longer exists");
  const byTemplate = new Map(templates.map((t) => [t.id, t]));

  // one lookup per distinct mailbox, not per plan — most firms have one
  const accounts = new Map<string, SenderAccount>();
  const accountFor = async (chosen: string | null, templateDefault: string | null) => {
    const key = `${chosen ?? ""}|${templateDefault ?? ""}`;
    let account = accounts.get(key);
    if (!account) {
      account = await resolveSenderAccount(chosen, templateDefault);
      accounts.set(key, account);
    }
    return account;
  };

  // The client card assesses many plans against ONE client, so their addresses are asked about
  // once for the whole screen rather than once per campaign row.
  const dead = await deadAddresses([client.email, ...client.companies.map((c) => c.email)]);

  const out: (string | null)[] = [];
  for (const plan of plans) {
    const template = byTemplate.get(plan.templateId);
    if (!template) {
      out.push("Its template no longer exists");
      continue;
    }
    const account = await accountFor(plan.senderAccountId, template.senderAccountId);
    const letter: Letter = {
      subject: template.subject,
      heading: template.heading,
      body: template.body,
      kind: plan.kind,
      templateId: template.id,
      senderAccountId: template.senderAccountId,
    };
    out.push(judge(letter, client, plan.companyId, account, dead).decision.blockedReason);
  }
  return out;
}

/** What would happen to these addressees if this template went out right now. */
export async function assessTargets(
  templateId: string,
  kind: MailoutKind,
  senderAccountId: string | null,
  targets: MailoutTarget[],
) {
  const template = await repo.findTemplate(templateId);
  if (!template) throw new NotFoundError("Template not found");
  const account = await resolveSenderAccount(senderAccountId, template.senderAccountId);
  const letter: Letter = {
    subject: template.subject,
    heading: template.heading,
    body: template.body,
    kind,
    templateId: template.id,
    senderAccountId: template.senderAccountId,
  };
  const { decisions } = await decide(letter, targets, account);
  return decisions;
}

/**
 * Fire one occurrence of a campaign.
 *
 * Records the run whatever happens — including when the firm has no postal address and a
 * commercial letter is unlawful. Refusing outright would leave the campaign due tomorrow and every
 * day after, failing silently in a place nobody looks; a run of "0 sent, 12 skipped: add the
 * firm's postal address" is the same fact, in the log, once.
 */
export async function runCampaign(campaign: {
  id: string;
  templateId: string;
  kind: MailoutKind;
  senderAccountId: string | null;
  targets: MailoutTarget[];
  periodKey: string;
}): Promise<string> {
  const firm = await repo.getFirmProfile();
  const template = await repo.findTemplate(campaign.templateId);
  if (!template) throw new NotFoundError("Template not found");
  const account = await resolveSenderAccount(
    campaign.senderAccountId,
    template.senderAccountId,
  );
  const letter: Letter = {
    subject: template.subject,
    heading: template.heading,
    body: template.body,
    kind: campaign.kind,
    templateId: template.id,
    senderAccountId: template.senderAccountId,
  };

  let blockAll: string | null = null;
  try {
    assertSendable(letter, firm);
  } catch (err) {
    blockAll = err instanceof Error ? err.message.slice(0, 300) : "This letter cannot be sent";
  }

  return dispatch(
    letter,
    account,
    firm,
    campaign.targets,
    { actorId: null, campaignId: campaign.id, periodKey: campaign.periodKey },
    blockAll,
  );
}

async function deliver(
  mailoutId: string,
  letter: Letter,
  account: SenderAccount,
  firm: FirmProfile,
  /** who pressed Send — null for a campaign the scheduler fired, which nobody was watching */
  senderId: string | null,
) {
  const recipients = await repo.listRecipients(mailoutId);
  const queued = recipients.filter((r) => r.status === "queued");
  if (queued.length === 0) return;

  const clients = await repo.findSendableClients(queued.map((r) => r.clientId));
  const byId = new Map(clients.map((c) => [c.id, c]));

  /**
   * Resolving the account can throw before a single letter is attempted — `open()` rejects a
   * sealed SMTP password when `SECRETS_KEY` is absent or has been rotated.
   *
   * Letting that escape would leave every row `queued` forever: the caller only logs, and the
   * screen would sit on "sending" with nothing to explain it. A stuck row that never resolves is
   * a worse lie than a failure, so the reason is written against each recipient instead.
   */
  let smtp: SmtpAccount;
  let from: string;
  let logo: Awaited<ReturnType<typeof loadLogo>>;
  try {
    smtp = smtpFor(account);
    from = fromHeader(account);
    logo = await loadLogo(firm);
  } catch (err) {
    const reason =
      err instanceof Error
        ? `Sender account unusable: ${err.message}`.slice(0, 300)
        : "Sender account unusable";
    console.error(
      `[mailouts] cannot resolve the sending account for mailout=${mailoutId}:`,
      err,
    );
    for (const row of queued) {
      await repo.markRecipient(row.id, { status: "failed", reason }).catch(() => {});
    }
    await notifyFailures(mailoutId, letter, senderId, queued.length);
    return;
  }

  let failures = 0;

  // Sequential on purpose: a burst of parallel connections is what gets a sending domain
  // rate-limited or greylisted, and there is no deadline here — the log is already visible.
  for (const row of queued) {
    const client = byId.get(row.clientId);
    if (!client) {
      await repo.markRecipient(row.id, {
        status: "failed",
        reason: "Client archived mid-send",
      });
      failures++;
      continue;
    }

    // The company is re-read from the client at delivery time rather than trusted from the row:
    // between writing the rows and sending, somebody may have deleted it. Failing loudly beats
    // sending a letter that greets a company the firm no longer has.
    const company = companyOf(client, row.companyId);
    if (row.companyId && !company) {
      await repo.markRecipient(row.id, {
        status: "failed",
        reason: "Company removed mid-send",
      });
      failures++;
      continue;
    }

    // `send()` mints a token for every commercial recipient before writing the rows, so this
    // cannot normally happen. It fails LOUDLY rather than falling through, because the fall-through
    // would be a commercial letter with no unsubscribe link — unlawful, and invisible.
    const token = client.mailPreference?.token ?? null;
    if (letter.kind === "commercial" && !token) {
      await repo.markRecipient(row.id, {
        status: "failed",
        reason: "No unsubscribe token — refused to send commercial mail without one",
      });
      failures++;
      continue;
    }

    const built = buildEmail(
      letter,
      { client, company },
      account,
      firm,
      token,
      mailoutId,
      cidSrc(logo),
    );
    const message: RawEmail = {
      to: row.email,
      subject: built.subject,
      html: built.html,
      text: built.text,
      from,
      replyTo: account.replyTo,
      account: smtp,
      attachments: logo ? [{ ...logo, cid: LOGO_CID }] : undefined,
      headers: built.headers,
    };
    try {
      const messageId = await sendRawEmail(message);
      await repo.markRecipient(row.id, {
        status: "sent",
        sentAt: new Date(),
        reason: null,
        messageId,
      });
    } catch (err) {
      // The reason is what the person reading the log will see, so it is the SENTENCE, not the
      // protocol text — `getaddrinfo ENOTFOUND` told them nothing except that something broke,
      // which the red pill beside it already said. The raw error still goes to the server log,
      // because that is what a hosting support desk asks for.
      const failure = explainSendError(err, { host: smtp.host, port: smtp.port });
      console.error(`[mailouts] send failed for recipient=${row.id} (${failure.fault}):`, err);
      // `.catch` on the marking too: if THAT throws, an unhandled rejection would abandon the
      // loop and strand every remaining recipient on `queued`. One lost status line is a much
      // smaller failure than a run that stops halfway without saying so.
      await repo
        .markRecipient(row.id, {
          status: "failed",
          reason: failure.message.slice(0, 300),
        })
        .catch((markErr) =>
          console.error(
            `[mailouts] could not record failure for recipient=${row.id}:`,
            markErr,
          ),
        );
      failures++;
    }
  }

  await notifyFailures(mailoutId, letter, senderId, failures);
}

/**
 * A run that closed with failures, told to the person who started it.
 *
 * Delivery happens AFTER the response returns — that is the whole design, a hundred SMTP
 * round-trips cannot live inside a request — so by the time a failure is known the sender has
 * closed the screen. The log said so; nobody reads the log.
 *
 * They are not the "actor" of a failure and so are not dropped from the recipient set: §5.4 is
 * about never being told about your OWN action, and nobody performs the act of a letter bouncing.
 */
async function notifyFailures(
  mailoutId: string,
  letter: Letter,
  senderId: string | null,
  failures: number,
) {
  if (failures === 0) return;
  /**
   * **One summary with a count** — §4.2's second clause. The per-recipient record already exists in
   * `MailoutRecipient`, which is the largest table in the product; a row each here would double it
   * for no answer it does not already give.
   *
   * Deduped by the run, an hour at a time, for the same reason the notification is: the stalled-send
   * sweep re-reads a mailout every ten minutes and one send must produce one line.
   *
   * This is also the call that proved the flushed-store path in `core/activity.ts` was needed:
   * delivery runs after the response, so there is no open request left to buffer into.
   */
  record("mailout.send_failed", {
    outcome: "failed",
    subjectId: mailoutId,
    subjectLabel: letter.subject,
    changes: { failed: failures, reason: "delivery" },
  });
  await notify("ops_mailout_errors", {
    // the RUN, not the day: one send, one notification, however often the sweep re-reads it
    dedup: mailoutId,
    authorId: senderId,
    vars: {
      failed: `${failures} ${failures === 1 ? "letter was" : "letters were"}`,
      mailout: letter.subject,
    },
    sub: "Open the mailout to see which addresses failed",
    link: { type: "mailout", id: mailoutId },
  });
}

// ── the log ──────────────────────────────────────────────────────────────────

export const EMPTY_DELIVERY_COUNTS = {
  sending: 0,
  sent: 0,
  delivered: 0,
  notDelivered: 0,
  notSent: 0,
  skipped: 0,
};

/** `DeliveryState` is snake_case on the wire; the tally reads better in the object's own idiom. */
const COUNT_KEY: Record<DeliveryState, keyof typeof EMPTY_DELIVERY_COUNTS> = {
  sending: "sending",
  sent: "sent",
  delivered: "delivered",
  not_delivered: "notDelivered",
  not_sent: "notSent",
  skipped: "skipped",
};

export async function countsFor(ids: string[]) {
  const rows = await repo.deliveryFacts(ids);
  const map = new Map<string, typeof EMPTY_DELIVERY_COUNTS>();
  for (const id of ids) map.set(id, { ...EMPTY_DELIVERY_COUNTS });
  const now = Date.now();
  for (const r of rows) {
    const entry = map.get(r.mailoutId);
    if (!entry) continue;
    const state = deliveryState(
      {
        status: r.status,
        sentAt: r.sentAt?.toISOString() ?? null,
        mailboxCheckedAt: r.mailout.senderAccount?.bounceCheckedAt?.toISOString() ?? null,
      },
      now,
    );
    entry[COUNT_KEY[state]] += 1;
  }
  return map;
}

type MailoutRow = NonNullable<Awaited<ReturnType<typeof repo.findMailout>>>;

function toMailout(m: MailoutRow, counts: typeof EMPTY_DELIVERY_COUNTS) {
  return {
    id: m.id,
    templateId: m.templateId,
    templateName: m.template?.name ?? null,
    subject: m.subject,
    heading: m.heading,
    body: m.body,
    kind: m.kind as MailoutKind,
    createdById: m.createdById,
    createdByName: m.createdBy ? personName(m.createdBy) : null,
    createdAt: m.createdAt.toISOString(),
    counts,
  };
}

export async function detail(id: string): Promise<MailoutDetail> {
  const m = await repo.findMailout(id);
  if (!m) throw new NotFoundError("Mailout not found");
  const counts = (await countsFor([id])).get(id)!;
  const recipients = await repo.listRecipients(id);
  const checkedAt = m.senderAccount?.bounceCheckedAt?.toISOString() ?? null;

  return {
    ...toMailout(m, counts),
    recipients: recipients.map((r) => ({
      id: r.id,
      clientId: r.clientId,
      companyId: r.companyId,
      clientName: clientLabel(r.client),
      companyName: r.company?.name ?? null,
      email: r.email,
      status: r.status,
      // Worked out here rather than on the screen, so the log, the client card and the counts
      // above can never disagree about whether one letter arrived.
      delivery: deliveryState({
        status: r.status,
        sentAt: r.sentAt?.toISOString() ?? null,
        mailboxCheckedAt: checkedAt,
      }),
      reason: r.reason,
      sentAt: r.sentAt?.toISOString() ?? null,
      bouncedAt: r.bouncedAt?.toISOString() ?? null,
    })),
  };
}

/**
 * Deliberately not filterable by client: the card has its own endpoint (`clientState`), which
 * renders each subject for THAT client. A `?clientId=` here would answer the same question with
 * raw `{{vars}}` — a second, subtly wrong way to ask it.
 */
export async function list(query: MailoutListQuery): Promise<MailoutList> {
  const [rows, total] = await repo.listMailouts(
    {},
    (query.page - 1) * query.pageSize,
    query.pageSize,
  );
  const counts = await countsFor(rows.map((r) => r.id));
  return {
    items: rows.map((m) => toMailout(m, counts.get(m.id) ?? EMPTY_DELIVERY_COUNTS)),
    total,
  };
}

// ── the client card ──────────────────────────────────────────────────────────

/**
 * The campaigns this client is signed up for — "what are we about to send them".
 *
 * Here rather than in `campaigns.service`, though it is entirely about campaigns: this is the
 * client card's question, the card is served from this file, and putting it next door would make
 * the two service modules import each other. A cycle between two files this size resolves today
 * and breaks on the day somebody adds a top-level constant to one of them.
 */
export async function clientCampaigns(clientId: string): Promise<ClientCampaign[]> {
  const rows = await campaignRepo.listClientCampaigns(clientId);
  if (rows.length === 0) return [];

  // ONE batched assessment for the whole list — see `assessClientPlans`. This used to be a call
  // per campaign, each re-loading the same client.
  const assessed = await assessClientPlans(
    clientId,
    rows.map((r) => ({
      templateId: r.campaign.templateId,
      kind: r.campaign.kind as MailoutKind,
      senderAccountId: r.campaign.senderAccountId,
      companyId: r.companyId,
    })),
  );

  return rows.map((r, i) => ({
    id: r.campaign.id,
    name: r.campaign.name,
    kind: r.campaign.kind as MailoutKind,
    rhythm: r.campaign.rhythm as CampaignRhythm,
    status: r.campaign.status as CampaignStatus,
    nextRunOn: isoDay(r.campaign.nextRunOn),
    companyId: r.companyId,
    companyName: r.company?.name ?? null,
    blockedReason: assessed[i],
  }));
}

export async function clientState(
  clientId: string,
  query: MailoutListQuery,
): Promise<ClientMailState> {
  const [clients, pref, [rows, historyTotal], firm, campaigns] = await Promise.all([
    repo.findSendableClients([clientId]),
    repo.getMailPreference(clientId),
    repo.listClientMailouts(clientId, (query.page - 1) * query.pageSize, query.pageSize),
    repo.getFirmProfile(),
    // what is queued up for them, alongside what has already gone — see the schema comment
    clientCampaigns(clientId),
  ]);

  // Render each subject for THIS client. The mailout row stores the template text with its
  // `{{vars}}` intact — right for a record of one send to many people, wrong here, where the
  // question is "what did we send *them*". Showing the raw template on a client's own card would
  // display a letter nobody ever received.
  //
  // Rendered per row against the mailbox that actually sent it: `{{firm_name}}` in a letter from
  // "ILLION Billing" must not read back as the default mailbox's name.
  const client = clients[0];
  const clientVars: MailVars = client
    ? {
        first_name: client.firstName,
        last_name: client.lastName,
        full_name: clientLabel(client),
        company: client.companyName,
        email: client.email,
        phone: client.phone,
        address: client.address,
      }
    : {};

  const retired = await repo.listDeadAddresses(
    [client?.email ?? null, ...(client?.companies ?? []).map((c) => c.email)].filter(
      (e): e is string => !!e,
    ),
  );

  return {
    deadAddresses: retired.map((d) => ({
      email: d.email,
      reason: d.reason,
      since: d.lastSeenAt.toISOString(),
    })),
    subscribed: !pref?.unsubscribedAt,
    unsubscribedAt: pref?.unsubscribedAt?.toISOString() ?? null,
    unsubscribedByName: pref?.unsubscribedBy ? personName(pref.unsubscribedBy) : null,
    unsubscribedFrom: pref?.unsubscribedFrom
      ? {
          mailoutId: pref.unsubscribedFrom.id,
          subject: pref.unsubscribedFrom.subject,
          campaignId: pref.unsubscribedFrom.campaignId,
          campaignName: pref.unsubscribedFrom.campaign?.name ?? null,
        }
      : null,
    campaigns,
    hasEmail: !!client?.email,
    // Own address first, then each company in the card's own order — the same order the client's
    // Companies tab shows, so the two screens never disagree about which company is which.
    targets: client
      ? [
          { companyId: null, name: clientLabel(client), email: client.email },
          ...client.companies.map((c) => ({ companyId: c.id, name: c.name, email: c.email })),
        ]
      : [],
    history: rows.map((r) => ({
      id: r.id,
      mailoutId: r.mailoutId,
      companyId: r.companyId,
      companyName: r.company?.name ?? null,
      // A letter addressed to one of this client's companies said that company's name — so the
      // subject is re-rendered with the company it actually went to, not with the client's label.
      subject: renderMailText(r.mailout.subject, {
        ...clientVars,
        ...(r.company ? { company: r.company.name } : {}),
        firm_name: r.mailout.senderAccount?.fromName ?? firm.name,
        firm_email: r.mailout.senderAccount?.fromEmail || config.MAIL_FROM,
      }).text,
      templateName: r.mailout.template?.name ?? null,
      kind: r.mailout.kind as MailoutKind,
      status: r.status,
      delivery: deliveryState({
        status: r.status,
        sentAt: r.sentAt?.toISOString() ?? null,
        mailboxCheckedAt: r.mailout.senderAccount?.bounceCheckedAt?.toISOString() ?? null,
      }),
      bouncedAt: r.bouncedAt?.toISOString() ?? null,
      reason: r.reason,
      sentAt: r.sentAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
    historyTotal,
  };
}

/**
 * One letter, as ONE addressee received it.
 *
 * The client card used to open the mailout-level detail, which lists every recipient — so opening
 * a letter from Olena's card showed Petro's name, address and skip reason. Correct in the Mailouts
 * log, a leak on a client's own card.
 *
 * Scoped by construction: the query matches on `(recipient row, client)`, so there is no list to
 * forget to filter. Keyed on the ROW rather than the mailout because one mailout may now reach
 * this client several times over — their own inbox and one per company — and those are different
 * letters with different `{{company}}` in them.
 *
 * The body is rendered with this addressee's values too: the stored snapshot keeps its `{{vars}}`,
 * which is right for a record of one send to many and wrong for "what did they actually get".
 */
export async function clientLetter(
  recipientId: string,
  clientId: string,
): Promise<ClientMailoutDetail> {
  const row = await repo.findClientLetter(recipientId, clientId);
  if (!row) throw new NotFoundError("This client did not receive that letter");

  const firm = await repo.getFirmProfile();
  const account = row.mailout.senderAccount;
  const vars: MailVars = {
    first_name: row.client.firstName,
    last_name: row.client.lastName,
    full_name: clientLabel(row.client),
    company: row.company ? row.company.name : row.client.companyName,
    email: row.email,
    phone: row.company?.phone || row.client.phone,
    address: row.client.address,
    firm_name: account?.fromName ?? firm.name,
    firm_email: account?.fromEmail || config.MAIL_FROM,
  };

  return {
    id: row.id,
    mailoutId: row.mailoutId,
    companyId: row.companyId,
    companyName: row.company?.name ?? null,
    subject: renderMailText(row.mailout.subject, vars).text,
    heading: row.mailout.heading ? renderMailText(row.mailout.heading, vars).text : null,
    body: renderMailText(row.mailout.body, vars).text,
    templateName: row.mailout.template?.name ?? null,
    kind: row.mailout.kind as MailoutKind,
    sentByName: row.mailout.createdBy ? personName(row.mailout.createdBy) : null,
    senderName: account?.name ?? null,
    createdAt: row.mailout.createdAt.toISOString(),
    status: row.status,
    delivery: deliveryState({
      status: row.status,
      sentAt: row.sentAt?.toISOString() ?? null,
      mailboxCheckedAt: row.mailout.senderAccount?.bounceCheckedAt?.toISOString() ?? null,
    }),
    bouncedAt: row.bouncedAt?.toISOString() ?? null,
    reason: row.reason,
    email: row.email,
    sentAt: row.sentAt?.toISOString() ?? null,
  };
}

/**
 * Defaults straight off the query schema, so "the first page" is defined in exactly one place.
 * Writing `{ page: 1, pageSize: 25 }` here would be a second copy of a number that already exists,
 * and the two would drift the first time the page size changed.
 */
const FIRST_PAGE = mailoutListQuery.parse({});

/**
 * Let a firm write to an address a server previously said was gone.
 *
 * Needed because the block is inferred, and inference can be wrong: a classification may misread a
 * server's wording, and a mailbox that was deleted can be recreated. A blocklist with no way out
 * would eventually cost the firm a client it could perfectly well have reached.
 *
 * The row is kept rather than deleted — `clearedAt` records that somebody vouched for it, and a
 * later report simply retires it again.
 */
export async function reviveAddress(actor: User, clientId: string, email: string) {
  const rows = await repo.listDeadAddresses([email]);
  if (!rows.length) throw new NotFoundError("That address is not blocked");
  await repo.reviveAddress(email, actor.id);
  // the other half of `client.email_retired`: the pair reads as a story on the client's card —
  // a server said the address was gone, and then somebody vouched for it
  record("client.email_revived", {
    subjectId: clientId,
    subjectLabel: email,
    clientId,
    changes: { email },
  });
  return clientState(clientId, FIRST_PAGE);
}

export async function setSubscription(actor: User, clientId: string, subscribed: boolean) {
  await repo.setUnsubscribed(clientId, subscribed ? null : new Date(), actor.id);
  // the FIRM doing it, which is a different act from the client clicking unsubscribe — that one
  // is `client.unsubscribed`, with the client as its actor
  record("client.mail_subscription_changed", {
    subjectId: clientId,
    clientId,
    changes: { subscribed },
  });
  return clientState(clientId, FIRST_PAGE);
}

// ── the public unsubscribe page ──────────────────────────────────────────────

/**
 * Applied by the client's own click. No actor — nobody in the firm did this.
 *
 * `fromMailoutId` comes out of the link and is therefore a CLAIM. It is stored only after checking
 * that the named mailout really did write to this client; otherwise it is dropped and the opt-out
 * still happens. Getting the opt-out right matters, knowing which letter prompted it is a nicety,
 * and the nicety must never be able to break the thing that matters.
 */
export async function unsubscribeByToken(
  token: string,
  fromMailoutId: string | null = null,
): Promise<void> {
  const pref = await repo.findByUnsubscribeToken(token);
  if (!pref) throw new NotFoundError("This unsubscribe link is not valid");
  if (pref.unsubscribedAt) return; // already done — say so calmly, do not error

  let source: string | null = null;
  if (fromMailoutId) {
    try {
      source = (await campaignRepo.mailoutIncludesClient(fromMailoutId, pref.clientId))
        ? fromMailoutId
        : null;
    } catch {
      source = null; // a malformed id must not cost the client their opt-out
    }
  }
  await repo.setUnsubscribed(pref.clientId, new Date(), null, source);
  /**
   * The client did this, so the client is the actor. The request is anonymous — the token is the
   * credential — and without this it would read "Anonymous", which is the one thing a record of
   * somebody withdrawing their consent should not say. `letter` is always present, `null` when the
   * link carried no letter we could verify, because a declared change key with nothing in it would
   * drop the event (§4.2) and this act must not be droppable.
   */
  const name = clientLabel(pref.client);
  setActivityActor({ kind: "client", clientId: pref.clientId, label: name });
  record("client.unsubscribed", {
    subjectId: pref.clientId,
    subjectLabel: name,
    clientId: pref.clientId,
    changes: { letter: source ? ((await repo.mailoutSubject(source))?.subject ?? null) : null },
  });
}

export async function unsubscribeTokenExists(token: string): Promise<boolean> {
  return !!(await repo.findByUnsubscribeToken(token));
}

/** The name the unsubscribe page says the client is leaving — the same one that signed the letter. */
export async function senderDisplayName(): Promise<string> {
  const account = await repo.findDefaultSenderAccount();
  return account?.fromName || (await repo.getFirmProfile()).name;
}

/**
 * The confirmation and result pages, rendered server-side.
 *
 * Deliberately not a SPA route: the person clicking has no account, the app is otherwise entirely
 * behind auth, and a static page with a form works in every mail client's in-app browser without
 * JavaScript.
 */
export function unsubscribePage(opts: {
  token: string;
  firmName: string;
  state: "confirm" | "done" | "invalid";
  /** carried through from the GET, so the POST that follows knows the letter too */
  fromMailoutId?: string | null;
}): string {
  const brand = "#37544F";
  const title =
    opts.state === "done"
      ? "You have been unsubscribed"
      : opts.state === "invalid"
        ? "This link is no longer valid"
        : "Unsubscribe from updates";

  const body =
    opts.state === "done"
      ? `<p>You will no longer receive news and updates from ${escapeHtml(opts.firmName)}.</p>
         <p style="color:#6b7a77;font-size:14px;">Invoices and messages about your account are not
         affected — you will keep receiving those.</p>`
      : opts.state === "invalid"
        ? `<p>We could not find this subscription. It may have already been removed.</p>`
        : `<p>Stop receiving news and updates from ${escapeHtml(opts.firmName)}?</p>
           <p style="color:#6b7a77;font-size:14px;">Invoices and messages about your account will
           still reach you.</p>
           <form method="post" action="/api/mailouts/unsubscribe/${escapeHtml(opts.token)}${
             opts.fromMailoutId ? `?m=${escapeHtml(opts.fromMailoutId)}` : ""
           }">
             <button type="submit" style="margin-top:8px;background:${brand};color:#fff;border:0;
               border-radius:8px;padding:11px 20px;font-size:15px;cursor:pointer;">
               Unsubscribe
             </button>
           </form>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title></head>
<body style="margin:0;background:#f4f6f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<div style="max-width:520px;margin:56px auto;background:#fff;border:1px solid #dfe5e3;border-radius:10px;padding:32px;">
  <div style="height:3px;width:44px;background:${brand};border-radius:2px;"></div>
  <h1 style="font-size:20px;color:${brand};margin:16px 0 14px;">${escapeHtml(title)}</h1>
  <div style="font-size:15px;line-height:1.6;color:#1f2a28;">${body}</div>
</div>
</body></html>`;
}

/**
 * Read every configured mailbox for delivery reports.
 *
 * Credentials are resolved here rather than in the reader, so the reader never touches
 * `SECRETS_KEY` and can be tested against a fake mailbox with no crypto in the way.
 */
export async function sweepBounces(read?: Parameters<typeof readBounces>[1]) {
  return readBounces(async (id) => {
    const account = await repo.findSenderAccount(id);
    if (!account) throw new Error("Mailbox disappeared mid-sweep");
    return imapFor(account);
  }, read);
}
