const AGE_GROUPS = ['beginner', 'advanced'];
const AVATAR_IDS = ['nova', 'milo', 'zoe', 'kai', 'ruby', 'theo'];

/**
 * The user shape every auth/users/students response returns.
 *
 * Deliberately carries no reward totals. Stars, badges and trophies are
 * counted from StarLog/BadgeLog/TrophyLog — see
 * studentProgressService.getRewardTotals — and the matching Users columns
 * were never written, so shipping them meant four permanent zeros that read
 * like real figures.
 */
function toUserResponse(user) {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    profileImage: user.profileImage ?? null,
    role: user.role,
    hasPaid: user.hasPaid,
    /** False until the child-registration form is done — what the app routes
     *  on after a first payment. Exposed as a boolean, not the timestamp:
     *  nothing in the UI needs to know *when*. */
    hasCompletedOnboarding: Boolean(user.onboardingCompletedAt),
    /** Prefills the onboarding form, so a date given at signup isn't asked twice. */
    dateOfBirth: user.dateOfBirth ?? null,
    emailVerified: user.emailVerified,
    /** False once the account has been deactivated — staff who have left. */
    isActive: user.isActive,
    /** True while the account is still on the temporary password it was
     *  created with. The app routes straight to the change-password screen
     *  on it, and the API refuses everything else. */
    mustChangePassword: user.mustChangePassword,
    ageGroup: user.ageGroup,
    avatarId: user.avatarId ?? null,
    avatarUrl: user.avatarUrl ?? null,
    hasSeenWelcome: user.hasSeenWelcome,
    streakCount: user.streakCount,
    lastActiveDate: user.lastActiveDate ?? null,
    createdAt: user.createdAt,
  };
}

/**
 * Counts today as an active day: +1 if the last session was yesterday, reset to 1 if a
 * day was missed, unchanged if already counted today. Dates are UTC calendar days —
 * the same rule the frontend has always used. Called at each session start (login and
 * refresh), so the streak follows the student across devices.
 *
 * Never throws: a failed streak write must not block anyone from signing in.
 */
async function touchStreak(user) {
  const today = new Date().toISOString().slice(0, 10);
  if (user.lastActiveDate === today) return user;
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const streakCount = user.lastActiveDate === yesterday ? user.streakCount + 1 : 1;
  try {
    return await user.update({ streakCount, lastActiveDate: today });
  } catch (err) {
    console.error(`Could not update streak for user ${user.id}:`, err.message);
    return user;
  }
}

module.exports = { toUserResponse, touchStreak, AGE_GROUPS, AVATAR_IDS };
