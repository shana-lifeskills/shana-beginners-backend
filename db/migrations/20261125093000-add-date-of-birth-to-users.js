'use strict';

/**
 * Signup now asks for the child's date of birth — it's what decides Beginner
 * vs Advanced, and the tier has to be known before checkout because it
 * decides which modules are on sale.
 *
 * The full profile (where dateOfBirth also lives) isn't created until after
 * payment, so without somewhere to put it the date would either be thrown
 * away and asked for again on the onboarding page, or the tier would have to
 * be guessed. StudentProfile.dateOfBirth stays the profile's own copy; this
 * is the one captured at registration.
 *
 * Backfilled from any profile that already exists, so the two agree wherever
 * both are present.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Users', 'dateOfBirth', {
      type: Sequelize.DATEONLY,
      allowNull: true,
    });

    await queryInterface.sequelize.query(`
      UPDATE "Users" u
      SET "dateOfBirth" = sp."dateOfBirth"
      FROM "StudentProfiles" sp
      WHERE sp."userId" = u.id
    `);
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Users', 'dateOfBirth');
  },
};
