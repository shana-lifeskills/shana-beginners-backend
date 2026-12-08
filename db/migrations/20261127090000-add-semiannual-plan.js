'use strict';

/**
 * Adds the 6-month plan.
 *
 * Postgres 12+ allows ALTER TYPE ... ADD VALUE inside a transaction so long
 * as the new value isn't used in that same transaction; this only declares it.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TYPE "enum_Payments_kind" ADD VALUE IF NOT EXISTS 'semiannual';`);
  },

  async down() {
    // Postgres can only drop an enum value by recreating the type, which
    // fails while any row uses it. Additive and inert once unused.
  },
};
