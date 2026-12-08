'use strict';

/**
 * `renewalCancelledAt` only ever muted reminder emails. Cancelling now ends
 * the subscription itself — the modules it unlocked re-lock, bar the ones
 * already completed — so the column is renamed to say what it means.
 *
 * Existing flags are CLEARED rather than carried over. Anyone marked under
 * the old meaning had only asked for quieter email; silently promoting that
 * into "revoke their access" would take away modules they paid for on the
 * strength of a click that never offered them that choice.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query('UPDATE "Users" SET "renewalCancelledAt" = NULL');
    await queryInterface.renameColumn('Users', 'renewalCancelledAt', 'subscriptionCancelledAt');
  },

  async down(queryInterface) {
    await queryInterface.renameColumn('Users', 'subscriptionCancelledAt', 'renewalCancelledAt');
  },
};
