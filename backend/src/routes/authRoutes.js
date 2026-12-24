import express from 'express';
import { platformService } from '../data/platformService.js';
import { distributedRateLimit } from '../services/rateLimitService.js';

const router = express.Router();

const authLimiter = distributedRateLimit({
  name: 'auth-password-reset',
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: 'Too many password reset attempts. Try again later.',
});


router.post('/forgot-password', authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, error: 'Email is required' });
    }

    const data = await platformService.createPasswordResetToken(email);
    res.json(data);
  } catch (error) {
    res.status(error.status || 400).json({ success: false, error: error.message });
  }
});

router.post('/reset-password', authLimiter, async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) {
      return res.status(400).json({ success: false, error: 'Token and new password are required' });
    }

    const data = await platformService.resetPassword(token, password);
    res.json(data);
  } catch (error) {
    res.status(error.status || 400).json({ success: false, error: error.message });
  }
});

export default router;