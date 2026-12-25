// adminBuildingRoutes.js
import express from 'express';
const router = express.Router();
import pool from '../config/database.js'; // Assumes pool for querying
import { adminAuth } from '../middleware/adminAuth.js';

// GET /api/admin/buildings
router.get('/admin/buildings', adminAuth, async (req, res) => {
  try {
    const buildings = await pool.query('SELECT * FROM buildings ORDER BY created_at DESC');
    res.json({ data: buildings.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch buildings' });
  }
});

// POST /api/admin/buildings/:id/approve
router.post('/admin/buildings/:id/approve', adminAuth, async (req, res) => {
  try {
    await pool.query('UPDATE buildings SET status = $1 WHERE id = $2', ['verified', req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve building' });
  }
});

// POST /api/admin/buildings/:id/remove
router.post('/admin/buildings/:id/remove', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM buildings WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove building' });
  }
});

// POST /api/admin/buildings/:id/edit
router.post('/admin/buildings/:id/edit', adminAuth, async (req, res) => {
  const { city, state, country, ppoint_code } = req.body;
  try {
    await pool.query('UPDATE buildings SET city = $1, state = $2, country = $3, ppoint_code = $4 WHERE id = $5', [city, state, country, ppoint_code, req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to edit building' });
  }
});

export default router;
