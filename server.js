import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { Op } from 'sequelize';
import sequelize from './src/db/db.js';
import Ticket from './src/model/ModelTicket.js';
import User from './src/model/ModelUser.js';
import auth from './src/middleware/auth.js';
import 'dotenv/config';

const app = express();

// Configure CORS to allow all origins
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));

app.use(express.json());

// Test connection
sequelize.authenticate()
  .then(() => console.log('✅ Database connected'))
  .catch(err => console.error('❌ DB connection error:', err));

// Sync database (create tables if not exist)
sequelize.sync({ alter: true });

// Generate JWT Token
// Endpoint to export tickets by customer
app.get('/api/tickets/export/:customer', auth, async (req, res) => {
  try {
    const { customer } = req.params;
    const { startDate, endDate } = req.query;

    // Validate customer
    const validCustomers = ['mandiri', 'bni', 'bsi', 'bri'];
    if (!validCustomers.includes(customer.toLowerCase())) {
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid customer specified' 
      });
    }

    // Build where clause
    const whereClause = {
      customer: customer.toUpperCase()
    };

    // Add date range if provided
    if (startDate && endDate) {
      whereClause.opened = {
        [Op.between]: [new Date(startDate), new Date(endDate)]
      };
    }

    // Fetch tickets with duration per ticket
    const query = `
      SELECT 
        id,
        case_number,
        subject,
        status,
        customer,
        opened,
        closed,
        DATEDIFF(
          COALESCE(closed, CURRENT_DATE),
          opened
        ) as duration_days,
        CASE 
          WHEN status = 'Closed Confirmed' THEN 'Di Tutup Oleh User'
          WHEN status = 'Closed Unconfirmed' THEN 'Di Tutup Oleh Principal'
          WHEN status = 'In Progress' THEN 'Di Proses Oleh Principal'
          WHEN status = 'Waiting For Reply' THEN 'Menunggu Balasan User'
          ELSE 'Unknown'
        END as last_reply
      FROM tickets_summary
      WHERE customer = :customer
      ${startDate && endDate ? 'AND opened BETWEEN :startDate AND :endDate' : ''}
      ORDER BY opened DESC
    `;
    
    const replacements = {
      customer: customer.toUpperCase()
    };
    
    if (startDate && endDate) {
      replacements.startDate = new Date(startDate).toISOString().split('T')[0];
      replacements.endDate = new Date(endDate).toISOString().split('T')[0] + ' 23:59:59';
    }
    
    
    
    const result = await sequelize.query(query, {
      replacements,
      type: sequelize.QueryTypes.SELECT
    });
    
    const tickets = result;

    res.json({
      success: true,
      data: tickets,  // This will be an array of all tickets
      count: tickets.length,
      customer: customer.toUpperCase(),
      dateRange: {
        start: startDate || 'Not specified',
        end: endDate || 'Not specified'
      }
    });
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to export tickets',
      error: error.message
    });
  }
});

const generateToken = (user) => {
  return jwt.sign(
    { user: { id: user.id, username: user.username, role: user.role } },
    process.env.JWT_SECRET || 'secretrmlticket',
    { expiresIn: '24h' }
  );
};

// Debug route to check user data (temporary)
app.get('/debug/user/:username', async (req, res) => {
  try {
    const user = await User.findOne({ 
      where: { username: req.params.username },
      raw: true
    });
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    // Don't send the password hash in the response
    const { password, ...userData } = user;
    userData.passwordStartsWith = password ? password.substring(0, 10) + '...' : 'No password';
    
    res.json(userData);
  } catch (error) {
    console.error('Debug error:', error);
    res.status(500).json({ error: 'Debug error', details: error.message });
  }
});

// Auth Routes
// Register
app.post('/api/register', async (req, res) => {
  try {
    const { username, password, name } = req.body;

    // Check if user exists
    let user = await User.findOne({ where: { username } });
    if (user) {
      return res.status(400).json({ error: 'User already exists' });
    }

    // Create new user - the model's beforeCreate hook will handle password hashing
    user = await User.create({
      username,
      password, // The model's hook will hash this
      name,
      role: 'user' // Default role is user
    });

    // Generate token
    const token = generateToken(user);

    res.status(201).json({
      token,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Login
app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    // Check if user exists
    const user = await User.findOne({ where: { username } });
    if (!user) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }

    // Check password using the model's method
    const isMatch = await user.validPassword(password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }

    // Generate token
    const token = generateToken(user);

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Protected Routes
// Get all tickets with optional filtering and sorting
app.get('/api/tickets', auth, async (req, res) => {
  try {
    const {
      sortBy = 'opened',
      sortOrder = 'DESC',
      status,
      search,
      customer,
      page = 1,
      limit = 10
    } = req.query;

    // Build where condition
    const where = {};
    if (status) where.status = status;
    if (customer) where.customer = customer;
    if (search) {
      where[Op.or] = [
        { subject: { [Op.like]: `%${search}%` } },
        { summary: { [Op.like]: `%${search}%` } },
        { case_number: { [Op.like]: `%${search}%` } }
      ];
    }

    const offset = (page - 1) * limit;

    const { count, rows: tickets } = await Ticket.findAndCountAll({
      attributes: [
        'id',
        'case_number',
        'subject',
        'customer',
        'status',
        'opened',
        'closed',
        'summary'
      ],
      where,
      order: [
        [sortBy, sortOrder.toUpperCase()],
        ['id', 'DESC']
      ],
      limit: parseInt(limit),
      offset: offset
    });

    res.json({
      totalItems: count,
      totalPages: Math.ceil(count / limit),
      currentPage: parseInt(page),
      items: tickets
    });
  } catch (err) {
    console.error('Error fetching tickets:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get ticket by ID - supports both /api/ticket/:id and /api/tickets/:id
app.get(['/api/ticket/:id', '/api/tickets/:id'], auth, async (req, res) => {
  try {
    const ticket = await Ticket.findByPk(req.params.id, {
      attributes: { exclude: ['createdAt', 'updatedAt'] }
    });

    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    res.json(ticket);
  } catch (err) {
    console.error('Error fetching ticket:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get ticket statistics
app.get('/api/tickets/statistics', auth, async (req, res) => {
  try {
    const totalTickets = await Ticket.count();
    const openTickets = await Ticket.count({ where: { status: 'Open' } });
    const inProgressTickets = await Ticket.count({ where: { status: 'In Progress' } });
    const closedTickets = await Ticket.count({ where: { status: 'Closed' } });

    // Get tickets by status
    const ticketsByStatus = await Ticket.findAll({
      attributes: ['status', [sequelize.fn('COUNT', 'id'), 'count']],
      group: ['status']
    });

    // Get tickets by priority
    const ticketsByPriority = await Ticket.findAll({
      attributes: ['priority', [sequelize.fn('COUNT', 'id'), 'count']],
      group: ['priority'],
      where: {
        priority: {
          [Op.ne]: null
        }
      }
    });

    res.json({
      totalTickets,
      openTickets,
      inProgressTickets,
      closedTickets,
      ticketsByStatus,
      ticketsByPriority
    });
  } catch (err) {
    console.error('Error fetching ticket statistics:', err);
    res.status(500).json({ error: err.message });
  }
});


// Get all users
app.get('/api/users', auth, async (req, res) => {
  try {
    const users = await User.findAll({
      attributes: { exclude: ['password'] },
      order: [['createdAt', 'DESC']]
    });
    res.json(users);
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Get current user profile
app.get('/api/users/me', auth, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password'] }
    });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(user);
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

// Get user by ID
app.get('/api/users/:id', auth, async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id, {
      attributes: { exclude: ['password'] }
    });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(user);
  } catch (error) {
    console.error('Error fetching user:', error);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// Create new user
app.post('/api/users', auth, async (req, res) => {
  try {
    const { username, password, name, role = 'user' } = req.body;
    
    if (!username || !password || !name) {
      return res.status(400).json({ error: 'Username, password, and name are required' });
    }
    
    // Check if username already exists
    const existingUser = await User.findOne({ where: { username } });
    if (existingUser) {
      return res.status(400).json({ error: 'Username already exists' });
    }
    
    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    
    const user = await User.create({
      username,
      password: hashedPassword,
      name,
      role
    });
    
    // Don't send password hash in response
    const { password: _, ...userData } = user.toJSON();
    
    res.status(201).json(userData);
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// Update user
app.put('/api/users/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, role, currentPassword, newPassword } = req.body;
    
    // Users can only update their own profile unless they're admin
    if (req.user.id !== parseInt(id) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'You can only update your own profile' });
    }
    
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Handle password change if newPassword is provided
    if (newPassword) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'Current password is required to change password' });
      }
      
      // Verify current password
      const isMatch = await bcrypt.compare(currentPassword, user.password);
      if (!isMatch) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
      
      // Hash the new password using the same method as registration
      const salt = await bcrypt.genSalt(10);
      user.password = await bcrypt.hash(newPassword, salt);
    }
    
    // Only admin can change roles
    if (role !== undefined) {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Only admin can change user roles' });
      }
      user.role = role;
    }
    
    // Update other user fields
    if (name) user.name = name;
    
    // Save changes (only the changed fields will be updated)
    await user.save();
    
    // Don't send password hash in response
    const { password, ...userData } = user.toJSON();
    
    res.json({
      success: true,
      message: 'User updated successfully',
      user: userData
    });
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// Delete user
app.delete('/api/users/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Prevent deleting self
    if (req.user.id === parseInt(id)) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }
    
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    await user.destroy();
    
    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// Update user password
app.put('/api/users/me/password', auth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    
    if (!req.user) {
      console.error('No user found in request');
      return res.status(401).json({ error: 'User not authenticated' });
    }
    
    const user = await User.findByPk(req.user.id);
    if (!user) {
      console.error('User not found in database');
      return res.status(404).json({ error: 'User not found' });
    }

    // Validate input
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long' });
    }

    // Verify current password
    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    // Update the password - this will trigger the beforeUpdate hook
    user.password = newPassword;
    
    // Save the updated user
    await user.save({ fields: ['password'] });

    res.json({ 
      success: true,
      message: 'Password updated successfully' 
    });
  } catch (error) {
    console.error('Error updating password:', error);
    res.status(500).json({ 
      success: false,
      error: 'Failed to update password',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Search tickets
app.get('/api/tickets/search/:query', auth, async (req, res) => {
  try {
    const { query } = req.params;
    const tickets = await Ticket.findAll({
      where: {
        [Op.or]: [
          { subject: { [Op.like]: `%${query}%` } },
          { summary: { [Op.like]: `%${query}%` } },
          { case_number: { [Op.like]: `%${query}%` } },
          { customer: { [Op.like]: `%${query}%` } }
        ]
      },
      limit: 20
    });

    res.json(tickets);
  } catch (err) {
    console.error('Error searching tickets:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get all BNI tickets
app.get('/api/bni/tickets', auth, async (req, res) => {
  console.log('Fetching all BNI tickets...');
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: 'BNI' // Exact match for BNI
      },
      order: [['opened', 'DESC']],
      raw: true // Get plain JSON objects instead of Sequelize instances
    });

    console.log(`Found ${tickets.length} BNI tickets`);
    if (tickets.length > 0) {
      console.log('Sample ticket:', JSON.stringify(tickets[0], null, 2));
    }

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
        summary: ticket.summary
      }))
    });
  } catch (err) {
    console.error('Error fetching BNI tickets:', err);
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

//todal ticket bni
app.get('/api/tickets/bni/count', auth, async (req, res) => {
  try {
    const totalBniTickets = await Ticket.count({
      where: { customer: 'BNI' }
    });

    // Hitung yang dianggap "Open"
    const openBniTickets = await Ticket.count({
      where: {
        customer: 'BNI',
        status: ['Opened', 'In Progress', 'Waiting For Reply']
      }
    });

    // Sisanya dianggap "Closed"
    const closedBniTickets = totalBniTickets - openBniTickets;

    res.json({
      success: true,
      customer: 'BNI',
      total: totalBniTickets,
      open: openBniTickets,
      closed: closedBniTickets
    });
  } catch (err) {
    console.error('Error counting Mandiri tickets:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// total ticket mandiri
app.get('/api/tickets/mandiri/count', auth, async (req, res) => {
  try {
    const totalMandiriTickets = await Ticket.count({
      where: { customer: 'Mandiri' }
    });

    // Hitung yang dianggap "Open"
    const openMandiriTickets = await Ticket.count({
      where: {
        customer: 'Mandiri',
        status: ['Opened', 'In Progress', 'Waiting For Reply']
      }
    });

    // Sisanya dianggap "Closed"
    const closedMandiriTickets = totalMandiriTickets - openMandiriTickets;

    res.json({
      success: true,
      customer: 'Mandiri',
      total: totalMandiriTickets,
      open: openMandiriTickets,
      closed: closedMandiriTickets
    });
  } catch (err) {
    console.error('Error counting Mandiri tickets:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/tickets/bsi/count', auth, async (req, res) => {
  try {
    const totalBsiTickets = await Ticket.count({
      where: { customer: 'BSI' }
    });

    // Hitung yang dianggap "Open"
    const openBsiTickets = await Ticket.count({
      where: {
        customer: 'BSI',
        status: ['Opened', 'In Progress', 'Waiting For Reply']
      }
    });

    // Sisanya dianggap "Closed"
    const closedBsiTickets = totalBsiTickets - openBsiTickets;

    res.json({
      success: true,
      customer: 'BSI',
      total: totalBsiTickets,
      open: openBsiTickets,
      closed: closedBsiTickets
    });
  } catch (err) {
    console.error('Error counting Mandiri tickets:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});


app.get('/api/tickets/bri/count', auth, async (req, res) => {
  try {
    const totalBsiTickets = await Ticket.count({
      where: { customer: 'BRI' }
    });

    // Hitung yang dianggap "Open"
    const openBsiTickets = await Ticket.count({
      where: {
        customer: 'BRI',
        status: ['Opened', 'In Progress', 'Waiting For Reply']
      }
    });

    // Sisanya dianggap "Closed"
    const closedBsiTickets = totalBsiTickets - openBsiTickets;

    res.json({
      success: true,
      customer: 'BRI',
      total: totalBsiTickets,
      open: openBsiTickets,
      closed: closedBsiTickets
    });
  } catch (err) {
    console.error('Error counting BRI tickets:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

//Get Ticket Mandiri Status Open
app.get("/api/ticket/mandiri/open", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "Mandiri",
        status: ["Opened", "Waiting For Reply", "In Progress"], // dianggap masih open
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

//get Ticket BNI Status OPEN
app.get("/api/ticket/bni/open", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "BNI",
        status: ["Opened", "Waiting For Reply", "In Progress"], // dianggap masih open
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});


//Get Ticket BSI status Open
app.get("/api/ticket/bsi/open", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "BSI",
        status: ["Opened", "Waiting For Reply", "In Progress"], // dianggap masih open
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});


//get Ticket BRI status Open
app.get("/api/ticket/bri/open", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "BRI",
        status: ["Opened", "Waiting For Reply", "In Progress"], // dianggap masih open
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

// Get closed tickets by bank
const getClosedTicketsByBank = async (bankCode) => {
  return await Ticket.findAll({
    where: {
      customer: bankCode,
      status: ['Closed', 'Closed Confirmed', 'Closed Unconfirmed']
    },
    order: [['closed', 'DESC']],
    attributes: [
      'id',
      'case_number',
      'subject',
      'status',
      'opened',
      'closed',
      'customer'
    ]
  });
};

// Get closed tickets for Mandiri
app.get("/api/ticket/mandiri/closed", auth, async (req, res) => {
  try {
    const tickets = await getClosedTicketsByBank('MANDIRI');
    res.json({
      success: true,
      count: tickets.length,
      data: tickets
    });
  } catch (error) {
    console.error(`Error fetching closed tickets for Mandiri:`, error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

// Get closed tickets for BNI
app.get("/api/ticket/bni/closed", auth, async (req, res) => {
  try {
    const tickets = await getClosedTicketsByBank('BNI');
    res.json({
      success: true,
      count: tickets.length,
      data: tickets
    });
  } catch (error) {
    console.error(`Error fetching closed tickets for BNI:`, error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

// Get closed tickets for BSI
app.get("/api/ticket/bsi/closed", auth, async (req, res) => {
  try {
    const tickets = await getClosedTicketsByBank('BSI');
    res.json({
      success: true,
      count: tickets.length,
      data: tickets
    });
  } catch (error) {
    console.error(`Error fetching closed tickets for BSI:`, error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

// Get closed tickets for BRI
app.get("/api/ticket/bri/closed", auth, async (req, res) => {
  try {
    const tickets = await getClosedTicketsByBank('BRI');
    res.json({
      success: true,
      count: tickets.length,
      data: tickets
    });
  } catch (error) {
    console.error(`Error fetching closed tickets for BRI:`, error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

// Get All Ticket By User Mandiri
app.get("/api/ticket/customer/mandiri", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "Mandiri",
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
        summary: ticket.summary,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

//get All Ticket By User BNI
app.get("/api/ticket/customer/bni", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "BNI",
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

//get All Ticket By User BSI
app.get("/api/ticket/customer/bsi", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "BSI",
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

//get All Ticket By User BRI
app.get("/api/ticket/customer/bri", auth, async (req, res) => {
  try {
    const tickets = await Ticket.findAll({
      where: {
        customer: "BRI",
      },
      order: [["opened", "DESC"]],
    });

    res.json({
      success: true,
      count: tickets.length,
      data: tickets.map(ticket => ({
        id: ticket.id,
        case_number: ticket.case_number,
        subject: ticket.subject,
        status: ticket.status,
        opened: ticket.opened,
        closed: ticket.closed,
        customer: ticket.customer,
      })),
    });
  } catch (error) {
    console.error("Error fetching open tickets:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
}); 



// Get current user
app.get('/api/auth/me', auth, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password'] }
    });
    res.json(user);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

const PORT = process.env.PORT || 3002;
const server = app.listen(PORT, () => {
  console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (err, promise) => {
  console.error(`Error: ${err.message}`);
  // Close server & exit process
  server.close(() => process.exit(1));
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION! Shutting down...');
  console.error(err.name, err.message);
  process.exit(1);
});

// Handle SIGTERM
process.on('SIGTERM', () => {
  console.log('👋 SIGTERM RECEIVED. Shutting down gracefully');
  server.close(() => {
    console.log('💥 Process terminated!');
  });
});
