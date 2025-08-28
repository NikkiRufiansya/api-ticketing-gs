import { DataTypes } from 'sequelize';
import sequelize from '../db/db.js';

const Ticket = sequelize.define('tickets_summary', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  case_number: { type: DataTypes.STRING },
  subject: { type: DataTypes.TEXT },
  customer: { type: DataTypes.STRING },
  status: { type: DataTypes.STRING },
  detail_ticket: { type: DataTypes.TEXT('long') },
  opened: { type: DataTypes.DATE },
  closed: { type: DataTypes.DATE },
  summary: { type: DataTypes.TEXT('long') },
  created_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW }
}, {
  tableName: 'tickets_summary',
  timestamps: false
});

export default Ticket;