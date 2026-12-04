import { fetchSince } from "../../core/imap.js";
import { clientLabel } from "../../core/names.js";
import { notify } from "../../core/notify.js";
import { explainSendError } from "../../core/send-error.js";
import { bounceHeadline } from "@shared/delivery.js";
import { parseBounce, type Bounce } from "./bounce.js";
import { record } from "../../core/activity.js";
import * as repo from "./mailouts.repository.js";

/**
 * Reading every mailbox the firm sends from, and turning what comes back into an answer.
 *
 * **Every mailbox, not one.** A bounce goes to the envelope sender, and which mailbox that is, is
 * the hosting's decision — production shows them arriving somewhere other than the configured
 * `From`. Since matching is done on a key carried INSIDE the report, it does not matter which
 * mailbox a given bounce lands in: read them all, match whatever turns up.
 *
 * **One mailbox's failure is its own.** A host that is down must not stop the others being read,
 * so each is swept inside its own try and its error is recorded against it rather than thrown.
 */

/** The read side of a mailbox, injected so the suite needs no IMAP server. */
type Fetcher = typeof fetchSince;

/** How a bounce found its letter, kept for the log because the two are not equally certain. */
type MatchBy = "message-id" | "address";

export interface SweepResult {
  mailbox: string;
  read: number;
  matched: number;
  unmatched: number;
  retired: number;
  /** delay warnings read and left alone (`Action: delayed`) */
  delayed: number;
  error?: string;
}

/**
 * A delay warning: the relay is still retrying, so nothing is known about the letter yet.
 *
 * Left alone (owner, 2026-12-04): it marked letters Not delivered for ever, though most of them
 * arrive on a later try. The letter keeps its state; if the relay gives up, its final report marks
 * it then. This line is the warning's one trace, so it names the letter the report would have
 * marked, found the same way, read-only: the key alone is `-` when a server strips `References:`
 * (review, 2026-12-04). Ids, the code and the message's place in the mailbox; the address stays
 * out of the server log.
 *
 * The lookup is only for this line, so its failure is caught and said here rather than thrown: it
 * must not record the mailbox as unreadable and hold the bookmark on a report that marks nothing.
 */
async function noteDelay(mailbox: string, uid: number, bounce: Bounce): Promise<void> {
  let letter = "-";
  try {
    const hit = await findLetter(bounce, new Date());
    if (hit) letter = `${hit.letter.kind}:${hit.letter.id} by=${hit.by}`;
  } catch (err) {
    letter = "lookup-failed";
    console.error(
      `[mailouts] could not look up the letter of a delay warning, uid=${uid}:`,
      err,
    );
  }
  console.info(
    `[mailouts] delay warning left alone, mailbox=${mailbox} uid=${uid} key=${bounce.messageId ?? "-"} letter=${letter} code=${bounce.code || "-"}`,
  );
}

/**
 * Find the letter this report is about: a mailout's, or one an invoice was emailed with.
 *
 * The `Message-ID` is exact and is tried first. Falling back to the address is what makes the six
 * bounces already sitting in the firm's mailbox usable at all — they were sent before letters
 * carried a key — and it stays useful for any server that strips `References:`. It is narrowed to
 * letters sent BEFORE the report, most recent first, because a bounce cannot precede its cause, and
 * never to a letter whose own key differs from the one the report quotes.
 */
async function findLetter(bounce: Bounce, arrivedAt: Date) {
  if (bounce.messageId) {
    const exact = await repo.findLetterByMessageId(bounce.messageId);
    if (exact) return { letter: exact, by: "message-id" as MatchBy };
  }
  const near = await repo.findLetterByAddressBefore(bounce.email, arrivedAt, bounce.messageId);
  return near ? { letter: near, by: "address" as MatchBy } : null;
}

/**
 * Mark the letter not delivered, and say whose client the address belongs to.
 *
 * An invoice letter also tells whoever sent it (owner, 2026-12-04): they pressed Send and moved
 * on, and the client is waiting on a bill that never came. Told whatever the kind, as the card says
 * Not delivered for every kind: a relay that gives up after days of retries reports the last 4xx it
 * heard, which reads `transient` while the letter is dead (review, 2026-12-04). A delay warning
 * that says so (`Action: delayed`) never gets here (`noteDelay`). Deduped by the letter, so a report
 * read twice tells them once.
 */
async function markLetter(letter: repo.LetterRef, bounce: Bounce): Promise<string> {
  const facts = { reason: sentence(bounce), bounceCode: bounce.code, bounceKind: bounce.kind };
  if (letter.kind === "mailout") return (await repo.markBounced(letter.id, facts)).clientId;

  const marked = await repo.markInvoiceLetterBounced(letter.id, facts);
  const told = await notify("invoice_not_delivered", {
    dedup: marked.id,
    authorId: marked.sentById,
    vars: { number: marked.invoice.number, client: clientLabel(marked.invoice.client) },
    sub: `${marked.email}: ${facts.reason}`,
    link: { type: "invoice", id: marked.invoice.id },
  });
  // Not thrown: the bookmark has to move on, or every later report in this mailbox waits. The card
  // still says Not delivered; this line is how the missing notice is found.
  if (told.failed) {
    console.error(
      `[mailouts] invoice ${marked.invoice.number} not delivered, letter=${marked.id}: its notification failed`,
    );
  }
  return marked.invoice.clientId;
}

/**
 * The sentence a reader sees under a letter that did not arrive.
 *
 * The headline names the fault; the server's own words follow, because a bookkeeper ringing their
 * client wants to be able to say what the other end actually said. The protocol code is not here:
 * it is kept in `bounceCode` for anyone diagnosing, and shown nowhere.
 */
function sentence(bounce: Bounce): string {
  const detail = bounce.reason.replace(/^\d{3}[- ]?[\d.]*\s*/, "").trim();
  return `${bounceHeadline(bounce.kind)}${detail ? ` — ${detail}` : ""}`.slice(0, 300);
}

/** Read one mailbox and apply everything it holds. Never throws; failure is part of the result. */
async function sweepMailbox(
  account: {
    id: string;
    name: string;
    imapHost: string | null;
    imapPort: number | null;
    imapSecure: boolean | null;
    imapUser: string | null;
    smtpUser: string | null;
    bounceLastUid: number | null;
    bounceUidValidity: string | null;
    /** what it said last time, or null when it was answering — the whole test for "recovered" */
    bounceError: string | null;
  },
  credentials: Parameters<Fetcher>[0],
  read: Fetcher,
): Promise<SweepResult> {
  const out: SweepResult = {
    mailbox: account.name,
    read: 0,
    matched: 0,
    unmatched: 0,
    retired: 0,
    delayed: 0,
  };
  try {
    const { uidValidity, messages } = await read(credentials, account.bounceLastUid);
    // A reissued mailbox invalidates the bookmark: start again rather than skip everything.
    const restart =
      account.bounceUidValidity !== null && account.bounceUidValidity !== uidValidity;
    let lastUid = restart ? null : account.bounceLastUid;

    for (const message of messages) {
      out.read += 1;
      const bounce = parseBounce(message.source);
      if (bounce?.action === "delayed") {
        out.delayed += 1;
        await noteDelay(account.name, message.uid, bounce);
      } else if (bounce) {
        const hit = await findLetter(bounce, new Date());
        if (!hit) {
          out.unmatched += 1;
          // the one trace of a report about a letter no row holds: its key is what to look up.
          // No address: the server log is not where a client's address belongs.
          console.warn(
            `[mailouts] report not matched, mailbox=${account.name} key=${bounce.messageId ?? "-"} kind=${bounce.kind}`,
          );
        } else {
          out.matched += 1;
          const clientId = await markLetter(hit.letter, bounce);
          // ONLY a dead recipient retires an address. A refused greeting names a live client in
          // `Final-Recipient` while the fault is our own server, and a full mailbox exists — acting
          // on either would turn one misconfiguration into a blocklist of real clients.
          if (bounce.kind === "address") {
            await repo.retireAddress(bounce.email, bounce.code, sentence(bounce));
            /**
             * **A client silently became unreachable**, and until now the only trace was a row in a
             * blocklist nobody opens. The question is asked on the CLIENT's card — "why did they
             * stop getting our letters" — which is why this is in the general log and the sweep's
             * own `JobEvent` is not (activity-log.md §3.3).
             */
            record("client.email_retired", {
              subjectId: clientId,
              subjectLabel: bounce.email,
              clientId,
              changes: { email: bounce.email, reason: sentence(bounce) },
            });
            out.retired += 1;
          }
        }
      }
      // Moved for EVERY message, parsed or not: a report we cannot read must not be re-read for
      // ever, and ordinary mail in this box is simply not ours.
      lastUid = message.uid;
    }

    await repo.recordSweep(account.id, {
      bounceUidValidity: uidValidity,
      bounceLastUid: lastUid,
      bounceCheckedAt: new Date(),
      bounceError: null,
    });
    // only on the TRANSITION back: the sweep runs every fifteen minutes, and "still working" is
    // not an event. `bounceError` is what the mailbox said last time, so it is the whole test.
    if (account.bounceError) {
      record("mailbox.read_recovered", { subjectId: account.id, subjectLabel: account.name });
    }
  } catch (err) {
    const said = explainSendError(err, {
      host: account.imapHost,
      port: account.imapPort,
      protocol: "imap",
    }).message;
    out.error = said;
    // Recorded, not thrown: the next mailbox still gets read, and the screen shows this one as
    // broken rather than quietly stopping.
    await repo.recordSweep(account.id, { bounceError: said.slice(0, 300) }).catch(() => {});
    /**
     * A mailbox that stopped answering means bounces are no longer being read, which means dead
     * addresses stay live and letters keep going into them. Deduped to twice a day: the sweep runs
     * every fifteen minutes and a broken mailbox would otherwise write 96 rows a day, burying the
     * first one — which is the one that mattered.
     */
    record("mailbox.read_failed", {
      outcome: "failed",
      subjectId: account.id,
      subjectLabel: account.name,
      changes: { error: said },
    });
    console.error(`[mailouts] could not read ${account.name}:`, err);
  }
  return out;
}

/**
 * Sweep every mailbox that is configured to be read. Safe to run on a timer and safe to run twice.
 *
 * Idempotent by construction: the bookmark only ever moves forward, and applying the same report
 * to the same row a second time writes the same values.
 */
export async function readBounces(
  resolve: (id: string) => Promise<Parameters<Fetcher>[0]>,
  /**
   * Injected so the suite can replay real reports without an IMAP server — and so the parsing,
   * matching and retiring can be proven without a network at all. The default is the real thing.
   */
  read: Fetcher = fetchSince,
): Promise<SweepResult[]> {
  const accounts = await repo.listBounceMailboxes();
  const results: SweepResult[] = [];
  for (const account of accounts) {
    try {
      results.push(await sweepMailbox(account, await resolve(account.id), read));
    } catch (err) {
      // Resolving credentials can fail on its own — a sealed password with no `SECRETS_KEY`.
      const said = explainSendError(err, { protocol: "imap" }).message;
      results.push({
        mailbox: account.name,
        read: 0,
        matched: 0,
        unmatched: 0,
        retired: 0,
        delayed: 0,
        error: said,
      });
      await repo.recordSweep(account.id, { bounceError: said.slice(0, 300) }).catch(() => {});
    }
  }
  return results;
}
