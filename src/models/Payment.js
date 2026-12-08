const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

/** One Paystack transaction attempt for a student's course-access payment. */
const Payment = sequelize.define('Payment', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  userId: {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'Users', key: 'id' },
    onDelete: 'CASCADE',
  },
  reference: {
    type: DataTypes.STRING,
    allowNull: false,
    unique: true,
  },
  /** Amount in pesewas (GHS's smallest unit — 100 pesewas = 1 GHS), same
   *  100x-multiplier convention Paystack uses for every currency it supports. */
  amountPesewas: {
    type: DataTypes.INTEGER,
    allowNull: false,
  },
  currency: {
    type: DataTypes.STRING,
    defaultValue: 'GHS',
  },
  status: {
    type: DataTypes.ENUM('pending', 'success', 'failed'),
    defaultValue: 'pending',
  },
  paidAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  /** 'manual' means an admin recorded a payment that happened outside
   *  Paystack (cash, bank transfer, a transfer to the school's own momo
   *  number). Entitlement works identically — only the evidence differs,
   *  which is what recordedByUserId/note below exist to capture. */
  channel: {
    type: DataTypes.ENUM('card', 'mobile_money', 'manual'),
    defaultValue: 'card',
  },
  /** 'mtn' | 'vod' (Telecel — still Paystack's legacy Vodafone Cash code) | 'atl' (AirtelTigo). */
  provider: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  /** Which curriculum module this payment unlocks (pay-as-you-go) — null for
   *  historical payments made before per-module pricing existed, and for
   *  kind='bundle'/'annual' rows (see bundleModuleIds/expiresAt below). */
  moduleId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  /** What was bought. Either a one-off ('module' — retired but honoured —
   *  or 'bundle'), or a SubscriptionPlan's key. A plain string rather than
   *  an enum because plans are admin-created now, and Postgres can neither
   *  add an enum value without a migration nor remove one at all. */
  kind: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'module',
  },
  /** Only set for kind='bundle' — the specific module ids this payment
   *  unlocked. This is the row's fixed historical grant: never re-derive
   *  "how many modules" from the *current* BUNDLE_SIZE env constant, this
   *  array is the only source of truth for what this payment unlocked. */
  bundleModuleIds: {
    type: DataTypes.ARRAY(DataTypes.STRING),
    allowNull: true,
  },
  /** Only set for the time-based tiers, at the moment the payment succeeds —
   *  entitlement expiry, not payment-attempt expiry, so a still-pending
   *  subscription row has no expiresAt yet. Stacked onto any still-active
   *  window on renewal, so paying early never forfeits remaining days. */
  expiresAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  /** Only set for channel='manual' — the instructor/admin who recorded the
   *  offline payment. Kept on SET NULL so the record outlives their account. */
  recordedByUserId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'Users', key: 'id' },
    onDelete: 'SET NULL',
  },
  /** Free text for a manual payment's evidence — a momo transaction id, a
   *  receipt number, "paid cash at the centre on 14 Nov". */
  note: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
}, {
  tableName: 'Payments',
  indexes: [
    { unique: true, fields: ['reference'] },
    { fields: ['userId'] },
    { fields: ['userId', 'moduleId'] },
  ],
});

module.exports = Payment;
