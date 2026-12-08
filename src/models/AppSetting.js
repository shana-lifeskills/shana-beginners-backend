const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

/** One admin-editable setting. See the create-app-settings migration for why
 *  this is key/value rather than a column per setting. */
const AppSetting = sequelize.define('AppSetting', {
  key: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false,
  },
  value: {
    type: DataTypes.TEXT,
    allowNull: false,
  },
  updatedByUserId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'Users', key: 'id' },
    onDelete: 'SET NULL',
  },
}, {
  tableName: 'AppSettings',
});

module.exports = AppSetting;
