const router = require('express').Router();
const jwt = require('jsonwebtoken');
const { User, StudentProfile, sequelize } = require('../models');
const { authenticate, authenticatePendingPasswordChange } = require('../middleware/auth');
const { isValidEmail, isValidGhanaPhone, validatePassword } = require('../utils/validation');
const { toUserResponse, touchStreak, AGE_GROUPS, AVATAR_IDS } = require('../utils/userResponse');
const crypto = require('crypto');
const { sendVerificationEmail, sendPasswordResetEmail } = require('../services/emailService');

const GENDERS = ['male', 'female'];
const ENROL_PROGRAMS = ['soft-skills', 'tech-skills', 'language-skills', 'personal-coaching'];
const HEAR_ABOUT_OPTIONS = ['whatsapp', 'instagram', 'facebook', 'family-friend', 'other'];

/**
 * Validates the child-registration details collected during student
 * signup (see StudentSignupStepper on the frontend). Returns
 * `{ valid: false, message }` on the first problem found, or
 * `{ valid: true, data }` with the trimmed/normalized fields ready to
 * persist.
 */
function validateStudentProfile(body) {
  const required = (value, label) => {
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      return `${label} is required`;
    }
    return null;
  };

  const missing =
    required(body.gender, 'Gender') ||
    required(body.dateOfBirth, 'Date of birth') ||
    required(body.age, 'Age') ||
    required(body.school, 'School') ||
    required(body.gradeClass, 'Grade/Class') ||
    required(body.country, 'Country') ||
    required(body.parentGuardianName, "Parent/guardian's name") ||
    required(body.parentPhone, 'Phone number') ||
    required(body.parentWhatsapp, 'WhatsApp number') ||
    required(body.enrolProgram, 'Program') ||
    required(body.growthAreas, 'Growth areas') ||
    required(body.desiredSkills, 'Desired skills');
  if (missing) return { valid: false, message: missing };

  if (!GENDERS.includes(body.gender)) {
    return { valid: false, message: 'Gender must be male or female' };
  }

  const dob = new Date(body.dateOfBirth);
  if (Number.isNaN(dob.getTime()) || dob > new Date()) {
    return { valid: false, message: 'Date of birth must be a valid, non-future date' };
  }

  const age = Number(body.age);
  if (!Number.isInteger(age) || age < 3 || age > 17) {
    return { valid: false, message: 'Age must be a whole number between 3 and 17' };
  }

  if (!isValidGhanaPhone(body.parentPhone)) {
    return { valid: false, message: 'Enter a valid phone number (10 digits starting with 0, or with 233)' };
  }
  if (!isValidGhanaPhone(body.parentWhatsapp)) {
    return { valid: false, message: 'Enter a valid WhatsApp number (10 digits starting with 0, or with 233)' };
  }

  if (!ENROL_PROGRAMS.includes(body.enrolProgram)) {
    return { valid: false, message: 'Invalid program selection' };
  }

  if (!Array.isArray(body.howDidYouHear) || body.howDidYouHear.length === 0) {
    return { valid: false, message: 'Select at least one option for how you heard about us' };
  }
  if (body.howDidYouHear.some((v) => !HEAR_ABOUT_OPTIONS.includes(v))) {
    return { valid: false, message: 'Invalid selection for how you heard about us' };
  }
  if (body.howDidYouHear.includes('other') && !(body.howDidYouHearOther && body.howDidYouHearOther.trim())) {
    return { valid: false, message: 'Please tell us how you heard about us' };
  }

  if (body.termsAccepted !== true) {
    return { valid: false, message: 'You must accept the Terms and Conditions to continue' };
  }

  return {
    valid: true,
    data: {
      middleName: body.middleName && typeof body.middleName === 'string' ? body.middleName.trim() || null : null,
      preferredName: body.preferredName && typeof body.preferredName === 'string' ? body.preferredName.trim() || null : null,
      gender: body.gender,
      dateOfBirth: body.dateOfBirth,
      age,
      school: body.school.trim(),
      gradeClass: body.gradeClass.trim(),
      country: body.country.trim(),
      parentGuardianName: body.parentGuardianName.trim(),
      parentPhone: body.parentPhone.trim(),
      parentWhatsapp: body.parentWhatsapp.trim(),
      enrolProgram: body.enrolProgram,
      howDidYouHear: body.howDidYouHear,
      howDidYouHearOther: body.howDidYouHearOther && typeof body.howDidYouHearOther === 'string' ? body.howDidYouHearOther.trim() || null : null,
      growthAreas: body.growthAreas.trim(),
      desiredSkills: body.desiredSkills.trim(),
      termsAcceptedAt: new Date(),
    },
  };
}

const ACCESS_TOKEN_EXPIRY = '15m';
const REFRESH_TOKEN_EXPIRY = '7d';
const EMAIL_VERIFICATION_EXPIRY = '24h';
/** Short on purpose: a reset link sitting in an inbox is a way into the
 *  account, and most people use one within minutes of asking for it. */
const PASSWORD_RESET_EXPIRY = '1h';
const PASSWORD_RESET_EXPIRY_LABEL = '1 hour';
// 'instructor' is the real Trainer role (displayed as "Trainer" in the UI) —
// reviews assignment submissions and tracks student progress. 'admin' is the
// separate, earlier-built role that uploads/assigns modules.
//
// Only students may self-register. Staff roles can create modules and see children's
// data, so they are created by an administrator (scripts/create-staff.js), never
// from the public signup form.
const SELF_SERVICE_ROLES = ['student'];
const STAFF_ROLES = ['admin', 'instructor'];

function generateAccessToken(user) {
  return jwt.sign(
    // mustChangePassword travels in the token so the middleware can gate
    // every request without a database round-trip. Changing the password
    // mints a new token without it.
    { id: user.id, email: user.email, role: user.role, mustChangePassword: user.mustChangePassword },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_EXPIRY }
  );
}

function generateRefreshToken(user) {
  return jwt.sign(
    { id: user.id },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: REFRESH_TOKEN_EXPIRY }
  );
}

function generateEmailVerificationToken(user) {
  return jwt.sign(
    { id: user.id, purpose: 'verify-email' },
    process.env.JWT_SECRET,
    { expiresIn: EMAIL_VERIFICATION_EXPIRY }
  );
}

async function issueAndSendVerificationEmail(user) {
  const token = generateEmailVerificationToken(user);
  const verifyUrl = `${process.env.CLIENT_URL || 'http://localhost:4200'}/verify-email?token=${token}`;
  try {
    await sendVerificationEmail(user, verifyUrl);
  } catch (err) {
    // A flaky mail server shouldn't fail registration/login — the user can
    // always hit "resend" once they notice the email never arrived.
    console.error('Could not send verification email:', err.message);
  }
}


/**
 * A reset token that stops working once it has been used — without a
 * database table to track it.
 *
 * The trick is the `pw` claim: a fingerprint of the password hash the
 * account had when the link was issued. Resetting changes that hash, so
 * every token minted beforehand stops matching and is refused. That covers
 * the two cases a plain expiring JWT does not: a link reused later from an
 * inbox, and the older of two links when someone clicks "forgot password"
 * twice.
 *
 * Only a fingerprint, never the hash itself, so a leaked link cannot be
 * taken offline and attacked.
 */
function passwordFingerprint(user) {
  return crypto.createHash('sha256').update(user.password).digest('hex').slice(0, 16);
}

function generatePasswordResetToken(user) {
  return jwt.sign(
    { id: user.id, purpose: 'reset-password', pw: passwordFingerprint(user) },
    process.env.JWT_SECRET,
    { expiresIn: PASSWORD_RESET_EXPIRY }
  );
}

function setRefreshTokenCookie(res, token) {
  res.cookie('refreshToken', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/api/auth',
  });
}

router.post('/register', async (req, res, next) => {
  try {
    const { firstName, lastName, email, password, profileImage, role, ageGroup, avatarId, dateOfBirth, studentProfile } = req.body;

    if (STAFF_ROLES.includes(role)) {
      return res.status(403).json({ message: 'Staff accounts are created by an administrator. Please contact your Shana admin.' });
    }
    if (role !== undefined && !SELF_SERVICE_ROLES.includes(role)) {
      return res.status(400).json({ message: 'Invalid role' });
    }
    if (ageGroup !== undefined && !AGE_GROUPS.includes(ageGroup)) {
      return res.status(400).json({ message: `ageGroup must be one of ${AGE_GROUPS.join(', ')}` });
    }
    if (avatarId !== undefined && !AVATAR_IDS.includes(avatarId)) {
      return res.status(400).json({ message: 'Invalid avatarId' });
    }
    // Optional, because staff registration and the legacy stepper path don't
    // send it — but a date that *is* sent has to be real, since the Beginner
    // /Advanced tier (and therefore what the student can buy) is derived from it.
    if (dateOfBirth !== undefined && dateOfBirth !== null && dateOfBirth !== '') {
      const parsed = new Date(dateOfBirth);
      if (Number.isNaN(parsed.getTime()) || parsed > new Date()) {
        return res.status(400).json({ message: 'Date of birth must be a valid, non-future date' });
      }
    }
    if (!firstName || typeof firstName !== 'string' || !firstName.trim()) {
      return res.status(400).json({ message: 'First name is required' });
    }
    if (!lastName || typeof lastName !== 'string' || !lastName.trim()) {
      return res.status(400).json({ message: 'Last name is required' });
    }
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ message: 'Email is required' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: 'Invalid email format' });
    }
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ message: 'Password is required' });
    }
    const pwdCheck = validatePassword(password);
    if (!pwdCheck.valid) {
      return res.status(400).json({ message: pwdCheck.message });
    }

    // Only the student signup stepper sends this — validated in full before
    // touching the database, so a bad profile never leaves a half-created User.
    const resolvedRole = role ?? 'student';
    let studentProfileData = null;
    if (resolvedRole === 'student' && studentProfile) {
      const result = validateStudentProfile(studentProfile);
      if (!result.valid) {
        return res.status(400).json({ message: result.message });
      }
      studentProfileData = result.data;
    }

    const existing = await User.findOne({ where: { email: email.trim().toLowerCase() } });
    if (existing) {
      return res.status(409).json({ message: 'Email already in use' });
    }

    // TEMPORARY DEMO BYPASS: Resend has no verified sending domain yet, so
    // it can only deliver to one specific address (see emailService.js) —
    // every other real signup would get stuck unable to receive its
    // verification link at all. When set, new accounts skip straight to
    // verified instead. Turn AUTO_VERIFY_EMAIL off once a domain is
    // verified in Resend and real delivery works for any address.
    const autoVerify = process.env.AUTO_VERIFY_EMAIL === 'true';

    const user = await sequelize.transaction(async (t) => {
      const created = await User.create({
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim().toLowerCase(),
        password,
        profileImage: profileImage && typeof profileImage === 'string' ? profileImage.trim() || null : null,
        role: resolvedRole,
        ageGroup: ageGroup ?? 'beginner',
        avatarId: avatarId ?? null,
        dateOfBirth: dateOfBirth || studentProfileData?.dateOfBirth || null,
        emailVerified: autoVerify,
      }, { transaction: t });

      if (studentProfileData) {
        await StudentProfile.create({ ...studentProfileData, userId: created.id }, { transaction: t });
        // A registration that already carried the full profile has nothing
        // left to onboard, so it's complete on arrival.
        await created.update({ onboardingCompletedAt: new Date() }, { transaction: t });
      }

      return created;
    });
    await touchStreak(user);

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);
    setRefreshTokenCookie(res, refreshToken);
    if (!autoVerify) {
      await issueAndSendVerificationEmail(user);
    }
    res.status(201).json({
      accessToken,
      user: toUserResponse(user),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/verify-email', async (req, res, next) => {
  try {
    const { token } = req.query;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ message: 'A verification token is required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(400).json({ message: 'This verification link is invalid or has expired' });
    }
    if (decoded.purpose !== 'verify-email') {
      return res.status(400).json({ message: 'This verification link is invalid' });
    }

    const user = await User.findByPk(decoded.id);
    if (!user) {
      return res.status(404).json({ message: 'Account not found' });
    }
    if (!user.isActive) {
      // Deliberately not "wrong password": the account exists and the
      // credentials were right, and telling them so is what stops a former
      // trainer filing a bug about a password that suddenly broke.
      return res.status(403).json({
        message: 'This account has been deactivated. Contact your Shana admin.',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }
    if (!user.emailVerified) {
      await user.update({ emailVerified: true });
    }
    res.json({ message: 'Email verified', emailVerified: true });
  } catch (err) {
    next(err);
  }
});

router.post('/resend-verification', authenticate, async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'Account not found' });
    }
    if (user.emailVerified) {
      return res.json({ message: 'Email already verified' });
    }
    await issueAndSendVerificationEmail(user);
    res.json({ message: 'Verification email sent' });
  } catch (err) {
    next(err);
  }
});


/**
 * Starts a password reset.
 *
 * Always answers the same way, whether or not the address belongs to an
 * account. Saying "no account with that email" would turn this form into a
 * way to test which of a list of children's addresses are registered here.
 */
router.post('/forgot-password', async (req, res, next) => {
  try {
    const { email } = req.body ?? {};
    const emailNorm = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const sameAnswer = {
      message: 'If that email has an account, a reset link is on its way. Check the inbox and the spam folder.',
    };

    if (!isValidEmail(emailNorm)) return res.json(sameAnswer);

    const user = await User.findOne({ where: { email: emailNorm } });
    // A deactivated account is refused at login anyway, so a working reset
    // link for one would only be a dead end dressed up as a way back in.
    if (!user || !user.isActive) return res.json(sameAnswer);

    const resetUrl = `${process.env.CLIENT_URL?.split(',')[0]?.trim() || 'http://localhost:4200'}`
      + `/reset-password?token=${generatePasswordResetToken(user)}`;
    try {
      await sendPasswordResetEmail(user, resetUrl, { expiresInLabel: PASSWORD_RESET_EXPIRY_LABEL });
    } catch (err) {
      // Never surfaced: which addresses fail to send is itself a hint about
      // which ones exist.
      console.error('Could not send password reset email:', err.message);
    }
    res.json(sameAnswer);
  } catch (err) {
    next(err);
  }
});

/** Finishes a password reset. The token is the only proof required, so it
 *  carries its own single-use check — see generatePasswordResetToken. */
router.post('/reset-password', async (req, res, next) => {
  try {
    const { token, newPassword } = req.body ?? {};
    const invalid = { message: 'This reset link is invalid or has expired. Please request a new one.' };

    if (!token || typeof token !== 'string') return res.status(400).json(invalid);

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(400).json(invalid);
    }
    // An access token must not double as a reset token: it is sent on every
    // request and lives in memory the browser shares far more widely.
    if (decoded.purpose !== 'reset-password') return res.status(400).json(invalid);

    const user = await User.findByPk(decoded.id);
    if (!user || !user.isActive) return res.status(400).json(invalid);
    if (decoded.pw !== passwordFingerprint(user)) {
      // Already used, or superseded by a newer link.
      return res.status(400).json(invalid);
    }

    const check = validatePassword(newPassword);
    if (!check.valid) return res.status(400).json({ message: check.message });

    // The beforeUpdate hook hashes it. mustChangePassword clears too: the
    // point of that flag is that someone else knew the password, and the
    // person who just set this one is the owner.
    await user.update({ password: newPassword, mustChangePassword: false });

    // Deliberately no session: whoever used the link proved they can read
    // the inbox, not that they are at a device the owner trusts. They sign
    // in with the new password like anyone else.
    res.json({ message: 'Your password has been changed. You can sign in with it now.' });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const emailNorm = email && typeof email === 'string' ? email.trim().toLowerCase() : '';
    const user = await User.findOne({ where: { email: emailNorm } });
    if (!user || !(await user.validatePassword(password))) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }
    if (!user.isActive) {
      // Deliberately not "wrong password": the account exists and the
      // credentials were right, and telling them so is what stops a former
      // trainer filing a bug about a password that suddenly broke.
      return res.status(403).json({
        message: 'This account has been deactivated. Contact your Shana admin.',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }
    if (!user.emailVerified) {
      // Correct credentials, but the account is locked out of signing in
      // again until it's verified — send a fresh link on every blocked
      // attempt so a stale/lost first email doesn't strand the user.
      await issueAndSendVerificationEmail(user);
      return res.status(403).json({
        message: 'Please verify your email before signing in — we just sent a new link to your inbox.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
    await touchStreak(user);
    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);
    setRefreshTokenCookie(res, refreshToken);
    res.json({
      accessToken,
      user: toUserResponse(user),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', async (req, res, next) => {
  try {
    const token = req.cookies.refreshToken;
    if (!token) {
      return res.status(401).json({ message: 'No refresh token' });
    }
    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    const user = await User.findByPk(decoded.id);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }
    // A refresh is how a returning visitor's session starts (app load), so it counts
    // toward the streak just like a login.
    await touchStreak(user);
    const accessToken = generateAccessToken(user);
    const newRefreshToken = generateRefreshToken(user);
    setRefreshTokenCookie(res, newRefreshToken);
    res.json({ accessToken });
  } catch (err) {
    res.clearCookie('refreshToken', { path: '/api/auth' });
    return res.status(401).json({ message: 'Invalid refresh token' });
  }
});

/**
 * Completes onboarding: the child-registration details that used to be part
 * of signup, now collected after the student's first payment.
 *
 * Validated by exactly the same `validateStudentProfile` the old stepper went
 * through, so a profile created here is indistinguishable from one created at
 * registration. Idempotent in the sense that it refuses a second submission
 * rather than quietly creating a duplicate — StudentProfile.userId is unique,
 * and a 409 is a clearer answer than a constraint violation.
 */
router.post('/me/onboarding', authenticate, async (req, res, next) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only student accounts have an onboarding profile' });
    }

    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    if (user.onboardingCompletedAt) {
      return res.status(409).json({ message: 'Onboarding is already complete' });
    }

    const result = validateStudentProfile(req.body);
    if (!result.valid) {
      return res.status(400).json({ message: result.message });
    }

    await sequelize.transaction(async (t) => {
      await StudentProfile.create({ ...result.data, userId: user.id }, { transaction: t });
      await user.update({ onboardingCompletedAt: new Date() }, { transaction: t });
    });

    res.json(toUserResponse(await user.reload()));
  } catch (err) {
    next(err);
  }
});

/**
 * Changes the signed-in user's own password. The only way a password is ever
 * replaced — there is no admin-sets-a-password path, because a password an
 * admin knows is not the owner's.
 *
 * Open to anyone signed in, including an account still holding a temporary
 * password: this is the route that clears that state. The current password
 * is required even then, so a stolen token alone cannot seize the account.
 */
router.post('/change-password', authenticatePendingPasswordChange, async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body ?? {};

    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    // A token outlives a deactivation, so re-check rather than trusting it.
    if (!user.isActive) {
      return res.status(403).json({ message: 'This account has been deactivated.', code: 'ACCOUNT_DEACTIVATED' });
    }

    if (typeof currentPassword !== 'string' || !(await user.validatePassword(currentPassword))) {
      return res.status(401).json({ message: 'Current password is incorrect' });
    }

    const check = validatePassword(newPassword);
    if (!check.valid) {
      return res.status(400).json({ message: check.message });
    }
    if (newPassword === currentPassword) {
      // Otherwise a temporary password could be "changed" to itself and the
      // handover would be recorded as done while the admin still knows it.
      return res.status(400).json({ message: 'New password must be different from the current one' });
    }

    // The beforeUpdate hook hashes this; it is never stored as given.
    await user.update({ password: newPassword, mustChangePassword: false });

    // Re-issue: the old token still carries mustChangePassword and would keep
    // being refused by the gate.
    const accessToken = generateAccessToken(user);
    setRefreshTokenCookie(res, generateRefreshToken(user));

    res.json({ accessToken, user: toUserResponse(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', authenticatePendingPasswordChange, async (req, res) => {
  res.clearCookie('refreshToken', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/auth',
  });
  res.json({ message: 'Logged out successfully' });
});

module.exports = router;
