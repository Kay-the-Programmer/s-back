import express from 'express';
import { protect } from '../middleware/auth.middleware';
import { approveConnect, getConnectRequest } from '../controllers/connected-apps.controller';

/** SalePilot's own "allow this app?" page. Uses the user's normal session. */
const router = express.Router();
const wrap = (fn: express.RequestHandler): express.RequestHandler => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/request', protect, wrap(getConnectRequest));
router.post('/approve', protect, wrap(approveConnect));

export default router;
