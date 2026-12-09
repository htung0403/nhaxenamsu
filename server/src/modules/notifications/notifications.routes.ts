import { Router } from 'express';
import { supabaseService } from '../../config/supabase';
import { authMiddleware } from '../../middlewares/auth';

const router = Router();

const NOTIFICATIONS_CACHE_TTL = 45_000;
const notificationsCache = new Map<string, { data: any[]; timestamp: number }>();

export const invalidateNotificationsCache = (userId?: string) => {
  if (userId) {
    notificationsCache.delete(userId);
  } else {
    notificationsCache.clear();
  }
};

router.use(authMiddleware);

router.get('/', async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const now = Date.now();
    const cached = notificationsCache.get(userId);
    if (cached && now - cached.timestamp < NOTIFICATIONS_CACHE_TTL) {
      return res.json({ notifications: cached.data });
    }

    const { data: notifications, error } = await supabaseService
      .from('notifications')
      .select('id, title, description, type, is_read, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(30);

    if (error) {
      return res.status(500).json({ error: error.message });
    }

    const list = notifications || [];
    notificationsCache.set(userId, { data: list, timestamp: now });
    res.json({ notifications: list });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.patch('/:id/read', async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { id } = req.params;

    await supabaseService
      .from('notifications')
      .update({ is_read: true })
      .eq('id', id)
      .eq('user_id', userId);

    invalidateNotificationsCache(userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.patch('/read-all', async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    await supabaseService
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', userId)
      .eq('is_read', false);

    invalidateNotificationsCache(userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { id } = req.params;

    await supabaseService
      .from('notifications')
      .delete()
      .eq('id', id)
      .eq('user_id', userId);

    invalidateNotificationsCache(userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

export default router;
