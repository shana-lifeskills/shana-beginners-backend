'use strict';

/**
 * Moves the subscription catalogue out of code and into a table admins can
 * edit, and frees `Payments.kind` to hold any plan key.
 *
 * `kind` was a Postgres enum, which meant every new plan needed an ALTER TYPE
 * — i.e. a migration and a deploy. It becomes a plain string: the enum bought
 * nothing once the set of plans is data, and Postgres can't remove an enum
 * value at all, so a retired plan would have lingered forever.
 *
 * Plan rows are never hard-deleted either (archivedAt instead): historical
 * payments name their plan, and the admin ledger has to keep rendering
 * "6 months" long after that plan stops being sold.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('SubscriptionPlans', {
      key: { type: Sequelize.STRING, primaryKey: true, allowNull: false },
      name: { type: Sequelize.STRING, allowNull: false },
      months: { type: Sequelize.INTEGER, allowNull: false },
      /** null means every module in the student's age group. */
      moduleCount: { type: Sequelize.INTEGER, allowNull: true },
      amountPesewas: { type: Sequelize.INTEGER, allowNull: false },
      sortOrder: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
      /** Set instead of deleting — see the note above. */
      archivedAt: { type: Sequelize.DATE, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });

    const now = new Date();
    await queryInterface.bulkInsert('SubscriptionPlans', [
      { key: 'monthly', name: '1 Month', months: 1, moduleCount: 3, amountPesewas: 39900, sortOrder: 1, createdAt: now, updatedAt: now },
      { key: 'quarterly', name: '3 Months', months: 3, moduleCount: 6, amountPesewas: 95700, sortOrder: 2, createdAt: now, updatedAt: now },
      { key: 'semiannual', name: '6 Months', months: 6, moduleCount: 9, amountPesewas: 167500, sortOrder: 3, createdAt: now, updatedAt: now },
      { key: 'annual', name: '1 Year', months: 12, moduleCount: null, amountPesewas: 287200, sortOrder: 4, createdAt: now, updatedAt: now },
    ]);

    // Enum → text. USING keeps every existing value as-is.
    await queryInterface.sequelize.query(`
      ALTER TABLE "Payments"
      ALTER COLUMN "kind" DROP DEFAULT,
      ALTER COLUMN "kind" TYPE VARCHAR(50) USING "kind"::text,
      ALTER COLUMN "kind" SET DEFAULT 'module';
    `);
    await queryInterface.sequelize.query('DROP TYPE IF EXISTS "enum_Payments_kind";');
  },

  async down(queryInterface) {
    await queryInterface.dropTable('SubscriptionPlans');
    // The enum is not recreated: rebuilding it would fail against any row
    // holding an admin-created plan key, which is the whole point of the change.
  },
};
