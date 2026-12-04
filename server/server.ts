import { buildApp } from "./app.js";
import { ensureBaseData, ensureBootstrapAdmin, recordBootEvents } from "./core/bootstrap.js";
import { ensureAnnouncementsChannel, sweepChatFiles } from "./modules/chat/index.js";
import { purgeOldActivity } from "./core/activity.js";
import { config, strayBackupVariables } from "./core/config.js";
import { disconnectDb } from "./core/db.js";
import { closeTransports } from "./core/email.js";
import { ensureUploadsDir } from "./core/files.js";
import { sweepCron } from "@shared/notifications.js";
import { prisma } from "./core/db.js";
import { registerJob, startScheduler, stopScheduler } from "./core/scheduler.js";
import { purgeOldJobEvents } from "./core/job-health.js";
import { checkBackups } from "./core/backup-status.js";
import { checkStoredFiles } from "./core/storage-check.js";
import { purgeTrash } from "./modules/files/index.js";
import { purgeTrash as purgeSecretsTrash } from "./modules/secrets/index.js";
import { plural } from "@shared/text.js";
import { runDueCampaigns, sweepBounces, sweepStalledSends } from "./modules/mailouts/index.js";
import {
  purgeOldNotifications,
  runMeetingReminders,
  runNotificationSweep,
} from "./modules/notifications/index.js";
import { closedGateCount, unenforceableGates } from "./core/access.js";
import { generatePeriodInvoices } from "./modules/payments/index.js";
import { generateInternalTasks, generateSubscriptionTasks } from "./modules/tasks/index.js";

async function main() {
  const app = await buildApp();

  // the backup's credentials never belong to the app (backups-hardening.md §7.8); said, not refused
  const stray = strayBackupVariables();
  if (stray.length > 0) {
    app.log.error(
      { variables: stray },
      "backup credentials are in the app's environment — remove them from .env",
    );
  }

  await ensureUploadsDir();
  await ensureBaseData();
  await ensureBootstrapAdmin(app.log);
  // after the admin, so the very first boot of a fresh install puts them in it too
  await ensureAnnouncementsChannel();
  /**
   * After the admin, so a fresh install's very first rows read in the order they happened. Costs
   * one indexed query and one insert per boot, and answers the question every incident starts with:
   * what changed, and when (activity-log.md §3.3).
   */
  await recordBootEvents();

  /**
   * **Rows that say `closed` while nothing can enforce them.**
   *
   * Seeding real access states is the one irreversible step of the access rollout: roll back to an
   * image that predates a gate and its policy rows survive, so the firm believes an area is shut
   * while it is quietly open. Nothing else would ever report that — a stale row looks exactly like
   * a current one — so the server says so on the way up, every boot, at `error` level.
   */
  const orphaned = await unenforceableGates();
  if (orphaned.length > 0) {
    app.log.error(
      { gates: orphaned },
      "access policy rows name gates this build cannot enforce — those areas are OPEN. Deploy a " +
        "build that knows them, or delete the rows.",
    );
  }
  const closedGates = await closedGateCount();
  app.log.info({ closedGates }, "access policy loaded");

  // S6 job #1: subscription + internal templates → tasks on the rhythm day; catch-up = same sweep.
  // Each sweep is fault-isolated — one failing (e.g. a transient DB error) must not skip the other;
  // both are idempotent and self-heal on the next successful run.
  const runGeneration = async (label: "run" | "catch-up") => {
    let created = 0;
    let skipped = 0;
    for (const gen of [generateSubscriptionTasks, generateInternalTasks]) {
      try {
        created += (await gen()).created;
      } catch (err) {
        app.log.error({ err, sweep: gen.name }, "task generation sweep failed");
        // REPORTED, not only logged: nobody reads the log, and a subscription that quietly stops
        // producing tasks looks exactly like a subscription with nothing due (S9). The scheduler
        // stores what this returns; the System screen is where somebody finally sees it.
        skipped++;
      }
    }
    if (label === "catch-up" && created > 0)
      app.log.info({ created }, "scheduled tasks caught up");
    return { note: `${plural(created, "task")} created`, skipped, did: created };
  };
  registerJob({
    name: "subscription-task-generation",
    cronExpr: "5 3 * * *", // daily 03:05 firm time
    run: () => runGeneration("run"),
    catchUp: () => runGeneration("catch-up"),
  });

  // S7 job #2: one invoice per subscription period, issued on the service's billing day.
  // Same idempotent sweep for the daily run and the startup catch-up (unique subscription+period).
  const runBilling = async (label: "run" | "catch-up") => {
    const { created, failed } = await generatePeriodInvoices();
    if (created > 0) app.log.info({ created, label }, "period invoices issued");
    // per-subscription failures are isolated inside the sweep; surface them so a client that
    // silently stops being billed is visible somewhere a person looks
    if (failed > 0)
      app.log.error({ failed, label }, "period invoice sweep skipped subscriptions");
    return { note: `${plural(created, "invoice")} issued`, skipped: failed, did: created };
  };
  registerJob({
    name: "period-invoice-generation",
    cronExpr: "20 3 * * *", // daily 03:20 firm time, just after the task sweep
    run: () => runBilling("run"),
    catchUp: () => runBilling("catch-up"),
  });

  // S10.1 job #3: campaigns whose date has come.
  //
  // Late in the morning rather than at 03:00 with the others: these are letters people read, and a
  // newsletter timestamped 03:20 looks like it came from a machine, because it did. The sweep is
  // what makes downtime survivable — a date missed overnight fires on the next boot, once, because
  // `UNIQUE(campaignId, periodKey)` refuses a second run for the same occurrence.
  //
  // Unlike the task and invoice sweeps, this one does NOT catch up every missed date: after a late
  // run the next one is counted from today. A missing invoice is a missing fact worth recovering;
  // six months of newsletters arriving in one morning is not.
  const runCampaigns = async (label: "run" | "catch-up") => {
    const { fired, failed } = await runDueCampaigns();
    if (fired > 0) app.log.info({ fired, label }, "campaigns sent");
    if (failed > 0) app.log.error({ failed, label }, "campaign runs failed — still due");
    return { note: `${plural(fired, "campaign")} sent`, skipped: failed, did: fired };
  };
  registerJob({
    name: "campaign-sends",
    // HOURLY, not nightly: each campaign carries the time of day the firm chose, and a sweep that
    // ran once a day could only ever honour one of them. The sweep is cheap when nothing is due —
    // one indexed query on (status, nextRunOn) — and firing is still once per occurrence.
    cronExpr: "0 * * * *",
    run: () => runCampaigns("run"),
    catchUp: () => runCampaigns("catch-up"),
  });

  /**
   * Reading every mailbox back for delivery reports.
   *
   * Every fifteen minutes rather than hourly: a refusal comes back in seconds, and the sooner a
   * dead address is known the fewer letters are sent into it. Cheap when there is nothing new —
   * one IMAP connection per configured mailbox, fetching only UIDs above the last bookmark — and
   * a mailbox with no IMAP configured is not visited at all.
   *
   * No catch-up on boot: a sweep IS its own catch-up, because the bookmark is where it left off.
   */
  registerJob({
    name: "read-bounces",
    cronExpr: "*/15 * * * *",
    run: async () => {
      const results = await sweepBounces();
      let matched = 0;
      let delayed = 0;
      let unreadable = 0;
      for (const r of results) {
        if (r.error) {
          app.log.error({ mailbox: r.mailbox, err: r.error }, "mailbox unreadable");
          unreadable++;
        } else {
          matched += r.matched;
          delayed += r.delayed;
          if (r.matched || r.retired) app.log.info({ ...r }, "delivery reports applied");
          else if (r.delayed) app.log.info({ ...r }, "delay warnings left alone");
        }
      }
      const came = matched > 0 ? `${plural(matched, "letter")} came back` : "Nothing came back";
      // an unreadable mailbox is a SKIP, not a crash: the other mailboxes were read fine, and
      // `ops_mailbox_broken` already tells somebody which one it was
      return {
        // a delay warning marks nothing (2026-12-04), so the run's note is the one place it shows
        note: delayed > 0 ? `${came}, ${plural(delayed, "delay warning")} left alone` : came,
        skipped: unreadable,
        did: matched,
      };
    },
  });

  /**
   * Close out sends that died mid-flight.
   *
   * Delivery runs in the background after the response returns, so a restart leaves whatever it
   * had not reached at `queued` — reading as still in flight, forever. This is the sweep that
   * turns that into a definite `failed` a person can act on. It runs on BOOT as well as on a
   * timer, because the commonest way a send dies is the deploy that just restarted this process.
   */
  const closeStalledSends = async (label: string) => {
    const { closed } = await sweepStalledSends();
    if (closed > 0) app.log.warn({ closed, label }, "abandoned mailout rows closed as failed");
    return {
      note:
        closed > 0 ? `${plural(closed, "interrupted mailout")} closed` : "Nothing interrupted",
      did: closed,
    };
  };
  registerJob({
    name: "stalled-send-sweep",
    cronExpr: "*/10 * * * *",
    run: () => closeStalledSends("run"),
    catchUp: () => closeStalledSends("boot"),
  });

  /**
   * S9 job: the five triggers that are facts about the PASSAGE OF TIME rather than about somebody
   * doing something — a deadline arriving, a meeting being today, an invoice going past its due
   * day, a timer nobody stopped, a mailbox that stopped answering.
   *
   * After the working day starts, and AFTER the 03:05 task sweep and the 03:20 invoice sweep, so
   * the day's generated work already exists when deadlines are scanned — which is why the setting
   * refuses anything before 04:00. It is also when the night's sweep failures are reported, which is the only reason a
   * person hears about one.
   *
   * `catchUp` is deliberately NOT defined. Unlike an invoice, a missed notification has no value
   * the next morning: "your meeting is today" is wrong by then, and `task_overdue` is raised by
   * the next ordinary run anyway. The rule across the app is that a job catches up when the work
   * it missed still needs doing — the generating and sending jobs do; this one, the two
   * housekeeping purges and `read-bounces` do not.
   *
   * Note for the day a second app container exists: the in-process jobs have no leader election,
   * so this would double-run. Its writes are idempotent through `dedupKey`, so the cost is
   * duplicated queries and not duplicated mail — but it is one more entry on that list.
   */
  /**
   * The hour comes from the FIRM now, not from this file. Read once at boot; the settings screen
   * reschedules the job when somebody changes it, so a restart is never needed for it to take.
   */
  const firmSweepAt = (
    await prisma.firmProfile.findUnique({
      where: { id: 1 },
      select: { notifySweepAt: true },
    })
  )?.notifySweepAt;

  registerJob({
    name: "notification-sweep",
    cronExpr: sweepCron(firmSweepAt),
    /**
     * Reports UNCONDITIONALLY, and that is the point of the shape.
     *
     * It used to log only `if (raised > 0)`, so a morning with nothing due and a morning where
     * every single insert failed both produced no output whatsoever — indistinguishable, on the
     * one run of the day that matters most (audit, 2026-09-06). A pass that looked at forty things
     * and wrote none of them now says exactly that.
     *
     * Partial failures are RETURNED rather than recorded here, and the scheduler stores them
     * (`core/job-health.ts`). The module still notifies somebody about its own failure instead of
     * only writing it down, and the honest caveat stands: THIS sweep is what drains that register,
     * so its own failure is reported by the next morning's run rather than today's. What has
     * changed is that the failure now also sits on the System screen, where it does not need a
     * notification to be seen at all.
     */
    run: async () => {
      const { scanned, raised, alreadyRaised, failed } = await runNotificationSweep();
      app.log.info({ scanned, raised, alreadyRaised, failed }, "notification sweep finished");
      if (failed > 0) {
        app.log.error({ failed, scanned }, "notification sweep could not raise everything");
      }
      return {
        note: `${plural(scanned, "thing")} checked, ${plural(raised, "notification")} sent`,
        skipped: failed,
        did: raised,
      };
    },
  });

  /**
   * The module's second job, and the only frequent one: a reminder a few minutes before a meeting
   * that was booked with one.
   *
   * EVERY MINUTE, and it has to be. A five-minute reminder cannot be honoured by a job that wakes
   * every five — it would fire between five and ten minutes early, or miss entirely. The cost is
   * one indexed query over an hour-wide window, which is a handful of rows here.
   *
   * No `catchUp`, for the same reason the nightly sweep has none: a reminder for a meeting that
   * has already started is not a reminder. The pass itself skips anything past its start.
   *
   * One more entry on the "no leader election" list for the day a second container exists — but
   * the writes are idempotent through `dedupKey`, so a double run costs queries, not two chimes.
   */
  registerJob({
    name: "meeting-reminders",
    cronExpr: "* * * * *",
    /**
     * This one is quiet on purpose: it runs 1 440 times a day, and a line each would bury every
     * other message in the log. So it speaks only when it did something or could not — which is
     * the opposite choice from the nightly pass above, and for the opposite reason.
     */
    run: async () => {
      const { scanned, raised, alreadyRaised, failed } = await runMeetingReminders();
      if (raised > 0 || failed > 0) {
        app.log.info({ scanned, raised, alreadyRaised, failed }, "meeting reminders");
      }
      return {
        note:
          raised > 0 ? `${plural(raised, "reminder")} sent` : "No meeting was due a reminder",
        skipped: failed,
        did: raised,
      };
    },
  });

  /**
   * Housekeeping, in the shape `sessions:cleanup` already uses: read notifications older than 90
   * days go. Unread rows are never purged at any age — a notification nobody has seen has not
   * done its job yet. This is the first retention rule in the product (S9 §8.2).
   */
  registerJob({
    name: "notifications:retention",
    cronExpr: "10 4 * * *", // just after the session purge, on the same quiet hour
    run: async () => {
      const { purged } = await purgeOldNotifications();
      if (purged > 0) app.log.info({ purged }, "read notifications purged");
      // the System tab's own history is housekept by the same job, on the same schedule and the
      // same ninety days — one retention rule is easier to defend than two
      const events = await purgeOldJobEvents();
      if (events.purged > 0) app.log.info({ purged: events.purged }, "old job events purged");
      const total = purged + events.purged;
      return {
        note: total > 0 ? `${plural(total, "old record")} removed` : "Nothing to clear",
        did: total,
      };
    },
  });

  /**
   * The log's own housekeeping, in the shape `sessions:cleanup` and `notifications:retention`
   * already use — two years for ordinary events, seven for the classes a dispute or an examination
   * asks about (activity-log.md §11). The classes are declared per event in the registry, so this
   * job carries no list of its own to drift.
   *
   * At 05:00 rather than 04:10 with the other purge: they touch different tables and there is no
   * reason for two long deletes to overlap on the same quiet hour.
   */
  registerJob({
    name: "activity:retention",
    cronExpr: "0 5 * * *",
    run: async () => {
      const { purged } = await purgeOldActivity();
      if (purged > 0) app.log.info({ purged }, "old activity events purged");
      return {
        note: purged > 0 ? `${plural(purged, "old record")} removed` : "Nothing to clear",
        did: purged,
      };
    },
  });

  /**
   * The backups are taken by the HOST — scripts/backup/ under systemd timers — and this app holds
   * no key that reaches them, on purpose. It reads the status files the host leaves on a read-only
   * mount and throws when they say the backups have stopped: the throw is what paints Settings →
   * System red and puts the night on the morning's `ops_sweep_failed` report.
   *
   * 03:50: after the 02:00 backup, and before the earliest hour the notification sweep may run
   * (04:00), so a bad night is reported that same morning. No `catchUp`: at boot the 03:50 rules
   * would run at the wrong hour and turn every late-evening deploy into a false alarm.
   */
  registerJob({
    name: "backup:watchdog",
    cronExpr: "50 3 * * *",
    run: async () => ({ note: await checkBackups() }),
  });

  /**
   * The files, read back: a few stored files opened with the firm's key every night and measured
   * against their rows (files.md §14.4) — the one check that the store and SECRETS_KEY still work
   * together, which the backups cannot make. 03:40, before the 04:00 sweep, so a bad night is on
   * the same morning's report. No `catchUp`, like the backup check: it changes nothing, and a boot
   * is no reason to run it.
   */
  registerJob({
    name: "files:storage-check",
    cronExpr: "40 3 * * *",
    run: async () => ({ note: await checkStoredFiles() }),
  });

  /**
   * The Trash emptied (files.md §9): what has waited 30 days, at most 300 files a night. 04:30 is
   * clear of the 01:00 backup, whose restore test tolerates only a few files missing between the
   * dump and the copy, and outside the hour that repeats when the clocks go back. No `catchUp`:
   * the scheduler runs a catch-up on every boot, so every deploy would purge another batch.
   */
  registerJob({
    name: "files:purge",
    cronExpr: "30 4 * * *",
    run: () => purgeTrash(),
  });

  /**
   * The vault's Trash emptied (secrets.md §9), ten minutes after the library's and for the same
   * reasons: clear of the 01:00 backup, outside the hour that repeats when the clocks go back, and
   * with no `catchUp`, since the scheduler runs one on every boot and a deploy would purge again.
   * No cap either: a secret is a row, not an object in a bucket.
   */
  registerJob({
    name: "secrets:purge",
    cronExpr: "40 4 * * *",
    run: () => purgeSecretsTrash(),
  });

  /**
   * **Files uploaded into a chat whose message was never sent** (chat.md §6.1): a file picked, sent
   * up, and then the tab closed. Nothing reaches them and nothing ever will, so a day later their
   * bytes and their rows go. Ten minutes after the vault's purge, for the same reasons: clear of
   * the 01:00 backup, outside the hour that repeats when the clocks go back, and no catch-up, since
   * every deploy would otherwise sweep again.
   */
  registerJob({
    name: "chat:unsent-files",
    cronExpr: "50 4 * * *",
    run: async () => {
      const { gone, stranded } = await sweepChatFiles();
      const said = [
        gone > 0 ? `${plural(gone, "unsent file")} removed` : "",
        // empty every night it is asked; the night it is not, a delete did not finish its work
        stranded > 0 ? `${plural(stranded, "file")} no message carried any more` : "",
      ].filter(Boolean);
      return {
        note: said.length > 0 ? said.join("; ") : "Nothing to clear",
        did: gone + stranded,
      };
    },
  });

  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  await startScheduler(app.log);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    await stopScheduler();
    closeTransports(); // pooled SMTP sockets are real connections somebody else is holding open
    await app.close();
    await disconnectDb();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
