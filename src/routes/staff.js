const crypto = require('crypto');
const { Op } = require('sequelize');
const router = require('express').Router();
const { User } = require('../models');
const { authenticate, authorize } = require('../middleware/auth');
const { isValidEmail } = require('../utils/validation');
const { toUserResponse } = require('../utils/userResponse');
const { sendStaffInviteEmail } = require('../services/emailService');

/**
 * The staff back office. Admins create and manage the other admins and
 * trainers here instead of someone running scripts/create-staff.js against
 * production with a database URL in hand.
 *
 * Students are deliberately out of scope: they self-register, and this
 * router only ever reads or writes rows whose role is a staff role. A
 * student id passed to any of these routes is a 404, not an edit.
 */

/** 'trainer' is what the UI says; 'instructor' is what the column holds. */
const ROLE_LABELS = { admin: 'Admin', instructor: 'Trainer' };
const STAFF_ROLES = Object.keys(ROLE_LABELS);

const staffOnly = { role: { [Op.in]: STAFF_ROLES } };

/**
 * Readable, unambiguous, and long enough to be worth typing once: no
 * l/1/I/O/0, because this gets read off a screen or out of an email and
 * typed by hand. Randomness comes from crypto, not Math.random.
 */
function generateTempPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  // validatePassword wants a letter and a digit; the alphabet makes letters
  // near-certain but a digit is not guaranteed, so append one.
  return `${out}${crypto.randomInt(10)}`;
}

function loginUrl() {
  const base = process.env.CLIENT_URL?.split(',')[0]?.trim();
  return base ? `${base.replace(/\/$/, '')}/login` : 'the Shana portal';
}

/** How many admins could still sign in if this one were lost. */
async function otherActiveAdminCount(excludeId) {
  return User.count({ where: { role: 'admin', isActive: true, id: { [Op.ne]: excludeId } } });
}

/** GET /api/staff — the back office list. */
router.get('/', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const staff = await User.findAll({
      where: staffOnly,
      order: [['isActive', 'DESC'], ['role', 'ASC'], ['firstName', 'ASC']],
    });
    res.json(staff.map(toUserResponse));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/staff — create an admin or trainer.
 *
 * The temporary password is returned in the response as well as emailed:
 * email is not guaranteed to be configured (EMAIL_FROM needs a verified
 * Resend domain), and an admin who cannot hand over the credential has a
 * useless account. `emailSent` says which happened so the UI can tell the
 * admin whether they still need to pass it on themselves.
 *
 * This is the only moment the password is knowable — it is hashed on save
 * and never retrievable again. Resetting issues a new one.
 */
router.post('/', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const { firstName, lastName, email, role } = req.body ?? {};

    if (!firstName?.trim() || !lastName?.trim()) {
      return res.status(400).json({ message: 'First and last name are required' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: 'A valid email address is required' });
    }
    if (!STAFF_ROLES.includes(role)) {
      return res.status(400).json({ message: "Role must be 'admin' or 'instructor'" });
    }

    const emailNorm = email.trim().toLowerCase();
    if (await User.findOne({ where: { email: emailNorm } })) {
      return res.status(409).json({ message: 'An account with that email already exists' });
    }

    const tempPassword = generateTempPassword();
    const user = await User.create({
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: emailNorm,
      password: tempPassword,
      role,
      // Staff are vouched for by the admin creating them, so they skip the
      // verification email that gates student signup. The forced password
      // change is what proves the inbox is theirs.
      emailVerified: true,
      mustChangePassword: true,
      isActive: true,
    });

    let emailSent = false;
    try {
      const result = await sendStaffInviteEmail(user, {
        tempPassword,
        loginUrl: loginUrl(),
        roleLabel: ROLE_LABELS[role],
      });
      emailSent = Boolean(result?.sent);
    } catch (err) {
      // The account exists either way; a failed email must not undo it, or
      // the admin is left with a half-made account and no explanation.
      console.error('[staff] invite email failed:', err.message);
    }

    res.status(201).json({ user: toUserResponse(user), tempPassword, emailSent });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/staff/:id — rename, change role, activate or deactivate.
 *
 * The guards here all protect the same thing: never let the last way into
 * the admin side be closed. An admin cannot deactivate or demote themselves,
 * and the final active admin cannot be removed by anyone.
 */
router.patch('/:id', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const user = await User.findOne({ where: { id: req.params.id, ...staffOnly } });
    if (!user) {
      return res.status(404).json({ message: 'Staff member not found' });
    }

    const { firstName, lastName, role, isActive } = req.body ?? {};
    const isSelf = user.id === req.user.id;

    if (role !== undefined && !STAFF_ROLES.includes(role)) {
      return res.status(400).json({ message: "Role must be 'admin' or 'instructor'" });
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return res.status(400).json({ message: 'isActive must be true or false' });
    }

    if (isSelf && isActive === false) {
      return res.status(400).json({ message: 'You cannot deactivate your own account' });
    }
    if (isSelf && role && role !== 'admin') {
      return res.status(400).json({ message: 'You cannot remove your own admin role' });
    }

    const losingAdmin = user.role === 'admin' && user.isActive
      && ((role && role !== 'admin') || isActive === false);
    if (losingAdmin && (await otherActiveAdminCount(user.id)) === 0) {
      return res.status(400).json({
        message: 'This is the last active admin — promote someone else first',
      });
    }

    const updates = {};
    if (firstName !== undefined) {
      if (!firstName.trim()) return res.status(400).json({ message: 'First name cannot be empty' });
      updates.firstName = firstName.trim();
    }
    if (lastName !== undefined) {
      if (!lastName.trim()) return res.status(400).json({ message: 'Last name cannot be empty' });
      updates.lastName = lastName.trim();
    }
    if (role !== undefined) updates.role = role;
    if (isActive !== undefined) updates.isActive = isActive;

    await user.update(updates);
    res.json(toUserResponse(user));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/staff/:id/reset-password — issue a fresh temporary password.
 *
 * For the "I've forgotten mine" case, which has no self-service route yet.
 * It puts the account straight back into the must-change state, so an admin
 * knowing the password again is only ever momentary.
 */
router.post('/:id/reset-password', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const user = await User.findOne({ where: { id: req.params.id, ...staffOnly } });
    if (!user) {
      return res.status(404).json({ message: 'Staff member not found' });
    }
    if (!user.isActive) {
      return res.status(400).json({ message: 'Reactivate this account before resetting its password' });
    }

    const tempPassword = generateTempPassword();
    await user.update({ password: tempPassword, mustChangePassword: true });

    let emailSent = false;
    try {
      const result = await sendStaffInviteEmail(user, {
        tempPassword,
        loginUrl: loginUrl(),
        roleLabel: ROLE_LABELS[user.role],
      });
      emailSent = Boolean(result?.sent);
    } catch (err) {
      console.error('[staff] reset email failed:', err.message);
    }

    res.json({ user: toUserResponse(user), tempPassword, emailSent });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
