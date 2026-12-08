/**
 * Deletes progress/reward/submission rows that point at curriculum ids which no
 * longer exist, so `20260925000004-add-curriculum-foreign-keys` can finally apply.
 * That migration refuses to run while any dangling reference remains, and because
 * sequelize runs migrations in order, it blocks every later migration too.
 *
 * Reports only by default — nothing is written without `--delete`. Every row it
 * would remove is dumped to a timestamped JSON file first, so a mistake is
 * recoverable by re-inserting from that file.
 *
 * The constraint list is copied from the migration deliberately: if the two ever
 * disagree, this script would "clean" the wrong thing and the migration would
 * still fail. StarLogs.exerciseId is excluded for the same reason it is there —
 * story-tabs awards bonus stars against synthetic ids that are not exercises.
 *
 * Reward totals (stars/badges/trophies) are counted live from these log tables by
 * studentProgressService.getRewardTotals, so deleting orphaned logs lowers the
 * affected student's totals by exactly the rewards that referenced content which
 * no longer exists. The vestigial User.stars/badges/trophies columns are not read
 * for those totals and are left alone.
 *
 * Usage:
 *   node scripts/clean-orphaned-curriculum-refs.js            # report only
 *   node scripts/clean-orphaned-curriculum-refs.js --delete   # back up, then delete
 *   node scripts/clean-orphaned-curriculum-refs.js --delete --out /tmp
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { sequelize } = require('../src/models');

const CONSTRAINTS = [
  { table: 'StudentModuleProgress', column: 'moduleId', target: 'CurriculumModules' },
  { table: 'ModuleAssignments', column: 'moduleId', target: 'CurriculumModules' },
  { table: 'StarLogs', column: 'moduleId', target: 'CurriculumModules' },
  { table: 'BadgeLogs', column: 'moduleId', target: 'CurriculumModules' },
  { table: 'BadgeLogs', column: 'lessonId', target: 'CurriculumLessons' },
  { table: 'TrophyLogs', column: 'moduleId', target: 'CurriculumModules' },
  { table: 'StudentSubmissions', column: 'moduleId', target: 'CurriculumModules' },
  { table: 'StudentSubmissions', column: 'lessonId', target: 'CurriculumLessons' },
  { table: 'StudentSubmissions', column: 'exerciseId', target: 'CurriculumExercises' },
];

function parseArgs(argv) {
  const args = { del: false, out: path.resolve(__dirname, '..', 'db', 'backups') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--delete') args.del = true;
    else if (argv[i] === '--out') args.out = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

/** Every row in `table` whose `column` has no matching curriculum row. */
async function findOrphans({ table, column, target }, transaction) {
  const [rows] = await sequelize.query(
    `SELECT t.*
       FROM "${table}" t
       LEFT JOIN "${target}" r ON r.id = t."${column}"
      WHERE t."${column}" IS NOT NULL AND r.id IS NULL`,
    { transaction }
  );
  return rows;
}

/** Who is affected, so "is this only test data?" is answerable before deleting. */
async function describeOwners(userIds, transaction) {
  if (!userIds.length) return [];
  const [rows] = await sequelize.query(
    `SELECT id, email, role, "createdAt"::date AS joined FROM "Users" WHERE id IN (:userIds)`,
    { replacements: { userIds }, transaction }
  );
  return rows;
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const transaction = await sequelize.transaction();

  try {
    const findings = [];
    const affectedUserIds = new Set();

    for (const constraint of CONSTRAINTS) {
      const rows = await findOrphans(constraint, transaction);
      if (!rows.length) continue;

      const byId = new Map();
      for (const row of rows) {
        const key = row[constraint.column];
        byId.set(key, (byId.get(key) ?? 0) + 1);
        if (row.userId) affectedUserIds.add(row.userId);
      }
      findings.push({ constraint, rows, byId });
    }

    if (!findings.length) {
      console.log('No orphaned curriculum references. The foreign-key migration should apply cleanly.');
      await transaction.rollback();
      await sequelize.close();
      return;
    }

    const totalRows = findings.reduce((sum, f) => sum + f.rows.length, 0);
    console.log(`Found ${totalRows} orphaned row(s) across ${findings.length} table/column pair(s):\n`);
    for (const { constraint, rows, byId } of findings) {
      console.log(`  ${constraint.table}.${constraint.column} → ${constraint.target}: ${rows.length} row(s)`);
      for (const [id, count] of byId) console.log(`      "${id}" (${count})`);
    }

    const owners = await describeOwners([...affectedUserIds], transaction);
    if (owners.length) {
      console.log(`\nAffected accounts (${owners.length}):`);
      for (const o of owners) console.log(`  ${o.email.padEnd(34)} ${o.role.padEnd(10)} joined ${o.joined}`);
    }

    if (!args.del) {
      console.log('\nReport only — nothing was changed. Re-run with --delete to back up and remove these rows.');
      await transaction.rollback();
      await sequelize.close();
      return;
    }

    fs.mkdirSync(args.out, { recursive: true });
    const backupFile = path.join(args.out, `orphaned-curriculum-refs-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(
      backupFile,
      JSON.stringify(
        {
          takenAt: new Date().toISOString(),
          database: sequelize.config.database,
          tables: findings.map((f) => ({ table: f.constraint.table, column: f.constraint.column, rows: f.rows })),
        },
        null,
        2
      )
    );
    console.log(`\nBacked up ${totalRows} row(s) → ${backupFile}`);

    let deleted = 0;
    for (const { constraint, byId } of findings) {
      const [, affected] = await sequelize.query(
        `DELETE FROM "${constraint.table}" WHERE "${constraint.column}" IN (:ids)`,
        { replacements: { ids: [...byId.keys()] }, transaction }
      );
      const n = typeof affected === 'number' ? affected : affected?.rowCount ?? 0;
      console.log(`  deleted ${n} from ${constraint.table} (${constraint.column})`);
      deleted += n;
    }

    // Re-check inside the same transaction: if anything still dangles the
    // migration would fail again, so roll back rather than half-fix it.
    const remaining = [];
    for (const constraint of CONSTRAINTS) {
      const rows = await findOrphans(constraint, transaction);
      if (rows.length) remaining.push(`${constraint.table}.${constraint.column} (${rows.length})`);
    }
    if (remaining.length) {
      throw new Error(`Still orphaned after delete, rolling back: ${remaining.join(', ')}`);
    }

    await transaction.commit();
    console.log(`\nDeleted ${deleted} row(s). Run \`npx sequelize-cli db:migrate\` to apply the blocked migrations.`);
    await sequelize.close();
  } catch (error) {
    await transaction.rollback();
    console.error('\nRolled back — nothing was changed.');
    console.error(error.message);
    await sequelize.close();
    process.exitCode = 1;
  }
}

run();
