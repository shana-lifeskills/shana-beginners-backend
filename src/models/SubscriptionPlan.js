const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

/** One sellable subscription tier. Admin-editable: see routes/settings.js. */
const SubscriptionPlan = sequelize.define('SubscriptionPlan', {
  /** Stable identifier, also what Payment.kind records. Never changes once
   *  a plan has been sold, or historical payments stop resolving. */
  key: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false,
  },
  name: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  /** Whole calendar months. Expiry maths clamps month-ends (see addMonths). */
  months: {
    type: DataTypes.INTEGER,
    allowNull: false,
  },
  /** How many modules the student chooses. null means every module in their
   *  age group — the difference between a limited plan and full access. */
  moduleCount: {
    type: DataTypes.INTEGER,
    allowNull: true,
  },
  amountPesewas: {
    type: DataTypes.INTEGER,
    allowNull: false,
  },
  sortOrder: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },
  /** Retired: no longer sold, but still honoured for anyone already on it
   *  and still named in the payments ledger. */
  archivedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
}, {
  tableName: 'SubscriptionPlans',
});

module.exports = SubscriptionPlan;
