'use strict';

/**
 * Drops four columns that looked like reward totals but were never written.
 *
 * Stars, badges and trophies are recorded as rows in StarLog, BadgeLog and
 * TrophyLog, and every real total in the app is a COUNT over those — see
 * studentProgressService.getRewardTotals. These columns sat at 0 for every
 * user since the schema was created, which is worse than absent: an admin
 * screen read them in good faith and showed every student 0 awards.
 *
 * Verified empty before dropping: no row held a non-zero value in any of them.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    for (const column of ['stars', 'badges', 'trophies', 'modulesCompleted']) {
      await queryInterface.removeColumn('Users', column);
    }
  },

  async down(queryInterface, Sequelize) {
    // Restored as they were — zero-defaulted and, as before, unwritten.
    for (const column of ['stars', 'badges', 'trophies', 'modulesCompleted']) {
      await queryInterface.addColumn('Users', column, {
        type: Sequelize.INTEGER,
        defaultValue: 0,
      });
    }
  },
};
