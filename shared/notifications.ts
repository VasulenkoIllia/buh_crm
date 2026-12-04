/**
 * Every notification the firm can raise — the trigger registry.
 *
 * This is the SOURCE, not a copy. The emitter reads its text template from here, the policy screen
 * and the profile screen render from here, and `ensureBaseData` seeds one policy row per key. A
 * trigger therefore cannot exist in the UI and not in the code, or the reverse, and adding one
 * later is a constant plus a seeded row — no migration.
 *
 * Modelled on `shared/system-tasks.ts`, and zero-dependency for the same reason: importing a VALUE
 * out of a schema module pulls the whole zod runtime into the browser bundle — measured at
 * +433 kB — and this one is read by the UI.
 */

/**
 * TYPE-only, and that keeps the promise this file makes.
 *
 * The rule above is about importing a VALUE — that is what drags a runtime into the browser
 * bundle. A type is erased at build time and costs nothing, and it is what makes a mistyped gate
 * key fail the build instead of quietly notifying nobody.
 */
import type { GateKey } from "./access.js";

export type NotificationGroup =
  "tasks" | "discussion" | "meetings" | "billing" | "ops" | "personal";

/**
 * How the emitter finds the people to notify.
 *
 * `participant` and `mentioned` are DERIVED, never stored. When task comments become chat threads
 * one query changes in one function; had this been a watchers table, the comment migration would
 * have had to migrate watcher rows too.
 */
export type RecipientRole =
  | "assignee" // the task's assignees (TaskAssignee)
  | "author" // who created the record (Task.createdById — null for generated tasks)
  | "participant" // DERIVED: whoever has already written in the thread
  | "mentioned" // DERIVED: named with @ in the body — reserved, no parser exists yet
  | "admin" // every active admin
  | "custom" // the explicit user list on the policy row
  | "self" // the person the fact is ABOUT — the one role that may be the actor
  | "gate" // OUTCOME only: recorded when `recipientGate` matched. Never listed in `roles`.
  | "client_owner"; // reserved — no such concept until the roles package. Never seeded.

/**
 * `sound` is a channel, not a switch of its own.
 *
 * It obeys the same two rules the other two do — the firm decides whether it is allowed at all,
 * each person decides whether they want it — so modelling it any other way would have meant a
 * second, parallel pair of settings screens for one boolean. It is the only channel the SERVER
 * does not deliver: the decision is made and stored here, and the browser plays it (S9.1).
 */
export type NotificationChannel = "in_app" | "email" | "sound";

export type NotificationTriggerKey =
  | "task_assigned"
  | "task_comment"
  | "task_deadline_changed"
  | "task_deadline_near"
  | "task_overdue"
  | "task_done"
  | "task_reopened"
  | "task_cancelled"
  | "meeting_invited"
  | "meeting_today"
  | "meeting_moved"
  | "meeting_cancelled"
  | "meeting_restored"
  | "meeting_uninvited"
  | "meeting_soon"
  | "invoice_overdue"
  | "invoice_paid_online"
  | "invoice_online_attention"
  | "invoice_not_delivered"
  | "ops_mailbox_broken"
  | "ops_sweep_failed"
  | "ops_mailout_errors"
  | "timer_left_running";

export interface NotificationTriggerSpec {
  group: NotificationGroup;
  /** the row's first line in the tray, rendered from ctx — `{name}` placeholders */
  title: string;
  /** in plain words, when it fires — shown in the policy screen */
  when: string;
  /** why it exists, i.e. the miss it prevents */
  why: string;
  source: "event" | "sweep";
  /** ORDER MATTERS: a person matched by two roles is notified as the first one listed */
  defaultRecipients: RecipientRole[];
  defaultInApp: boolean;
  defaultEmail: boolean;
  /** a chime when it arrives, for the person who is at their desk right now */
  defaultSound: boolean;
  /** a personal off cannot override it. Seeded false everywhere; reserved for the security package */
  mandatory: boolean;
  /**
   * What the dedup key identifies, and therefore whether the ROW may ever be deleted.
   *
   * `occurrence` — the key carries an instant or a naturally one-off id (a comment, a mailout run,
   * a specific start time). The same key can never come round again, so the row is free to be
   * purged once it is old and read.
   *
   * `record` — the key is a bare record id, and the row IS the memory that stops a second raise.
   * `task_overdue:{taskId}` promises "once per task, for good"; delete the row and the next sweep
   * raises and mails it again. The retention purge did exactly that, ninety days later, to the
   * three triggers people would least expect to repeat (audit, 2026-09-06).
   */
  dedupScope: "record" | "occurrence";
  /**
   * The permission area this trigger MAY be routed by — offered on the settings screen, and off
   * until somebody turns it on.
   *
   * Set only on the triggers that address an AUDIENCE rather than a subject. The
   * others reach the person the thing is about — the assignee, the participant, the author — and
   * a gate is meaningless for those.
   *
   * It exists because two systems had started answering "who should see this": notifications by
   * role (`admin`), permissions by gate (`billing`). They drift both ways — a bookkeeper given the
   * billing gate gets no overdue-invoice notice, and an admin whose billing gate was closed still
   * gets one, about a screen they cannot open.
   *
   * **An option and not a default, deliberately.** Routing `invoice_overdue` by `billing` out of
   * the box would have widened it from two admins to everybody, because `billing` ships open to
   * the `user` role — the exact opposite of the request that prompted this (user, 2026-09-08).
   * A firm that wants "whoever can see it, hears about it" switches it on and can see what
   * changed; nobody has their audience widened by a deploy.
   */
  gateOption?: GateKey;
}

/**
 * The settings buckets, in the order both screens render them.
 */
export const NOTIFICATION_GROUPS: Record<NotificationGroup, { label: string; order: number }> =
  {
    tasks: { label: "Tasks", order: 0 },
    discussion: { label: "Discussion", order: 1 },
    meetings: { label: "Meetings", order: 2 },
    billing: { label: "Billing", order: 3 },
    ops: { label: "Operations", order: 4 },
    personal: { label: "Personal", order: 5 },
  };

/**
 * The triggers here were trimmed from a much longer list of candidates by one rule:
 *
 *   > A lifecycle event of a record → yes. A step of ordinary work → no.
 *
 * A lifecycle event fires once per record and changes what somebody does next. A work step fires
 * dozens of times a day and IS the work — a card moved between columns, a subtask ticked, a
 * priority changed. Those are excluded on purpose (docs/modules/notifications.md §3.4).
 *
 * `defaultSound` is the most conservative of the three, and deliberately so: a chime is the only
 * channel that interrupts somebody who is not looking. It is on where a PERSON just did something
 * that concerns you — an assignment, a comment, an invitation, a meeting moved or called off — and
 * off for every sweep but the one that fires minutes before you are late, because sweeps land
 * together and a chime each would be a burst of noise on the hour. (The browser coalesces a poll to one sound anyway, but
 * defaulting them on would still be wrong.)
 *
 * `defaultEmail` is the one judgement call that is not simply "on": the bell is the channel of
 * record, and mail exists for the things you would miss while NOT looking at the CRM. So the
 * lifecycle facts that start or move somebody's day get mail, and the conversational ones — a
 * comment, a completion, a reopen — stay in the tray, where they cost nothing to ignore. Every
 * trigger still ALLOWS mail, so anyone can turn theirs on.
 */
export const NOTIFICATION_TRIGGERS: Record<NotificationTriggerKey, NotificationTriggerSpec> = {
  task_assigned: {
    group: "tasks",
    title: "{actor} assigned you: {task}",
    when: "Someone is added to a task's assignees.",
    why: "Work handed to you should reach you, not wait to be noticed on the board.",
    source: "event",
    defaultRecipients: ["assignee"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: true,
    dedupScope: "record",
    mandatory: false,
  },
  task_comment: {
    group: "discussion",
    title: "{actor} commented on: {task}",
    when: "A comment is posted on a task.",
    why: "A question asked on a card is answered only if the people on it hear about it.",
    source: "event",
    defaultRecipients: ["assignee", "author", "participant"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: true,
    dedupScope: "occurrence",
    mandatory: false,
  },
  task_deadline_changed: {
    group: "tasks",
    title: "Deadline moved to {deadline}: {task}",
    when: "A task's deadline is written to a different value.",
    why: "The date you planned your week around changed, and nothing else would say so.",
    source: "event",
    defaultRecipients: ["assignee"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  task_deadline_near: {
    group: "tasks",
    // `{when}` is "tomorrow", "in 3 days" — supplied by the sweep, which knows what the firm set.
    // It said "Due tomorrow" outright until the lead time became a setting (S9.2), at which point
    // the line would have been a lie on every firm that changed it.
    title: "Due {when}: {task}",
    when: "The deadline is close — how close is set by the firm, and checked once a day.",
    why: "One day's warning is the difference between finishing work and explaining it.",
    source: "sweep",
    defaultRecipients: ["assignee"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  task_overdue: {
    group: "tasks",
    title: "Overdue: {task}",
    when: "The deadline has passed and the task is still open. Once per task, ever.",
    why: "Late work stops being visible the moment it scrolls off the board.",
    source: "sweep",
    defaultRecipients: ["assignee"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  task_done: {
    group: "tasks",
    title: "{actor} completed: {task}",
    when: "A task is completed by somebody other than the person who created it.",
    why: "Whoever asked for the work is the one waiting on it.",
    source: "event",
    defaultRecipients: ["author"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  task_reopened: {
    group: "tasks",
    title: "{actor} reopened: {task}",
    when: "A completed task is put back to open.",
    why: "Work you had finished is yours again, and the board alone will not say it.",
    source: "event",
    defaultRecipients: ["assignee"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  task_cancelled: {
    group: "tasks",
    title: "{actor} cancelled: {task}",
    when: "A task is called off.",
    why: "Stopping work you were about to start is only possible if you hear in time.",
    source: "event",
    defaultRecipients: ["assignee"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  meeting_invited: {
    group: "meetings",
    title: "{actor} invited you: {meeting}",
    when: "You are added to a meeting's participants.",
    why: "A meeting booked in your diary by someone else is the definition of news.",
    source: "event",
    // `self` as well as `participant`: somebody removed and then put back has a spent
    // once-per-meeting key, so the re-invite is addressed to them alone on a fresh one.
    defaultRecipients: ["participant", "self"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: true,
    dedupScope: "record",
    mandatory: false,
  },
  meeting_today: {
    group: "meetings",
    title: "Today at {time}: {meeting}",
    when: "A meeting you are in starts today.",
    why: "The calendar is a screen people open, not one they live on.",
    source: "sweep",
    defaultRecipients: ["participant"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  meeting_moved: {
    group: "meetings",
    title: "Moved to {when}: {meeting}",
    when: "A meeting's start time is written to a different instant.",
    why: "Turning up to a moved meeting is the failure this exists to prevent.",
    source: "event",
    defaultRecipients: ["participant"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: true,
    dedupScope: "occurrence",
    mandatory: false,
  },
  meeting_cancelled: {
    group: "meetings",
    title: "{actor} cancelled: {meeting}",
    when: "A meeting is called off.",
    why: "Turning up to a meeting that is not happening is the one outcome worse than missing it.",
    source: "event",
    /**
     * Participants AND the task's assignees. They start out as the same people — `openTaskFor`
     * assigns a meeting's task to whoever is coming — but a task can be handed on afterwards, and
     * the person now holding "prepare for Tuesday's review" is the one who needs to hear that
     * Tuesday's review is off. The task is deliberately NOT cancelled with the meeting: whether
     * the preparation is still worth doing is a person's call, not the system's (user,
     * 2026-09-06).
     */
    defaultRecipients: ["participant", "assignee"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: true,
    dedupScope: "occurrence",
    mandatory: false,
  },
  meeting_restored: {
    group: "meetings",
    title: "{actor} put it back on: {meeting}",
    when: "A cancelled meeting is reinstated.",
    why: "Somebody who rearranged their day around the cancellation has to hear it is back.",
    source: "event",
    defaultRecipients: ["participant"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  meeting_uninvited: {
    group: "meetings",
    title: "{actor} took you off: {meeting}",
    when: "You are removed from a meeting's participants.",
    why: "The meeting simply vanishes from your calendar, and nothing else would say why.",
    source: "event",
    // `participant` cannot find them — they are not one any more — so the emitter is called once
    // per removed person, addressed to them by `self`.
    defaultRecipients: ["self"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  meeting_soon: {
    group: "meetings",
    title: "Starts {when}: {meeting}",
    when: "Shortly before a meeting that was booked with a reminder.",
    why: "`meeting_today` is for planning the day; this is for the five minutes before you are late.",
    source: "sweep",
    defaultRecipients: ["participant"],
    defaultInApp: true,
    // a letter fifteen minutes ahead arrives after the moment it was for, and lands in an inbox
    // nobody is watching. The chime is the point of this one.
    defaultEmail: false,
    defaultSound: true,
    dedupScope: "occurrence",
    mandatory: false,
  },
  invoice_overdue: {
    gateOption: "billing",
    group: "billing",
    title: "Invoice {number} is overdue — {client}",
    when: "An invoice passes its due day still unpaid. Once per invoice, ever.",
    why: "Debt that nobody is told about is debt nobody chases.",
    source: "sweep",
    defaultRecipients: ["admin", "custom"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  /**
   * Its own trigger so the firm can switch it off on its own (owner, 2026-11-12): good news, and
   * the bell is enough for it, so no letter by default. Keyed by Stripe's event, which never comes
   * round again.
   */
  invoice_paid_online: {
    gateOption: "billing",
    group: "billing",
    title: "Invoice {number} was paid online: {client}",
    when: "A client pays an invoice by card through its pay link, and the CRM records it.",
    why: "Money that came in by itself is otherwise noticed only by whoever opens the invoice next.",
    source: "event",
    defaultRecipients: ["admin", "custom"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  /**
   * One trigger for the three things in Stripe a person has to act on: money the invoice could not
   * take, a refund and a dispute (payments.md §11). Nothing changes money on its own, so without
   * this the CRM and Stripe would disagree in silence.
   */
  invoice_online_attention: {
    gateOption: "billing",
    group: "billing",
    title: "Invoice {number}: {problem}",
    when:
      "Money paid online cannot be recorded by itself, or a card payment is refunded or disputed " +
      "in Stripe.",
    why:
      "The CRM leaves the money as it is in all three cases, so until somebody corrects the " +
      "payment by hand the invoice and Stripe say different things.",
    source: "event",
    defaultRecipients: ["admin", "custom"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  /**
   * Raised by the bounce reader when a report comes back for a letter an invoice was emailed with
   * (payments.md §12). To whoever pressed Send, as `ops_mailout_errors` goes to whoever sent a
   * mailout (owner, 2026-12-04): they are not the actor, nobody performs a bounce. Once per letter.
   */
  invoice_not_delivered: {
    gateOption: "billing",
    group: "billing",
    title: "Invoice {number} did not reach {client}",
    when:
      "A letter with an invoice comes back undelivered: the address does not exist, or a mail " +
      "server refused it.",
    why:
      "The client is waiting on a bill that never came, and whoever sent it has moved on. The " +
      "invoice says why under Sent by email.",
    source: "event",
    defaultRecipients: ["author", "custom"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  ops_mailbox_broken: {
    gateOption: "mailboxes",
    group: "ops",
    title: "Mailbox {mailbox} could not be read",
    when: "One of your mailboxes stops answering — wrong password, wrong host, or it went down.",
    why:
      "While it is unread, nothing notices the letters that bounce back, so dead addresses stay " +
      "on the lists and keep being written to. Fixed under Mailouts → Sender.",
    source: "sweep",
    defaultRecipients: ["admin", "custom"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  ops_sweep_failed: {
    gateOption: "settings",
    group: "ops",
    // `{sweep}` is the job's HUMAN name — "Letters that came back", not `read-bounces`. The raw
    // key shipped in this line for two days and reached a real inbox as
    // "read-bounces reported failures / 2 items skipped — check the server log" (user,
    // 2026-09-08): a service name and an instruction the reader cannot follow.
    title: "{sweep} did not finish everything",
    when: "Work the CRM does on its own overnight could not be finished.",
    why:
      "Invoices and tasks appear because of those jobs, and one of them checks every morning that " +
      "the nightly backup ran. When one stops, nothing else says so — a client simply stops being " +
      "billed, or the backups quietly stop. Settings → System says which job and when.",
    source: "sweep",
    defaultRecipients: ["admin", "custom"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "occurrence",
    mandatory: false,
  },
  ops_mailout_errors: {
    gateOption: "mailouts",
    group: "ops",
    // `{failed}` arrives ALREADY counted ("1 letter" / "4 letters") — the emitter has the number
    // and the template has no way to pluralise. "1 letters were not delivered" shipped for an
    // afternoon before a live run showed it (2026-09-05).
    title: "{failed} not delivered: {mailout}",
    when: "A mailout finishes and some letters did not go out.",
    why:
      "A send takes minutes and whoever pressed Send has moved on by the time it closes. The " +
      "mailout itself lists which addresses failed and why.",
    source: "event",
    // The sender IS the author of the run, so `author` is the role — and they are NOT the actor
    // here: nobody performs the act of a delivery failing, which is why §5.4's "never notify the
    // actor" does not silence the one person who needs this. `custom` stays for an admin copy.
    defaultRecipients: ["author", "custom"],
    defaultInApp: true,
    defaultEmail: true,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
  timer_left_running: {
    group: "personal",
    title: "Your timer has been running since {since}",
    when: "A timer is still running from a previous day.",
    why: "An overnight timer turns into hours nobody worked, on an invoice somebody pays.",
    source: "sweep",
    defaultRecipients: ["self"],
    defaultInApp: true,
    defaultEmail: false,
    defaultSound: false,
    dedupScope: "record",
    mandatory: false,
  },
};

/**
 * **Every module either raises notifications, or has decided not to — and says why.**
 *
 * The question "does this need a notification?" was being asked by accident or not at all. Two
 * modules shipped while this file existed and neither was ever weighed against it. Absence of a
 * trigger is ambiguous — a decision and an oversight look identical — and this repo has already
 * paid for that ambiguity once: `ops_mailout_errors` shipped enabled with an empty recipient list
 * and reached nobody for a day, which read exactly like somebody's intention.
 *
 * So a module is listed here with its triggers, or with the sentence explaining its silence.
 * `notifications.coverage.test.ts` reads `server/modules/` off the disk and fails when a directory
 * has no entry — which is what turns "remember to ask" into "cannot ship without answering".
 *
 * **A trigger is listed under the DOMAIN it is about, not the file that calls `notify()`.**
 * `invoice_overdue` belongs to payments even though the nightly sweep raises it; keying this on
 * call sites would have said payments has no notifications, which is false.
 *
 * The honest limit, stated so nobody trusts this further than it goes: module boundaries are
 * directories and can be checked. Features are not. A new FIELD on an existing feature still needs
 * a person to ask the question — see `templates/module/README.md` and AGENTS.md.
 */
export const MODULE_NOTIFICATIONS: Record<string, readonly NotificationTriggerKey[] | string> =
  {
    tasks: [
      "task_assigned",
      "task_comment",
      "task_deadline_changed",
      "task_deadline_near",
      "task_overdue",
      "task_done",
      "task_reopened",
      "task_cancelled",
      "timer_left_running",
    ],
    meetings: [
      "meeting_invited",
      "meeting_today",
      "meeting_moved",
      "meeting_cancelled",
      "meeting_restored",
      "meeting_uninvited",
      "meeting_soon",
    ],
    payments: [
      "invoice_overdue",
      "invoice_paid_online",
      "invoice_online_attention",
      "invoice_not_delivered",
    ],
    mailouts: ["ops_mailbox_broken", "ops_mailout_errors"],
    notifications: ["ops_sweep_failed"],

    // ── decided to stay silent ────────────────────────────────────────────────
    auth:
      "Invitations, password resets and sign-in are letters a person asked for, not news about " +
      "somebody else's work. A refused sign-in is a security question: it belongs to the activity " +
      "log, and a run of them earns the account's owner and the admins a letter that no preference " +
      "can silence.",
    users:
      "Adding or blocking a colleague is felt at once — they get an invitation, or they lose access " +
      "mid-session. Blocking also moves their My files and My secrets into Company, and nobody is " +
      "told: the admin who blocked saw it in the dialog. Nothing is waiting on a message about it.",
    "two-factor":
      "Its letters are security mail on the invitation channel — to the account's owner, and to the " +
      "admins for an attack or a reset — and deliberately outside the preference system: nobody " +
      "may silence being told their own account is under attack.",
    clients:
      "Editing a client is a step of ordinary work, dozens a day. That is the rule that trimmed the " +
      "original candidate list (§3.2): a lifecycle event yes, a work step no.",
    files:
      "Uploads, moves, filing, deletes and restores are steps of ordinary work, seen by the person " +
      "doing them. A failing storage check or purge goes through job health into ops_sweep_failed, " +
      "which already mails the admins. Alerts on mass deletes and downloads wait for a month of " +
      "real use (files.md §21).",
    secrets:
      "Storing, editing, revealing, moving and deleting a secret are steps of ordinary work, seen by " +
      "the person doing them. What matters about a look is that it is RECORDED, and every reveal and " +
      "every failed unlock is in the journal with an IP and in the activity log. A failing nightly " +
      "purge goes through job health into ops_sweep_failed, which already mails the admins " +
      "(secrets.md §17).",
    chat:
      "A message is ordinary work, not a record's lifecycle. Chat tells people through its own " +
      "unread counts, sound and browser notifications, which each person controls per chat, and " +
      "the bell stays for the CRM's lifecycle events (chat.md §10).",
    leads:
      "A stage change is already on the board of the person who made it, and means nothing to anybody " +
      "else until it becomes a client — which raises nothing either, for the same reason.",
    catalog:
      "Services and task templates change rarely, and they change what will be GENERATED rather than " +
      "anything a person must act on today. The generated task is the notification.",
    settings:
      "A firm setting is changed by the person reading the screen it is on, so the change is its own " +
      "confirmation. The Settings screen also SHOWS background-job health (the System tab), but the " +
      "notification about a job that stopped is `ops_sweep_failed`, raised and drained by the " +
      "notifications sweep and listed under that module — a screen that displays a fact does not own " +
      "the telling of it.",
    access:
      "A permission change is felt the moment it lands: a screen appears or stops appearing. It is " +
      "recorded in the activity log, which is where 'who changed my access' is answered.",
    activity:
      "The log records what happened; it does not announce it. A log that notified about itself would " +
      "be a loop, and its own failures are already covered by `ops_sweep_failed`.",
  };

export const NOTIFICATION_TRIGGER_KEYS = Object.keys(
  NOTIFICATION_TRIGGERS,
) as NotificationTriggerKey[];

/**
 * The nightly sweep's time, as the firm writes it, turned into the cron expression the scheduler
 * wants — in ONE place, because `server.ts` builds it at boot and the settings screen rebuilds it
 * on every save, and two copies of "minute hour * * *" would eventually disagree.
 *
 * The floor is 04:00, and it is not arbitrary: the task sweep runs at 03:05 and the invoice sweep
 * at 03:20, so an earlier notification sweep would scan deadlines before the day's generated work
 * exists and warn nobody about it. Anything unparseable falls back to the default rather than
 * throwing — a bad string in one column must not stop the server from booting.
 */
export const SWEEP_EARLIEST_HOUR = 4;

export function sweepCron(at: string | null | undefined): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec((at ?? "").trim());
  const [h, min] = m ? [Number(m[1]), Number(m[2])] : [7, 0];
  const valid = m !== null && h >= SWEEP_EARLIEST_HOUR && h <= 23 && min >= 0 && min <= 59;
  return valid ? `${min} ${h} * * *` : "0 7 * * *";
}

/** Is this something the settings screen may accept? Same rule, said as a question. */
export function isValidSweepAt(at: string): boolean {
  const m = /^(\d{1,2}):(\d{2})$/.exec(at.trim());
  if (!m) return false;
  const [h, min] = [Number(m[1]), Number(m[2])];
  return h >= SWEEP_EARLIEST_HOUR && h <= 23 && min >= 0 && min <= 59;
}

/**
 * Where a notification points — the ONE definition of it.
 *
 * There were two: `linkPath` in `server/core/notify.ts` built the URL for the letter's button and
 * `pathFor` in `notification-tray.tsx` built it for the tray's Open, as two switch statements over
 * the same link types that had to agree. They did, by luck. The comment above the server one even
 * claimed it was "in ONE place, so the tray's Open and the letter's button can never disagree",
 * which was the intention and not the fact (found in the audit, 2026-09-06).
 *
 * It belongs here because this file is the only one both sides may import: zero-dependency, and
 * already the source for everything else about a trigger.
 *
 * `linkType` is a free string on purpose — "thread" will work with no schema change — so an
 * unknown type is not an error. It resolves to the dashboard for a letter, and to nothing for the
 * tray, which is why the caller decides what a `null` means.
 */
export function notificationPath(
  linkType: string | null,
  linkId: string | null,
): string | null {
  if (!linkType) return null;
  switch (linkType) {
    case "task":
      return linkId ? `/tasks?task=${linkId}` : "/tasks";
    case "meeting":
      return linkId ? `/calendar?meeting=${linkId}` : "/calendar";
    case "invoice":
      return linkId ? `/billing?invoice=${linkId}` : "/billing";
    case "mailout":
      // the letter itself since 2026-09-20, when a sent letter got an address of its own
      // (`?mailout=`, chat.md §5.6); without an id, the log it is on
      return linkId ? `/mailouts?tab=log&mailout=${linkId}` : "/mailouts?tab=log";
    case "system":
      // Settings → System, where every background job says in plain words what it does, when it
      // last ran and what breaks while it does not. The alternative this replaced was the sentence
      // "check the server log", which is not something the person reading this can do.
      return "/settings?tab=system";
    case "mailbox":
      // Mailboxes live under Mailouts → Sender, NOT in Settings — which is where this pointed
      // until 2026-09-05, landing the reader on a screen with no mailbox on it
      return "/mailouts?tab=sender";
    default:
      return null;
  }
}

/**
 * `{name}` substitution, and nothing else.
 *
 * Shared so the tray line the emitter stores and any preview the settings screen shows come out of
 * the same function. A placeholder with no variable is left standing rather than blanked: a line
 * reading "{task}" is a visible bug, an empty one is a mystery.
 */
export function renderNotificationText(
  template: string,
  vars: Record<string, string | undefined>,
): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => vars[name] ?? whole);
}
