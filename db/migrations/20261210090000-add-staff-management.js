'use strict';

/**
 * Lets admins manage staff from inside the app instead of a terminal.
 *
 * Two columns:
 *
 * `isActive` — staff who leave are deactivated, never deleted. Their ids are
 * referenced by Payments.recordedByUserId, Tasks.createdByUserId and
 * ModuleAssignments.assignedByUserId, so removing the row would erase who
 * took a cash payment or who assigned a module. Login is refused instead.
 *
 * `mustChangePassword` — an account created by someone else starts with a
 * password that person has seen. The flag forces the owner to replace it
 * before the account can do anything, so a temporary credential can never
 * quietly become a permanent one.
 *
 * Both default so every existing row is correct without a backfill: students
 * and the bootstrap admin are active, and nobody is mid-handover.
 *
 * @type {import('sequelize-cli').Migration}
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Users', 'isActive', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    });
    await queryInterface.addColumn('Users', 'mustChangePassword', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    });
    // Every staff screen filters on role, and the staff list also filters on
    // isActive. Small table today, but this is the query the back office runs
    // on every page load.
    await queryInterface.addIndex('Users', ['role', 'isActive'], {
      name: 'users_role_is_active',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('Users', 'users_role_is_active');
    await queryInterface.removeColumn('Users', 'mustChangePassword');
    await queryInterface.removeColumn('Users', 'isActive');
  },
};
