'use strict';

const { DataTypes } = require('sequelize');

/**
 * Re-keys reminder dedupe from "once per student per calendar month" to
 * "once per student per stage per period", so a single subscription cycle can
 * send more than one nudge (7 days out, 1 day out, and on lapse) without the
 * second and third colliding with the first on a shared monthly key.
 *
 * `periodKey` holds whichever period the stage is keyed to: the expiry date
 * ('YYYY-MM-DD') for the subscription stages, or the calendar month
 * ('YYYY-MM') for the never-subscribed nudge that predates this change.
 * Existing rows are all that older nudge, so they backfill to its stage via
 * the column default and keep their month keys unchanged.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.removeIndex('PaymentReminderLogs', 'payment_reminder_logs_student_id_month');
    await queryInterface.renameColumn('PaymentReminderLogs', 'remindedForMonth', 'periodKey');
    await queryInterface.changeColumn('PaymentReminderLogs', 'periodKey', {
      type: DataTypes.STRING(20),
      allowNull: false,
    });
    await queryInterface.addColumn('PaymentReminderLogs', 'stage', {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'never-subscribed',
    });
    await queryInterface.addIndex('PaymentReminderLogs', ['studentId', 'stage', 'periodKey'], {
      unique: true,
      name: 'payment_reminder_logs_student_stage_period',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('PaymentReminderLogs', 'payment_reminder_logs_student_stage_period');
    await queryInterface.removeColumn('PaymentReminderLogs', 'stage');
    await queryInterface.changeColumn('PaymentReminderLogs', 'periodKey', {
      type: DataTypes.STRING(7),
      allowNull: false,
    });
    await queryInterface.renameColumn('PaymentReminderLogs', 'periodKey', 'remindedForMonth');
    await queryInterface.addIndex('PaymentReminderLogs', ['studentId', 'remindedForMonth'], {
      unique: true,
      name: 'payment_reminder_logs_student_id_month',
    });
  },
};
