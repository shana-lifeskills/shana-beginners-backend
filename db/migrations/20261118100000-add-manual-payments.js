'use strict';

/**
 * Lets an admin record a payment that happened outside Paystack — cash, a
 * bank transfer, a mobile money transfer straight to the school's own number.
 *
 * Deliberately recorded as a real Payment row rather than a separate
 * "override" table: entitlement, expiry stacking, the reminder sweep and the
 * admin ledger all already read Payments, and a manual unlock has to behave
 * identically to a Paystack one everywhere. `channel: 'manual'` is what tells
 * the two apart, and `recordedByUserId`/`note` are the audit trail — who
 * granted it and on what evidence — which a Paystack row doesn't need because
 * Paystack itself is the record there.
 *
 * Postgres 12+ allows ALTER TYPE ... ADD VALUE inside a transaction so long as
 * the new value isn't *used* in that same transaction; this only declares it.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.query(`ALTER TYPE "enum_Payments_channel" ADD VALUE IF NOT EXISTS 'manual';`);

    await queryInterface.addColumn('Payments', 'recordedByUserId', {
      type: Sequelize.UUID,
      allowNull: true,
      references: { model: 'Users', key: 'id' },
      // The payment record outlives the staff account that entered it — an
      // audit trail that deletes itself along with the admin is no audit trail.
      onDelete: 'SET NULL',
    });

    await queryInterface.addColumn('Payments', 'note', {
      type: Sequelize.TEXT,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Payments', 'note');
    await queryInterface.removeColumn('Payments', 'recordedByUserId');
    // 'manual' is left in the enum: Postgres can only drop a value by
    // recreating the whole type, which fails outright while any row uses it.
  },
};
