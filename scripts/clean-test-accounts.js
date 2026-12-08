/**
 * Removes automated-test leftover accounts and everything attached to them.
 *
 * Report-only by default; pass --delete to actually remove. A JSON backup of
 * every account and payment removed is written first, because this cascades
 * and cannot be undone.
 *
 * Accounts are matched by email pattern, never by name — two real students
 * can share a name, and "looks like a duplicate on screen" is not grounds
 * for deleting somebody's account.
 *
 * Usage:
 *   node scripts/clean-test-accounts.js            # report
 *   node scripts/clean-test-accounts.js --delete   # remove
 */
require('dotenv').config();
const { writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { Op } = require('sequelize');
const { sequelize, User, Payment, StudentProfile, StudentModuleProgress } = require('../src/models');

/** Email shapes only ever produced by test runs and QA scripts. */
const TEST_EMAIL = /(@example\.(com|invalid)|^pw_|^pwtest-|^price_qa_|^planqa_|^task_|^merge-check)/i;

/** Belt and braces: never delete these, whatever a pattern says. */
const PROTECTED = new Set(['trainer@shana.dev', 'coach@shana.dev', 'ava@shana.dev', 'leo@shana.dev']);

async function run() {
  const doDelete = process.argv.includes('--delete');

  const all = await User.findAll();
  const doomed = all.filter((u) => TEST_EMAIL.test(u.email) && !PROTECTED.has(u.email.toLowerCase()));
  const ids = doomed.map((u) => u.id);

  if (ids.length === 0) {
    console.log('No test accounts found — nothing to do.');
    return;
  }

  const payments = await Payment.findAll({ where: { userId: { [Op.in]: ids } } });
  const profiles = await StudentProfile.count({ where: { userId: { [Op.in]: ids } } });
  const progress = await StudentModuleProgress.count({ where: { userId: { [Op.in]: ids } } });

  const byRole = doomed.reduce((acc, u) => ({ ...acc, [u.role]: (acc[u.role] ?? 0) + 1 }), {});
  console.log(`Test accounts matched: ${doomed.length} ${JSON.stringify(byRole)}`);
  console.log(`  payments attached : ${payments.length} (successful: ${payments.filter((p) => p.status === 'success').length})`);
  console.log(`  profiles attached : ${profiles}`);
  console.log(`  progress attached : ${progress}`);
  console.log(`  surviving accounts: ${all.length - doomed.length}`);

  const backupFile = resolve(__dirname, '..', `test-accounts-backup-${Date.now()}.json`);
  writeFileSync(backupFile, JSON.stringify({
    removedAt: new Date().toISOString(),
    accounts: doomed.map((u) => ({ id: u.id, email: u.email, firstName: u.firstName, lastName: u.lastName, role: u.role, createdAt: u.createdAt })),
    payments: payments.map((p) => ({ id: p.id, userId: p.userId, reference: p.reference, kind: p.kind, status: p.status, amountPesewas: p.amountPesewas, paidAt: p.paidAt })),
  }, null, 2));
  console.log(`\nBackup written: ${backupFile}`);

  if (!doDelete) {
    console.log('\nReport only — nothing deleted. Re-run with --delete to remove them.');
    return;
  }

  // One transaction: a half-finished cascade would leave payments pointing at
  // users that no longer exist.
  const transaction = await sequelize.transaction();
  try {
    await Payment.destroy({ where: { userId: { [Op.in]: ids } }, transaction });
    await StudentProfile.destroy({ where: { userId: { [Op.in]: ids } }, transaction });
    await StudentModuleProgress.destroy({ where: { userId: { [Op.in]: ids } }, transaction });
    const removed = await User.destroy({ where: { id: { [Op.in]: ids } }, transaction });
    await transaction.commit();
    console.log(`\nDeleted ${removed} accounts and their attached rows.`);
  } catch (err) {
    await transaction.rollback();
    console.error('\nRolled back — nothing was deleted:', err.message);
    process.exitCode = 1;
  }
}

run().then(() => process.exit(process.exitCode ?? 0)).catch((err) => { console.error(err); process.exit(1); });
