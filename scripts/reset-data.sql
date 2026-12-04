-- Wipe every CLIENT record; keep the team and the firm's own configuration.
--
-- What survives, and why:
--   • User / Session / AuthToken  — the team stays signed in.
--   • FirmProfile                 — the firm's requisites, postal address and invoice counter are
--                                   settings, not client data. Recreating them by hand after every
--                                   reset lost real setup (user, 2026-08-26).
--   • MailSenderAccount           — the configured mailbox (From, signature, SMTP/IMAP) for the
--                                   same reason. The letters it SENT still go.
--   • PaymentDetails              — the firm's bank accounts invoices print, for the same reason.
--                                   The clients and invoices that point at them still go.
--   • InvoiceItem                 — the positions an invoice picks from, for the same reason.
--                                   The invoice lines that came from them still go.
--   • the ONE default Service     — the one flagged `autoAddToNewClients`, which every new client
--                                   is given on create. Without it a fresh client has no paid
--                                   container at all. Every OTHER service goes.
--   • avatar and logo files       — the File rows the kept rows point at. A kept FirmProfile whose
--                                   logo had vanished is exactly the surprise this file avoids.
--
-- DELETE, not TRUNCATE: `TRUNCATE ... CASCADE` reaches through User.avatarFileId -> File and takes
-- the USERS with it. DELETE only ever touches the rows named here.
--
-- The base data at the bottom (priorities, columns, sources) is recreated by `ensureBaseData()`
-- the next time the app boots — which is why this runs BEFORE the deploy.
BEGIN;

-- ── mailouts (S10/S10.1) ─────────────────────────────────────────────────────
-- Before "Company", not after: MailoutRecipient.companyId is ON DELETE RESTRICT, so a company
-- that was ever written to blocks the wipe — and a failed reset stops the deploy right after the
-- dump, leaving the server neither reset nor updated.
--
-- Campaign before EmailTemplate for the same reason (Campaign.templateId is RESTRICT).
-- MailSenderAccount is NOT here (see the header): the mailbox is configuration, and the tables that
-- point at it — EmailTemplate, Mailout, Campaign here, InvoiceLetter with the invoices below — are
-- all emptied.
DELETE FROM "MailoutRecipient";
DELETE FROM "CampaignRecipient";
DELETE FROM "CampaignDate";
DELETE FROM "ClientMailPreference";
-- Addresses a receiving server said were gone. They name client addresses, so they go with the
-- clients: keeping them would blocklist an address a fresh import might legitimately reuse.
DELETE FROM "DeadEmailAddress";
DELETE FROM "Mailout";
DELETE FROM "Campaign";
DELETE FROM "EmailTemplate";

-- Children first, parents after.
--
-- Rows that would CASCADE from a parent below are still named here on purpose. A cascade is
-- invisible to a reader and, worse, to the next migration: `MailoutRecipient.companyId` was a
-- cascade until it became RESTRICT, and the wipe broke on a server. An explicit DELETE costs
-- nothing on an empty table and survives that change. `server/schema-invariants.test.ts` holds
-- this file to every table the database has.
DELETE FROM "PaymentAuditLog";
DELETE FROM "Payment";
-- Who edited or deleted an interval of somebody's working time. It goes with the entries it
-- describes, exactly as "PaymentAuditLog" and "SecretAuditLog" go with theirs: after a reset the
-- tasks it names do not exist, so a journal of edits to them records nothing anybody can read.
-- ("UserRoleAuditLog" is NOT here — it is about the team, and the team survives a reset. It is
-- named in the KEPT list in server/schema-invariants.test.ts, which makes that a decision.)
DELETE FROM "TimeEntryAuditLog";
DELETE FROM "TimeEntry";
DELETE FROM "Subtask";
DELETE FROM "TaskAssignee";
DELETE FROM "TaskComment";
DELETE FROM "Task";
DELETE FROM "InvoiceLine";
-- The pay link's Checkout Sessions and Stripe's webhook events about invoices (payments.md §11).
-- RESTRICT to the invoice, so before it. Events about no invoice are not client data and stay:
-- the newest is Settings → System's "last webhook", which would otherwise read as a dead endpoint.
DELETE FROM "StripeEvent" WHERE "invoiceId" IS NOT NULL;
DELETE FROM "StripeCheckout";
-- The letters invoices were emailed with (payments.md §12). RESTRICT to the invoice, so before it.
DELETE FROM "InvoiceLetter";
DELETE FROM "Invoice";
DELETE FROM "SubscriptionPeriod";
DELETE FROM "Subscription";
DELETE FROM "MeetingParticipant";
DELETE FROM "Meeting";

-- Notifications (S9). The TRAY goes: it is transient, and a reset firm has nothing to be notified
-- about — every row in it points at a task, meeting or invoice that is about to stop existing.
-- "NotificationPreference" and "NotificationPolicy" are NOT here: preferences belong to users, who
-- survive a reset, and the policy is firm configuration like FirmProfile and MailSenderAccount.
-- Both are named in the KEPT list in server/schema-invariants.test.ts, which is what makes that a
-- decision rather than an omission.
DELETE FROM "Notification";
-- ("Reminder" was here. Migration 20260811090000_mailouts dropped that table — it was a
-- design-phase stub nothing ever wrote to. Left in, this line failed with 42P01 and took the
-- whole reset, and therefore the deploy, down with it.)
-- personal pins on the clients list. Cascades from "Client" below, but named here like the rest:
-- a cascade is invisible to the next migration, and this file is checked table by table.
DELETE FROM "ClientPin";
DELETE FROM "ClientPerson";
-- The vault (secrets.md §3.3, §14). The CLIENTS' secrets go, and their journal rows with them.
-- Company and My secrets STAY, with their own journal rows: the firm's own credentials (IRS
-- e-Services, EFTPS, the office Wi-Fi) are configuration, like the mailbox the CRM sends from, and a
-- reset that wiped them would cost a real afternoon to put back. This is the one place in this file
-- where a table is deliberately cleared in part, which is why every line carries a WHERE.
-- A kept secret may have sat in a client's list once (an admin moved it out), and its journal rows
-- from then carry that client. They keep the act and lose the client: deleting them, or leaving
-- them to the cascade from "Client" below, would take a kept credential's history with it. Then
-- every row about a client goes, and so does the whole journal of each client secret, including
-- the rows it gathered in Company before it was moved into a client.
UPDATE "SecretAuditLog" SET "clientId" = NULL
WHERE "clientId" IS NOT NULL
  AND "secretId" IN (SELECT id FROM "ClientSecret" WHERE space <> 'client');
DELETE FROM "SecretAuditLog"
WHERE "clientId" IS NOT NULL
   OR "secretId" IN (SELECT id FROM "ClientSecret" WHERE space = 'client');
DELETE FROM "ClientSecret" WHERE space = 'client';
DELETE FROM "Company";

-- Every file EXCEPT the ones a kept row points at. Client documents go; the team's avatars and the
-- firm's two logos stay, because the rows that own them stay. `scripts/prune-uploads.ts` deletes
-- the bytes of everything dropped here — run it after the deploy, when the new image is up.
-- A file attached to a secret the vault keeps stays with it (secrets.md §21): the clients' secrets
-- went above, and their files with them through the cascade, so every attachment still here belongs
-- to Company or to somebody's My secrets. A file sent in a chat goes here, with the chats below it
-- (chat.md §6.3): the link rows follow through their cascade.
DELETE FROM "File" f
WHERE NOT EXISTS (SELECT 1 FROM "User" u WHERE u."avatarFileId" = f.id)
  AND NOT EXISTS (SELECT 1 FROM "FirmProfile" p WHERE p."logoFileId" = f.id)
  AND NOT EXISTS (SELECT 1 FROM "FirmProfile" p WHERE p."mailLogoFileId" = f.id)
  AND f."secretId" IS NULL;

-- The library's folders (files.md §4), My files and Company included, as their files went just
-- above. After the files, which the RESTRICT on File's folder key requires, and before "Client",
-- which a client's folders hold on to. One statement takes the whole tree: its own key is RESTRICT
-- too, and nothing is left under any of them.
DELETE FROM "Folder";

DELETE FROM "Client";
DELETE FROM "Lead";
DELETE FROM "Notification";

-- The catalog, minus the one service every new client is given. Templates first: TaskTemplate
-- would CASCADE from the service anyway, but naming it keeps this file readable and keeps the
-- invariant test's "every table is accounted for" check honest.
DELETE FROM "TaskTemplate" WHERE "serviceId" NOT IN (SELECT id FROM "Service" WHERE "autoAddToNewClients");
-- A service's stages go with it, as its templates do; the tasks that stood on them are gone above.
-- Guarded: this file runs BEFORE the deploy's migrations, so on the deploy that brings the table
-- it does not exist yet, and a bare DELETE stopped that `--reset` after the dump (2026-10-08).
-- PL/pgSQL resolves a table only when it runs the statement, so the untaken branch costs nothing.
-- The rows would go with the services by CASCADE anyway; the statement is named to be read.
DO $$
BEGIN
  IF to_regclass('public."ServiceStage"') IS NOT NULL THEN
    DELETE FROM "ServiceStage" WHERE "serviceId" NOT IN (SELECT id FROM "Service" WHERE "autoAddToNewClients");
  END IF;
END $$;
DELETE FROM "Service" WHERE NOT "autoAddToNewClients";

-- base data — recreated on the next boot by ensureBaseData()
DELETE FROM "TaskColumn";
DELETE FROM "Priority";
DELETE FROM "SourceOption";
-- after "Lead" above, which is what the RESTRICT on Lead.stageId requires
DELETE FROM "LeadStage";

-- The chat (chat.md §3.3): every chat, message, reaction, pin, poll and vote. Chats are working data
-- full of client names, so they go with the clients. "Last seen" is the team's, but it means nothing
-- without the chats and costs nothing to lose. The announcements channel is recreated empty on the
-- next boot, with every active person in it (server/modules/chat/chat.bootstrap.ts).
DELETE FROM "ChatPollVote";
DELETE FROM "ChatPoll";
DELETE FROM "ChatReaction";
DELETE FROM "ChatPin";
-- already empty: their files went with every other file above, and this cascades from them. Named
-- so the table is accounted for, and so it still holds if that order ever changes.
DELETE FROM "ChatMessageFile";
-- the words of every message, as keyed hashes (chat.md §8); cascades from the messages below
DELETE FROM "ChatSearchToken";
DELETE FROM "ChatMessage";
DELETE FROM "ChatMember";
DELETE FROM "Chat";
DELETE FROM "ChatPresence";

-- Failed-sign-in counters (docs/modules/two-factor.md §9). About the team's addresses rather than
-- clients, but transient — a quiet quarter of an hour forgets them anyway — so clearing them costs
-- nothing. Named here rather than kept, which is the decision the invariant test asks for.
DELETE FROM "SignInThrottle";
-- The second step of a sign-in in progress (two-factor.md §5.2): five minutes long at most. The
-- credentials and recovery codes it hangs off are the team's and are KEPT — see the invariant test.
DELETE FROM "TwoFactorChallenge";

COMMIT;
