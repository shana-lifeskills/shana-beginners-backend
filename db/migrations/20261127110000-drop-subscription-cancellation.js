'use strict';

/**
 * Removes manual cancellation.
 *
 * A subscription now simply runs out: when the expiry passes with no
 * renewal, entitlement drops on its own. The student-facing control is a
 * Renew button during the final stretch, not a Cancel one — so there is
 * nothing left to flag.
 *
 * Nobody was flagged when this ran, so no access changes hands.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.removeColumn('Users', 'subscriptionCancelledAt');
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.addColumn('Users', 'subscriptionCancelledAt', {
      type: Sequelize.DATE,
      allowNull: true,
    });
  },
};
