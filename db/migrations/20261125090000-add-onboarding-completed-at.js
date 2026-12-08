'use strict';

/**
 * Marks when a student finished the child-registration form.
 *
 * That form used to be part of signup, so a StudentProfile row existed from
 * the moment the account did. It now happens *after* payment, which means
 * there's a real window where a student exists with no profile — and the app
 * has to be able to tell "hasn't done it yet" from "did it long ago" in order
 * to route them to the onboarding page exactly once.
 *
 * A timestamp on Users rather than a derived lookup: it's read on every
 * /auth/me response, and a per-response join to StudentProfiles just to
 * produce one boolean is a cost paid on every page load forever.
 *
 * Existing students registered through the old stepper already have a
 * profile, so they're backfilled as complete and never see the new page.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Users', 'onboardingCompletedAt', {
      type: Sequelize.DATE,
      allowNull: true,
    });

    await queryInterface.sequelize.query(`
      UPDATE "Users" u
      SET "onboardingCompletedAt" = COALESCE(sp."createdAt", NOW())
      FROM "StudentProfiles" sp
      WHERE sp."userId" = u.id
    `);
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Users', 'onboardingCompletedAt');
  },
};
