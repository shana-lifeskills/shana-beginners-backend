const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

/** One row per student per reminder stage per period — so a subscription
 *  cycle can send its 7-day, 1-day and lapsed nudges without them colliding,
 *  while the daily cron still can't re-send the same nudge twice. */
const PaymentReminderLog = sequelize.define('PaymentReminderLog', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  studentId: {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'Users', key: 'id' },
    onDelete: 'CASCADE',
  },
  /** Which nudge this was: 'expiring-soon' | 'expiring-tomorrow' | 'lapsed'
   *  | 'never-subscribed'. */
  stage: {
    type: DataTypes.STRING(32),
    allowNull: false,
    defaultValue: 'never-subscribed',
  },
  /** The period the stage is keyed to — the subscription's expiry date
   *  ('YYYY-MM-DD') for the subscription stages, or the calendar month
   *  ('YYYY-MM') for the never-subscribed nudge. Keying the subscription
   *  stages to the expiry is what makes a renewal start a fresh cycle of
   *  reminders rather than reusing the previous one's rows. */
  periodKey: {
    type: DataTypes.STRING(20),
    allowNull: false,
  },
  sentAt: {
    type: DataTypes.DATE,
    allowNull: false,
  },
}, {
  tableName: 'PaymentReminderLogs',
  indexes: [
    { fields: ['studentId', 'stage', 'periodKey'], unique: true, name: 'payment_reminder_logs_student_stage_period' },
  ],
});

module.exports = PaymentReminderLog;
