const { Op } = require('sequelize');
const { User, PaymentReminderLog } = require('../models');
const paymentService = require('./paymentService');
const { sendSubscriptionReminderEmail } = require('./emailService');

/**
 * Renewal is manual — nothing auto-charges — so these emails are the only
 * thing that prompts anyone to pay again. A subscription that lapses
 * unnoticed is lost revenue, which is why the sweep is keyed to each
 * subscription's own expiry rather than the calendar.
 *
 * Windows are inclusive day counts until expiry; negative means expired.
 * `lapsed` is bounded so that first enabling this doesn't email everyone
 * who ever let a subscription go, only the recently lapsed.
 */
const SUBSCRIPTION_STAGES = [
  { stage: 'expiring-soon', minDays: 2, maxDays: 7 },
  { stage: 'expiring-tomorrow', minDays: 0, maxDays: 1 },
  { stage: 'lapsed', minDays: -14, maxDays: -1 },
];

/** How many days out from month-end the never-subscribed nudge opens. */
const REMINDER_WINDOW_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

const monthKeyFor = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

const dateKeyFor = (date) => new Date(date).toISOString().slice(0, 10);

const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

/** Whole days from `now` until `target`, counting today as 0. */
function daysUntil(target, now) {
  return Math.round((startOfDay(new Date(target)) - startOfDay(now)) / DAY_MS);
}

/** Days remaining in `date`'s calendar month, counting `date` itself as day 0. */
function daysUntilMonthEnd(date) {
  const lastDayOfMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0);
  return Math.round((lastDayOfMonth - startOfDay(date)) / DAY_MS);
}

class PaymentReminderService {
  /**
   * Emails each subscriber at most once per stage per subscription cycle:
   * a week out, the day before, and once after lapsing. Because the dedupe
   * row is keyed to the subscription's expiry date, renewing moves the
   * expiry and so opens a fresh cycle of reminders rather than being
   * silenced by the previous one's rows.
   *
   * Safe to run repeatedly — already-sent stages are skipped via
   * PaymentReminderLog's unique (studentId, stage, periodKey) index.
   */
  async sendSubscriptionReminders(now = new Date()) {
    const expiries = await paymentService.listSubscriberExpiries();

    const due = [];
    for (const { userId, expiresAt } of expiries) {
      const daysLeft = daysUntil(expiresAt, now);
      const match = SUBSCRIPTION_STAGES.find((s) => daysLeft >= s.minDays && daysLeft <= s.maxDays);
      if (match) due.push({ userId, expiresAt, daysLeft, stage: match.stage });
    }

    if (!due.length) return { sent: 0, skipped: 0, considered: expiries.length };

    const students = await User.findAll({ where: { id: { [Op.in]: due.map((d) => d.userId) } } });
    const byId = new Map(students.map((s) => [s.id, s]));

    let sent = 0;
    let skipped = 0;

    for (const item of due) {
      const student = byId.get(item.userId);
      if (!student) continue;

      const [, created] = await PaymentReminderLog.findOrCreate({
        where: { studentId: student.id, stage: item.stage, periodKey: dateKeyFor(item.expiresAt) },
        defaults: { sentAt: now },
      });
      if (!created) {
        skipped += 1;
        continue;
      }

      await sendSubscriptionReminderEmail(student, {
        stage: item.stage,
        expiresAt: item.expiresAt,
        daysLeft: item.daysLeft,
      });
      sent += 1;
    }

    return { sent, skipped, considered: expiries.length };
  }

  /**
   * The pre-subscription nudge, kept as-is: students who have never paid at
   * all get one reminder a month as the month closes. Unlike the stages
   * above this is a conversion prompt, not a renewal one, so it stays keyed
   * to the calendar rather than to any expiry.
   */
  async sendNeverSubscribedReminders(now = new Date()) {
    const daysLeft = daysUntilMonthEnd(now);
    if (daysLeft < 0 || daysLeft > REMINDER_WINDOW_DAYS) {
      return { inWindow: false, daysUntilMonthEnd: daysLeft, sent: 0, skipped: 0 };
    }

    const monthKey = monthKeyFor(now);
    const neverPaid = await User.findAll({ where: { role: 'student', hasPaid: false } });

    let sent = 0;
    let skipped = 0;

    for (const student of neverPaid) {
      const [, created] = await PaymentReminderLog.findOrCreate({
        where: { studentId: student.id, stage: 'never-subscribed', periodKey: monthKey },
        defaults: { sentAt: now },
      });
      if (!created) {
        skipped += 1;
        continue;
      }

      await sendSubscriptionReminderEmail(student, { stage: 'never-subscribed', daysUntilMonthEnd: daysLeft });
      sent += 1;
    }

    return { inWindow: true, daysUntilMonthEnd: daysLeft, monthKey, neverPaidCount: neverPaid.length, sent, skipped };
  }

  /** Both sweeps, for the daily cron and the manual admin trigger. */
  async runAll(now = new Date()) {
    return {
      subscriptions: await this.sendSubscriptionReminders(now),
      neverSubscribed: await this.sendNeverSubscribedReminders(now),
    };
  }
}

module.exports = new PaymentReminderService();
