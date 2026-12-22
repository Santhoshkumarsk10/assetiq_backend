'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    const tableInfo = await queryInterface.describeTable('locations');
    if (!tableInfo.is_active) {
      await queryInterface.addColumn('locations', 'is_active', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: true
      });
    }
  },

  async down(queryInterface, Sequelize) {
    const tableInfo = await queryInterface.describeTable('locations');
    if (tableInfo.is_active) {
      await queryInterface.removeColumn('locations', 'is_active');
    }
  }
};

