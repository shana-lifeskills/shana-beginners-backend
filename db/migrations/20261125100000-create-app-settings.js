'use strict';

/**
 * Admin-editable settings that used to be env constants — currently the plan
 * prices, which the client changes more often than anyone wants to do a
 * deploy for.
 *
 * A key/value table rather than a column per price: the set of prices has
 * already changed twice (module → bundle → three subscription tiers), and
 * each change would otherwise be another migration. Values are stored as
 * text and parsed by whoever owns the key, so this can hold a non-numeric
 * setting later without another schema change.
 *
 * Rows are written only by an admin through /settings; anything absent falls
 * back to the env default, so an empty table behaves exactly like today.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('AppSettings', {
      key: {
        type: Sequelize.STRING,
        primaryKey: true,
        allowNull: false,
      },
      value: {
        type: Sequelize.TEXT,
        allowNull: false,
      },
      /** Who last changed it — a price change is a commercial decision and
       *  needs to be attributable. SET NULL so the row outlives the account. */
      updatedByUserId: {
        type: Sequelize.UUID,
        allowNull: true,
        references: { model: 'Users', key: 'id' },
        onDelete: 'SET NULL',
      },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('AppSettings');
  },
};
