import { Router } from 'express';
import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { authMiddleware } from '../../middlewares/auth';
import { BoundedTtlCache } from '../../utils/memoryCache';

const router = Router();

// 5-minute TTL (longer than Topbar's 5-min poll interval) with immediate write invalidation.
const NOTIFICATIONS_CACHE_TTL = 5 * 60 * 1000;
const notificationsCache = new BoundedTtlCache<any[]>({
  maxEntries: 500,
  defaultTtlMs: NOTIFICATIONS_CACHE_TTL,
  maxBytes: 2 * 1024 * 1024,
});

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

    const list = await notificationsCache.getOrSet(userId, () =>
      withPgFallback(
        async () => {
          const { rows } = await pgQuery(
            `SELECT id, title, description, type, is_read, created_at
             FROM public.notifications
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT 30`,
            [userId]
          );
          return rows;
        },
        async () => {
          const { data: notifications, error } = await supabaseService
            .from('notifications')
            .select('id, title, description, type, is_read, created_at')
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(30);

          if (error) throw error;
          return notifications || [];
        },
        'notifications.list'
      )
    );

    res.json({ notifications: list });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

router.patch('/:id/read', async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { id } = req.params;

    await withPgFallback(
      async () => {
        await pgQuery(
          `UPDATE public.notifications SET is_read = true WHERE id = $1 AND user_id = $2`,
          [id, userId]
        );
      },
      async () => {
        await supabaseService
          .from('notifications')
          .update({ is_read: true })
          .eq('id', id)
          .eq('user_id', userId);
      },
      'notifications.markRead'
    );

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

    await withPgFallback(
      async () => {
        await pgQuery(
          `UPDATE public.notifications SET is_read = true WHERE user_id = $1 AND is_read = false`,
          [userId]
        );
      },
      async () => {
        await supabaseService
          .from('notifications')
          .update({ is_read: true })
          .eq('user_id', userId)
          .eq('is_read', false);
      },
      'notifications.markAllRead'
    );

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

    await withPgFallback(
      async () => {
        await pgQuery(
          `DELETE FROM public.notifications WHERE id = $1 AND user_id = $2`,
          [id, userId]
        );
      },
      async () => {
        await supabaseService
          .from('notifications')
          .delete()
          .eq('id', id)
          .eq('user_id', userId);
      },
      'notifications.delete'
    );

    invalidateNotificationsCache(userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

export default router;
