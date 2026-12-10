const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
const bcrypt = require('bcryptjs');

const User = sequelize.define('User', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  firstName: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  lastName: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  email: {
    type: DataTypes.STRING,
    allowNull: false,
    unique: true,
    validate: { isEmail: true },
  },
  password: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  profileImage: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  ageGroup: {
    type: DataTypes.ENUM('beginner', 'advanced'),
    allowNull: false,
    defaultValue: 'beginner',
  },
  avatarId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  /** Profile photo chosen at signup, stored as a data URL — takes priority over avatarId. */
  avatarUrl: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  hasSeenWelcome: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  /** Consecutive calendar days with at least one session. */
  streakCount: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },
  /** YYYY-MM-DD of the last session start, used to compute streakCount. */
  lastActiveDate: {
    type: DataTypes.DATEONLY,
    allowNull: true,
  },
  role: {
    type: DataTypes.ENUM('student', 'instructor', 'admin'),
    defaultValue: 'student',
  },
  // Real Paystack keys are wired in now, so new accounts default to unpaid
  // again — the payment step (Pay to Access Module) genuinely gates access.
  // (Previously defaulted to `true` as a temporary demo bypass while keys
  // were still dummy placeholders.)
  hasPaid: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  emailVerified: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  /** Captured at signup, because it decides Beginner vs Advanced and the
   *  tier has to be known before checkout. StudentProfile keeps the profile's
   *  own copy once onboarding is done. */
  dateOfBirth: {
    type: DataTypes.DATEONLY,
    allowNull: true,
  },
  /** When the student completed the child-registration form. Null means they
   *  still owe it — signup now collects only name, email, password and date
   *  of birth, and the rest is filled in after their first payment. */
  onboardingCompletedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  /** Staff who leave are deactivated, not deleted: their ids are named by
   *  recorded payments, created tasks and module assignments, and removing
   *  the row would erase who did what. Login is refused instead. */
  isActive: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true,
  },
  /** True while an account is still on the temporary password whoever
   *  created it has seen. Everything but changing that password is refused
   *  until the owner replaces it. */
  mustChangePassword: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
}, {
  hooks: {
    beforeCreate: async (user) => {
      user.password = await bcrypt.hash(user.password, 12);
    },
    // Without this, any update that touches `password` would store it in
    // plain text: beforeCreate only fires on insert. Guarded on changed()
    // so an ordinary profile save doesn't re-hash the existing hash.
    beforeUpdate: async (user) => {
      if (user.changed('password')) {
        user.password = await bcrypt.hash(user.password, 12);
      }
    },
  },
});

User.prototype.validatePassword = async function (password) {
  return bcrypt.compare(password, this.password);
};

module.exports = User;
