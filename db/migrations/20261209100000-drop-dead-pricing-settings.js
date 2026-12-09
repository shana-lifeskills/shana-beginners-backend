'use strict';

/**
 * Removes AppSettings rows that could never affect a charge.
 *
 * pricingService used to carry monthly/quarterly/semiannual/annual keys
 * alongside the one-off bundle, but paymentService resolves a subscription's
 * amount from its SubscriptionPlan row. Any 'pricing.<plan-key>' override an
 * admin saved was therefore stored and ignored: the screen reported success
 * and the student kept being charged the old amount.
 *
 * Plan prices now live only on the plan. These rows are deleted rather than
 * migrated into SubscriptionPlans.amountPesewas because the plan row is the
 * figure that has actually been charged all along — copying a stale override
 * onto it would change live prices, which is the opposite of the fix.
 *
 * Nothing reads these keys any more, so there is no down migration worth
 * writing; recreating ignored rows would restore the bug.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface) {
    const [rows] = await queryInterface.sequelize.query(`
      SELECT s.key, s.value
      FROM "AppSettings" s
      JOIN "SubscriptionPlans" p ON s.key = 'pricing.' || p.key
    `);

    if (rows.length) {
      // Say what is going, so a surprising price on an old install is
      // traceable to this migration rather than appearing unexplained.
      console.log(`[drop-dead-pricing-settings] removing ${rows.length} ignored override(s):`);
      for (const r of rows) console.log(`  ${r.key} = ${r.value} (never applied)`);
    }

    await queryInterface.sequelize.query(`
      DELETE FROM "AppSettings" s
      USING "SubscriptionPlans" p
      WHERE s.key = 'pricing.' || p.key
    `);
  },

  async down() {
    // Intentionally empty - see the note above.
  },
};
