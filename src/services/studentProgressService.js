const { Op, fn, col } = require('sequelize');
const {
  sequelize,
  StudentModuleProgress,
  StudentSubmission,
  StarLog,
  BadgeLog,
  TrophyLog,
  ModuleAssignment,
  CurriculumModule,
  CurriculumLesson,
  CurriculumExercise,
  User,
} = require('../models');
const levelService = require('./levelService');
const gameAccessService = require('./gameAccessService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * Carries a personal best across replays of a timed quiz.
 *
 * There is one submission row per (student, exercise) and it is overwritten
 * on every attempt, so a best score has to be merged here rather than read
 * from history — and it has to be merged on the SERVER: the client knows
 * only the run it just played, and letting it post its own "best" would
 * make the figure editable by anyone with the dev tools open.
 *
 * Only `quiz` payloads are touched; every other submission (free-text
 * answers, share prompts) passes through untouched.
 */
function mergeQuizBest(previousValues, nextValues) {
  const next = nextValues?.quiz;
  if (!next) return nextValues;

  const previousBest = previousValues?.quiz?.best ?? null;
  const thisRun = {
    score: Number(next.score) || 0,
    correct: Number(next.correct) || 0,
    total: Number(next.total) || 0,
    // Ties on score break on time, so a faster clean run still beats a
    // slower one rather than being recorded as "no improvement".
    elapsedMs: Number(next.elapsedMs) || 0,
    playedAt: new Date().toISOString(),
  };

  const beatsPrevious =
    !previousBest ||
    thisRun.score > previousBest.score ||
    (thisRun.score === previousBest.score && thisRun.elapsedMs < previousBest.elapsedMs);

  return {
    ...nextValues,
    quiz: {
      last: thisRun,
      best: beatsPrevious ? thisRun : previousBest,
      // What the results screen celebrates, and the one thing the client
      // cannot work out on its own without being told the old best.
      isNewBest: beatsPrevious,
      plays: (previousValues?.quiz?.plays ?? 0) + 1,
    },
  };
}


/**
 * Rejects ids that aren't in the curriculum before anything is written, so a bad id gets
 * a clear 404/400 instead of tripping a foreign key and surfacing as a 500. Returns the
 * module row so callers that also need `category` (the pay-as-you-go check) don't query twice.
 * `activeOnly`: starting a module requires it to be live; finishing work in a module
 * that was archived mid-lesson is still allowed, so no child loses a step.
 */
async function assertModule(moduleId, { activeOnly }) {
  const mod = await CurriculumModule.findByPk(moduleId, { attributes: ['id', 'category', 'archivedAt', 'trackName', 'ageGroup'] });
  if (!mod || (activeOnly && mod.archivedAt !== null)) throw httpError(404, 'Module not found');
  return mod;
}

/** Pay-as-you-go gate: the first few games in each age group are free (see
 *  gameAccessService); every other module, games included, needs a
 *  successful Payment row for this exact student + module (directly, via a
 *  bundle, or via an active subscription — see paymentService's
 *  getUnlockedModuleIds). Enforced here (not just hidden behind a lock icon
 *  in the UI) so the API itself can't be called directly to skip payment. */
async function assertPaidFor(userId, mod, { allowGrace = true } = {}) {
  if (await gameAccessService.isFreeGame(mod)) return;
  // Required lazily, not at module load time, to avoid a circular require —
  // paymentService itself doesn't depend on studentProgressService.
  const paymentService = require('./paymentService');
  // Writes (allowGrace false) also drop the "already completed" entitlement:
  // a student whose subscription has ended or been cancelled can re-read a
  // module they finished, but can't earn anything new in it without paying.
  const unlockedModuleIds = await paymentService.getUnlockedModuleIds(userId, {
    includeGrace: allowGrace,
    includeCompleted: allowGrace,
  });
  if (unlockedModuleIds.includes(mod.id)) return;
  throw httpError(
    402,
    allowGrace
      ? 'Payment required to unlock this module'
      : 'Your subscription has ended — renew to keep saving progress and earning stars.'
  );
}

/** Level-sequencing gate, independent of payment: a module stays locked
 *  until every module in the previous Level is completed, even if this one
 *  is already paid for. See services/levelService.js. */
async function assertLevelUnlocked(userId, mod) {
  if (mod.category === 'game') return;
  const unlocked = await levelService.isLevelUnlocked(userId, mod);
  if (!unlocked) throw httpError(403, 'Complete the previous level before starting this module.');
}

async function assertStep(moduleId, lessonId, exerciseId) {
  const [lesson, exercise] = await Promise.all([
    CurriculumLesson.findOne({ where: { id: lessonId, moduleId }, attributes: ['id'] }),
    CurriculumExercise.findOne({ where: { id: exerciseId, lessonId, moduleId }, attributes: ['id'] }),
  ]);
  if (!lesson) throw httpError(400, `Lesson "${lessonId}" is not part of module "${moduleId}"`);
  if (!exercise) throw httpError(400, `Exercise "${exerciseId}" is not part of lesson "${lessonId}"`);
}

/**
 * Server-side counterpart to the frontend's ProgressService/GamificationService, for the
 * real (frontend-owned, string-id) curriculum — not the unused UUID Module/Lesson system.
 *
 * Curriculum order/structure (which exercise is next, when a lesson/module is "done") is
 * computed client-side, since that shape lives only in the frontend's static content. This
 * service's job is exclusively idempotent bookkeeping of the client-computed outcome, plus
 * idempotent gamification awarding — it does no curriculum-shape reasoning of its own.
 */
class StudentProgressService {
  /** Fetch-or-create a student's progress row for a module, optionally self-healing a
   *  null currentLessonId/currentExerciseId (e.g. content was edited after the student
   *  started with nothing to resume into). */
  async startOrResumeModule(userId, moduleId, { resumeLessonId, resumeExerciseId }) {
    const mod = await assertModule(moduleId, { activeOnly: true });
    await assertPaidFor(userId, mod);
    await assertLevelUnlocked(userId, mod);
    const [progress, created] = await StudentModuleProgress.findOrCreate({
      where: { userId, moduleId },
      defaults: {
        status: 'in-progress',
        currentLessonId: resumeLessonId ?? null,
        currentExerciseId: resumeExerciseId ?? null,
        startedAt: new Date(),
      },
    });

    if (!created && !progress.currentLessonId && resumeLessonId) {
      await progress.update({
        currentLessonId: resumeLessonId,
        currentExerciseId: resumeExerciseId ?? null,
      });
    }

    return progress;
  }

  async getModuleProgress(userId, moduleId) {
    if (!UUID_RE.test(userId)) return null;
    return StudentModuleProgress.findOne({ where: { userId, moduleId } });
  }

  async listProgressForStudent(userId) {
    if (!UUID_RE.test(userId)) return [];
    return StudentModuleProgress.findAll({ where: { userId } });
  }

  /**
   * Records the outcome of one completed step, exactly as computed client-side by
   * ProgressService.advance(): persists the next progress state, and idempotently awards
   * a star (always), a badge (if lessonCompleted) and a trophy (if moduleCompleted).
   * Also idempotently upserts a submission if the step carried free-text values.
   */
  async completeStep(userId, moduleId, exerciseId, {
    lessonId,
    lessonCompleted,
    moduleCompleted,
    completedExerciseIds,
    completedLessonIds,
    currentLessonId,
    currentExerciseId,
    submissionValues,
    studentName,
  }) {
    if (!lessonId) {
      throw Object.assign(new Error('lessonId is required'), { status: 400 });
    }
    const mod = await assertModule(moduleId, { activeOnly: false });
    // Writes need a live subscription, not just an openable module: during
    // the post-expiry grace window content stays readable but progress stops
    // being saved, so access can't quietly outlive what was paid for.
    await assertPaidFor(userId, mod, { allowGrace: false });
    await assertStep(moduleId, lessonId, exerciseId);

    const transaction = await sequelize.transaction();
    try {
      const now = new Date();
      const status = moduleCompleted ? 'completed' : 'in-progress';

      const [progress] = await StudentModuleProgress.findOrCreate({
        where: { userId, moduleId },
        defaults: {
          status,
          completedExerciseIds: completedExerciseIds ?? [],
          completedLessonIds: completedLessonIds ?? [],
          currentLessonId: currentLessonId ?? null,
          currentExerciseId: currentExerciseId ?? null,
          startedAt: now,
          completedAt: moduleCompleted ? now : null,
        },
        transaction,
      });

      await progress.update({
        status,
        completedExerciseIds: completedExerciseIds ?? progress.completedExerciseIds,
        completedLessonIds: completedLessonIds ?? progress.completedLessonIds,
        currentLessonId: currentLessonId ?? null,
        currentExerciseId: currentExerciseId ?? null,
        completedAt: moduleCompleted ? (progress.completedAt ?? now) : progress.completedAt,
      }, { transaction });

      const starAwarded = await this._awardStar(userId, moduleId, exerciseId, transaction);

      let badgeAwarded = false;
      if (lessonCompleted) {
        badgeAwarded = await this._awardBadge(userId, moduleId, lessonId, transaction);
      }

      let trophyAwarded = false;
      if (moduleCompleted) {
        trophyAwarded = await this._awardTrophy(userId, moduleId, transaction);
      }

      if (submissionValues) {
        await this._upsertSubmission(
          userId,
          studentName ?? '',
          moduleId,
          lessonId,
          exerciseId,
          submissionValues,
          transaction
        );
      }

      await transaction.commit();
      return { progress: await progress.reload(), lessonCompleted: !!lessonCompleted, moduleCompleted: !!moduleCompleted, starAwarded, badgeAwarded, trophyAwarded };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  // --- Standalone gamification (used e.g. by story-tabs sub-questions) ---

  async awardStar(userId, moduleId, exerciseId) {
    // exerciseId isn't checked: story-tabs awards bonus stars against synthetic ids.
    const mod = await assertModule(moduleId, { activeOnly: false });
    await assertPaidFor(userId, mod, { allowGrace: false });
    const awarded = await this._awardStar(userId, moduleId, exerciseId);
    return { awarded };
  }

  async _awardStar(userId, moduleId, exerciseId, transaction) {
    try {
      const [, created] = await StarLog.findOrCreate({
        where: { userId, exerciseId },
        defaults: { moduleId, earnedAt: new Date() },
        transaction,
      });
      return created;
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') return false;
      throw error;
    }
  }

  async _awardBadge(userId, moduleId, lessonId, transaction) {
    try {
      const [, created] = await BadgeLog.findOrCreate({
        where: { userId, lessonId },
        defaults: { moduleId, earnedAt: new Date() },
        transaction,
      });
      return created;
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') return false;
      throw error;
    }
  }

  async _awardTrophy(userId, moduleId, transaction) {
    try {
      const [, created] = await TrophyLog.findOrCreate({
        where: { userId, moduleId },
        defaults: { earnedAt: new Date() },
        transaction,
      });
      return created;
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') return false;
      throw error;
    }
  }

  async getRewardTotals(userId) {
    if (!UUID_RE.test(userId)) return { stars: 0, badges: 0, trophies: 0 };
    const [stars, badges, trophies] = await Promise.all([
      StarLog.count({ where: { userId } }),
      BadgeLog.count({ where: { userId } }),
      TrophyLog.count({ where: { userId } }),
    ]);
    return { stars, badges, trophies };
  }

  /** Sums stars/badges/trophies across every student — powers the trainer
   *  dashboard's stat cards, reusing the same log tables real per-student
   *  totals already come from. */
  /**
   * The leaderboard: students ranked by stars earned.
   *
   * Stars are the app's existing currency — one per exercise — rather than
   * an invented points score, so a child's rank matches the number on their
   * own reward shelf.
   *
   * Ranked within the viewer's own age group: a 7-year-old can't out-earn a
   * 15-year-old on longer modules, and a mixed board would park the youngest
   * at the bottom permanently.
   *
   * `range` narrows by when the star was earned ('week' | 'month' | 'all'),
   * which is what the period tabs switch between.
   */
  async getLeaderboard(viewerId, { range = 'all', limit = 20 } = {}) {
    const viewer = await User.findByPk(viewerId, { attributes: ['id', 'ageGroup'] });
    if (!viewer) return { range, entries: [], viewerRank: null };

    const since = this._leaderboardSince(range);

    const peers = await User.findAll({
      where: { role: 'student', ageGroup: viewer.ageGroup },
      attributes: ['id', 'firstName', 'lastName', 'avatarId', 'streakCount'],
    });
    if (peers.length === 0) return { range, entries: [], viewerRank: null };

    const peerIds = peers.map((p) => p.id);
    const starWhere = { userId: { [Op.in]: peerIds } };
    if (since) starWhere.earnedAt = { [Op.gte]: since };

    const [starRows, trophyRows] = await Promise.all([
      StarLog.findAll({
        where: starWhere,
        attributes: ['userId', [fn('COUNT', col('id')), 'stars']],
        group: ['userId'],
        raw: true,
      }),
      // Modules finished — one trophy per module, so this is the "N modules"
      // line without a second pass over progress rows.
      TrophyLog.findAll({
        where: { userId: { [Op.in]: peerIds } },
        attributes: ['userId', [fn('COUNT', col('id')), 'modules']],
        group: ['userId'],
        raw: true,
      }),
    ]);

    const starsById = new Map(starRows.map((r) => [r.userId, parseInt(r.stars, 10)]));
    const modulesById = new Map(trophyRows.map((r) => [r.userId, parseInt(r.modules, 10)]));

    const ranked = peers
      .map((p) => ({
        id: p.id,
        // First name plus an initial: enough to recognise a classmate
        // without publishing a child's full name to every account holder.
        name: `${p.firstName} ${(p.lastName || '').charAt(0)}${p.lastName ? '.' : ''}`.trim(),
        initials: `${p.firstName.charAt(0)}${(p.lastName || '').charAt(0)}`.toUpperCase(),
        avatarId: p.avatarId,
        stars: starsById.get(p.id) ?? 0,
        modulesCompleted: modulesById.get(p.id) ?? 0,
        streakCount: p.streakCount ?? 0,
      }))
      // Stars first, then the longer streak, then alphabetically — so the
      // order is stable rather than shuffling between identical scores.
      .sort((a, b) => b.stars - a.stars || b.streakCount - a.streakCount || a.name.localeCompare(b.name))
      .map((entry, index) => ({ ...entry, rank: index + 1, isViewer: entry.id === viewerId }));

    const viewerEntry = ranked.find((e) => e.isViewer) ?? null;

    return {
      range,
      entries: ranked.slice(0, limit),
      // Sent separately so a student outside the top 20 can still be shown
      // their own standing rather than simply missing from the page.
      viewerRank: viewerEntry,
      totalRanked: ranked.length,
    };
  }

  /** Start of the window a range covers, or null for all time. */
  _leaderboardSince(range) {
    const now = new Date();
    if (range === 'week') {
      // Monday as the week's start, matching how a school week reads.
      const day = (now.getDay() + 6) % 7;
      const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
      return monday;
    }
    if (range === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
    return null;
  }

  async getRewardTotalsAcrossAllStudents() {
    const [stars, badges, trophies] = await Promise.all([
      StarLog.count(),
      BadgeLog.count(),
      TrophyLog.count(),
    ]);
    return { stars, badges, trophies };
  }

  async getRewardDetails(userId) {
    if (!UUID_RE.test(userId)) return { totals: { stars: 0, badges: 0, trophies: 0 }, badges: [], trophies: [] };
    const [totals, badges, trophies] = await Promise.all([
      this.getRewardTotals(userId),
      BadgeLog.findAll({ where: { userId }, order: [['earnedAt', 'DESC']] }),
      TrophyLog.findAll({ where: { userId }, order: [['earnedAt', 'DESC']] }),
    ]);
    return {
      totals,
      badges: badges.map((b) => ({ moduleId: b.moduleId, lessonId: b.lessonId, earnedAt: b.earnedAt })),
      trophies: trophies.map((t) => ({ moduleId: t.moduleId, earnedAt: t.earnedAt })),
    };
  }

  async getStarsThisWeek(userId) {
    if (!UUID_RE.test(userId)) return { starsThisWeek: 0 };
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const starsThisWeek = await StarLog.count({ where: { userId, earnedAt: { [Op.gte]: since } } });
    return { starsThisWeek };
  }

  // --- Submissions ---

  async _upsertSubmission(userId, studentName, moduleId, lessonId, exerciseId, values, transaction) {
    const [submission, created] = await StudentSubmission.findOrCreate({
      where: { userId, exerciseId },
      defaults: { studentName, moduleId, lessonId, values: mergeQuizBest(null, values), submittedAt: new Date() },
      transaction,
    });
    if (!created) {
      await submission.update(
        { studentName, values: mergeQuizBest(submission.values, values), submittedAt: new Date() },
        { transaction }
      );
    }
    return submission;
  }

  /**
   * Records one run of a timed quiz.
   *
   * Deliberately separate from completeStep: a replay must not touch
   * progress. completeStep derives status from `moduleCompleted`, so
   * reusing it to save a score would quietly flip a finished module back to
   * 'in-progress' every time a child played the quiz again. This writes the
   * submission and nothing else; the player still reports completion the
   * normal way when the student leaves the quiz.
   */
  async recordQuizRun(userId, moduleId, exerciseId, { lessonId, studentName, score, correct, total, elapsedMs }) {
    if (!lessonId) throw httpError(400, 'lessonId is required');
    const mod = await assertModule(moduleId, { activeOnly: false });
    // Same gate as any other write: a lapsed subscription can read on, but
    // not keep setting new scores.
    await assertPaidFor(userId, mod, { allowGrace: false });
    await assertStep(moduleId, lessonId, exerciseId);

    // The column is NOT NULL and the quiz has no name field to fill it
    // from, so take it from the account rather than making every caller
    // remember to send it.
    let name = studentName;
    if (!name) {
      const user = await User.findByPk(userId, { attributes: ['firstName', 'lastName'] });
      name = user ? `${user.firstName} ${user.lastName}`.trim() : 'Student';
    }

    const submission = await this._upsertSubmission(
      userId,
      name,
      moduleId,
      lessonId,
      exerciseId,
      { quiz: { score, correct, total, elapsedMs } },
      undefined
    );
    return submission.values?.quiz ?? null;
  }

  /**
   * One student's own submissions for a module — what a replayable exercise
   * reads to show a personal best before the first answer.
   *
   * Scoped to the caller, unlike listSubmissionsForExercise below: a quiz
   * score is the student's own business, and a child should not open the
   * arcade to find out they are last.
   */
  async listMySubmissionsForModule(userId, moduleId) {
    if (!UUID_RE.test(userId)) return [];
    const rows = await StudentSubmission.findAll({
      where: { userId, moduleId },
      attributes: ['exerciseId', 'lessonId', 'values', 'submittedAt'],
    });
    return rows.map((r) => ({
      exerciseId: r.exerciseId,
      lessonId: r.lessonId,
      values: r.values,
      submittedAt: r.submittedAt,
    }));
  }

  /**
   * Submissions for share-prompt exercises are visible to every student, not just their
   * author — the frontend uses this to show a "what other students said" board — so this
   * is intentionally not scoped to one userId, unlike every other read in this service.
   */
  async listSubmissionsForExercise(exerciseId) {
    return StudentSubmission.findAll({ where: { exerciseId }, order: [['submittedAt', 'ASC']] });
  }

  // --- Assignments ---

  async assignModule(moduleId, studentIds, assignedByUserId) {
    if (!moduleId || typeof moduleId !== 'string') {
      throw Object.assign(new Error('moduleId is required'), { status: 400 });
    }
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      throw Object.assign(new Error('studentIds must be a non-empty array'), { status: 400 });
    }

    // Silently skip any id that isn't a real backend user (e.g. a locally-seeded demo
    // account mixed into the student list) rather than let one bad id 500 the whole batch.
    const validStudentIds = studentIds.filter((id) => UUID_RE.test(id));

    const transaction = await sequelize.transaction();
    try {
      let assigned = 0;
      for (const userId of validStudentIds) {
        const [, created] = await ModuleAssignment.findOrCreate({
          where: { userId, moduleId },
          defaults: { assignedByUserId: assignedByUserId ?? null, assignedAt: new Date() },
          transaction,
        });
        if (created) assigned += 1;
      }
      await transaction.commit();
      return { assigned };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async getAssignedModuleIds(userId) {
    if (!UUID_RE.test(userId)) return [];
    const rows = await ModuleAssignment.findAll({ where: { userId } });
    return rows.map((r) => r.moduleId);
  }

  async getAssignedModuleIdsBatch(userIds) {
    const result = {};
    userIds.forEach((id) => { result[id] = []; });

    // Ids that aren't valid UUIDs (e.g. a caller passing through locally-seeded demo
    // account ids) can never match a real userId — skip them rather than let Postgres
    // reject the whole query with an "invalid input syntax for type uuid" error.
    const validIds = userIds.filter((id) => UUID_RE.test(id));
    if (validIds.length === 0) return result;

    const rows = await ModuleAssignment.findAll({ where: { userId: validIds } });
    rows.forEach((r) => { result[r.userId].push(r.moduleId); });
    return result;
  }
}

module.exports = new StudentProgressService();
