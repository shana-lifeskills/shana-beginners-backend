'use strict';

/**
 * Lets a student say they don't intend to renew.
 *
 * Renewal is manual — nothing auto-charges — so "cancel" can't mean stopping
 * a future payment, because there isn't one. What it means here is: stop
 * chasing me to renew. Access continues to the expiry date they already paid
 * for; only the reminder emails stop.
 *
 * A timestamp rather than a boolean, so the reminder sweep and support can
 * see *when* they opted out. Cleared on a fresh subscription payment, so a
 * student who renews starts getting reminders again for the new period.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Users', 'renewalCancelledAt', {
      type: Sequelize.DATE,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Users', 'renewalCancelledAt');
  },
};
