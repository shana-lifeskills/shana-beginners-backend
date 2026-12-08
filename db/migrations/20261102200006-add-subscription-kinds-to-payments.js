'use strict';

/**
 * Adds the two shorter time-based tiers — `monthly` and `quarterly` — beside
 * the existing `annual`. All three grant everything in the student's age
 * group until `expiresAt`, unlike `module`/`bundle`, which stay on sale and
 * still unlock named content permanently.
 *
 * Also indexes the columns the entitlement lookup actually filters on.
 * `expiresAt` was unindexed while only `annual` used it; it's now read on
 * every dashboard load, for every tier.
 *
 * Postgres 12+ allows ALTER TYPE ... ADD VALUE inside a transaction so long
 * as the new value isn't *used* in that same transaction — this migration
 * only declares them, so it runs safely under sequelize-cli's wrapper.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TYPE "enum_Payments_kind" ADD VALUE IF NOT EXISTS 'monthly';`);
    await queryInterface.sequelize.query(`ALTER TYPE "enum_Payments_kind" ADD VALUE IF NOT EXISTS 'quarterly';`);
    await queryInterface.addIndex('Payments', ['userId', 'status', 'expiresAt'], {
      name: 'payments_user_status_expires_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('Payments', 'payments_user_status_expires_idx');
    // The enum values are deliberately left in place: Postgres can only drop
    // one by recreating the whole type, which fails outright if any row still
    // references it. They're additive and inert once unused.
  },
};
