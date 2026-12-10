'use strict';

const { CurriculumModule } = require('../models');

/**
 * Which arcade games a student can play without paying.
 *
 * The rule is positional: the first few games in the student's age group,
 * ordered the same way the curriculum serves them (sortOrder), are free and
 * the rest need an active subscription. Positional rather than a per-module
 * flag so adding a game at the end never silently gives it away, and so the
 * app and the API cannot disagree about which four are open — they both
 * read this order.
 *
 * Games used to bypass payment entirely, in both the UI and
 * studentProgressService. Keeping a few free preserves what that was for:
 * somewhere for a child to land and play before anyone has paid.
 */

/** Per age group, not overall: a student only ever sees their own tier. */
const FREE_GAMES_PER_AGE_GROUP = 4;

/** The free game ids for one age group, cheapest query that answers it. */
async function freeGameIds(ageGroup) {
  const rows = await CurriculumModule.findAll({
    where: { category: 'game', archivedAt: null, ageGroup },
    attributes: ['id'],
    order: [['sortOrder', 'ASC']],
    limit: FREE_GAMES_PER_AGE_GROUP,
  });
  return rows.map((r) => r.id);
}

/** Every game in an age group — what an active subscription opens. */
async function allGameIds(ageGroup) {
  const rows = await CurriculumModule.findAll({
    where: { category: 'game', archivedAt: null, ageGroup },
    attributes: ['id'],
  });
  return rows.map((r) => r.id);
}

async function isFreeGame(mod) {
  if (mod.category !== 'game') return false;
  return (await freeGameIds(mod.ageGroup)).includes(mod.id);
}

module.exports = { FREE_GAMES_PER_AGE_GROUP, freeGameIds, allGameIds, isFreeGame };
