const { Sequelize } = require('sequelize');
require('dotenv').config();

// Hosted Postgres (Render et al.) requires SSL on EXTERNAL connections and serves
// certs that don't chain to a public root, hence rejectUnauthorized:false.
// Render INTERNAL hostnames don't need it, so keep this opt-in via DB_SSL.
const useSsl = String(process.env.DB_SSL || '').toLowerCase() === 'true';

const sequelize = new Sequelize(
  process.env.DB_NAME,
  process.env.DB_USER,
  process.env.DB_PASSWORD != null ? String(process.env.DB_PASSWORD) : '',
  {
    host: process.env.DB_HOST,
    port: process.env.DB_PORT || 5432,
    dialect: 'postgres',
    dialectOptions: useSsl
      ? { ssl: { require: true, rejectUnauthorized: false } }
      : {},
    logging: process.env.NODE_ENV === 'development' ? false : false,
    pool: {
      max: 5,
      min: 0,
      acquire: 30000,
      idle: 10000,
    },
  }
);

module.exports = sequelize;
