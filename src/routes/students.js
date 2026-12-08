const router = require('express').Router();
const { User, ModuleAssignment, CurriculumModule, StudentProfile } = require('../models');
const { authenticate, authorize } = require('../middleware/auth');
const { toUserResponse } = require('../utils/userResponse');
const paymentService = require('../services/paymentService');
const studentProgressService = require('../services/studentProgressService');

/**
 * One student's module position, for the staff detail page: how many modules
 * they've paid for, how many of those they've finished, and how many are
 * still waiting — the last being the number that actually matters, since a
 * student who has paid for twelve modules and finished one needs chasing.
 *
 * Games are excluded throughout. They're free and never purchased, so
 * counting them would inflate both "paid for" and "completed" with things
 * nobody bought.
 */
router.get('/:id/overview', authenticate, authorize('instructor', 'admin'), async (req, res, next) => {
  try {
    const student = await User.findOne({ where: { id: req.params.id, role: 'student' } });
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    // Grace included: a just-lapsed subscriber hasn't stopped having paid for
    // these, and staff should still see them as owned.
    const unlockedIds = await paymentService.getUnlockedModuleIds(student.id, { includeGrace: true });
    const progressRows = await studentProgressService.listProgressForStudent(student.id);
    const statusByModuleId = new Map(progressRows.map((p) => [p.moduleId, p.status]));

    const paidModules = unlockedIds.length
      ? await CurriculumModule.findAll({
        where: { id: unlockedIds, archivedAt: null, category: 'life-skills' },
        attributes: ['id', 'title', 'trackName', 'ageGroup'],
      })
      : [];

    const modules = paidModules
      .map((mod) => ({
        id: mod.id,
        title: mod.title,
        trackName: mod.trackName,
        status: statusByModuleId.get(mod.id) ?? 'not-started',
      }))
      .sort((a, b) => a.title.localeCompare(b.title));

    const completed = modules.filter((m) => m.status === 'completed').length;
    const inProgress = modules.filter((m) => m.status === 'in-progress').length;
    const notStarted = modules.filter((m) => m.status === 'not-started').length;

    // Everything on sale for this student, so the page can say "11 of 22
    // paid for" rather than leaving the number without a denominator.
    const availableCount = await CurriculumModule.count({
      where: { archivedAt: null, category: 'life-skills', ageGroup: student.ageGroup },
    });

    // The registration details the family submitted at onboarding. Admin
    // only: it carries the child's school and the parent's phone and
    // WhatsApp numbers, so it isn't handed to every privileged role by
    // default. Null for a student who hasn't onboarded yet.
    const profile = req.user.role === 'admin'
      ? await StudentProfile.findOne({ where: { userId: student.id } })
      : null;

    res.json({
      student: toUserResponse(student),
      profile: profile ? {
        middleName: profile.middleName,
        preferredName: profile.preferredName,
        gender: profile.gender,
        dateOfBirth: profile.dateOfBirth,
        age: profile.age,
        school: profile.school,
        gradeClass: profile.gradeClass,
        country: profile.country,
        parentGuardianName: profile.parentGuardianName,
        parentPhone: profile.parentPhone,
        parentWhatsapp: profile.parentWhatsapp,
        enrolProgram: profile.enrolProgram,
        howDidYouHear: profile.howDidYouHear,
        howDidYouHearOther: profile.howDidYouHearOther,
        growthAreas: profile.growthAreas,
        desiredSkills: profile.desiredSkills,
        termsAcceptedAt: profile.termsAcceptedAt,
        submittedAt: profile.createdAt,
      } : null,
      subscription: {
        ...await paymentService.getSubscriptionStatus(student.id),
        // The plan's display name, so staff see "3 Months" rather than the
        // internal key — and so an admin-renamed plan reads correctly here.
        name: (await paymentService.listCurrentSubscriptions([student.id])).get(student.id)?.name ?? null,
      },
      // Counted from the award logs, which are the real record. The
      // Users.stars/badges/trophies columns look like totals but nothing
      // ever writes them — they are always 0.
      rewards: await studentProgressService.getRewardTotals(student.id),
      counts: {
        availableCount,
        paidFor: modules.length,
        completed,
        inProgress,
        notStarted,
        /** Paid for but not finished — in-progress plus never-opened. */
        outstanding: inProgress + notStarted,
      },
      modules,
    });
  } catch (err) {
    next(err);
  }
});

/** Every student with their assigned module ids — what the Admin and Trainer screens list. */
router.get('/', authenticate, authorize('instructor', 'admin'), async (req, res, next) => {
  try {
    const students = await User.findAll({
      where: { role: 'student' },
      include: [{ model: ModuleAssignment, attributes: ['moduleId', 'assignedAt'] }],
      order: [['firstName', 'ASC'], ['lastName', 'ASC'], [ModuleAssignment, 'assignedAt', 'ASC']],
    });
    // Which plan each student is on, in one pass rather than a status
    // lookup per row — this list renders every student in the school.
    const subscriptions = await paymentService.listCurrentSubscriptions(students.map((s) => s.id));

    res.json(students.map((s) => ({
      ...toUserResponse(s),
      assignedModuleIds: s.ModuleAssignments.map((a) => a.moduleId),
      subscription: subscriptions.get(s.id) ?? null,
    })));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const student = await User.findOne({
      where: { id: req.params.id, role: 'student' },
      // No reward columns: they were never written. Totals come from the
      // award logs via /students/:id/overview.
      attributes: ['id', 'firstName', 'lastName', 'email', 'profileImage'],
    });
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    res.json(student);
  } catch (err) {
    next(err);
  }
});

router.put('/:id', authenticate, async (req, res, next) => {
  try {
    const student = await User.findOne({
      where: { id: req.params.id, role: 'student' },
    });
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    const allowed = ['firstName', 'lastName', 'email', 'profileImage'];
    const updates = {};
    allowed.forEach((field) => {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    });

    await student.update(updates);
    res.json({
      id: student.id,
      firstName: student.firstName,
      lastName: student.lastName,
      email: student.email,
      profileImage: student.profileImage,
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const student = await User.findOne({
      where: { id: req.params.id, role: 'student' },
    });
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    await student.destroy();
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
