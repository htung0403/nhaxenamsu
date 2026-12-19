import cron from 'node-cron';
import { env } from '../../config/env';
import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { DriverTrackingService } from './driver-tracking.service';
import { driverTrackingMetrics } from './driver-tracking.metrics';
import { invalidateNotificationsCache } from '../notifications/notifications.routes';

const EGRESS_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
let lastEgressAlertAt = 0;
let lastFallbackAlertAt = 0;
let lastAlertedRateLimitCount = 0;

const notifyAdmins = async (title: string, description: string, type: 'info' | 'warning' = 'warning') => {
  const admins = await withPgFallback(
    async () => {
      const { rows } = await pgQuery<{ id: string }>(
        `SELECT id FROM public.profiles WHERE role IN ('admin', 'manager')`
      );
      return rows;
    },
    async () => {
      const { data } = await supabaseService
        .from('profiles')
        .select('id')
        .in('role', ['admin', 'manager']);
      return data || [];
    },
    'driverTrackingScheduler.getAdmins'
  );

  if (admins?.length) {
    await supabaseService.from('notifications').insert(
      admins.map((admin: { id: string }) => ({
        user_id: admin.id,
        title,
        description,
        type,
        is_read: false,
        created_at: new Date().toISOString(),
      })),
    );
    invalidateNotificationsCache();
  }

  if (env.SLACK_WEBHOOK_URL) {
    await fetch(env.SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `*${title}*\n${description}` }),
      signal: AbortSignal.timeout(5_000),
    }).catch((err) => {
      console.error('[DriverTrackingScheduler] Slack webhook failed:', err?.message || err);
    });
  }
};

export const initDriverTrackingScheduler = () => {
  cron.schedule('10 2 * * *', async () => {
    try {
      await DriverTrackingService.cleanupHistory();
    } catch (error) {
      console.error('[DriverTrackingScheduler] cleanup failed:', error);
    }
  });

  // Check alert thresholds hourly using in-memory delta + cooldowns (prevents infinite notification storm)
  cron.schedule('0 * * * *', async () => {
    try {
      const now = Date.now();
      const counters = driverTrackingMetrics.snapshot();
      const egressPercent = env.DRIVER_MAP_EGRESS_PERCENT;
      const fallbackRecommended = new Date().getDate() < 20 && egressPercent >= 80;

      if (egressPercent >= 70 && now - lastEgressAlertAt >= EGRESS_ALERT_COOLDOWN_MS) {
        lastEgressAlertAt = now;
        await notifyAdmins(
          'Driver map egress warning',
          `Supabase egress đang ở ${egressPercent}%. Nếu vượt 80% trước ngày 20, tắt DRIVER_MAP_REALTIME_ENABLED để chuyển polling.`,
        );
      }

      if (fallbackRecommended && now - lastFallbackAlertAt >= EGRESS_ALERT_COOLDOWN_MS) {
        lastFallbackAlertAt = now;
        await notifyAdmins(
          'Driver map realtime fallback recommended',
          'Egress đã vượt 80% trước ngày 20. Hãy đặt DRIVER_MAP_REALTIME_ENABLED=false để chuyển admin map sang polling.',
        );
      }

      const rateLimitDelta = counters.rateLimitRejected - lastAlertedRateLimitCount;
      if (rateLimitDelta >= 20) {
        lastAlertedRateLimitCount = counters.rateLimitRejected;
        await notifyAdmins(
          'Driver location rate limit spike',
          `Location endpoint đã rate-limit thêm ${rateLimitDelta} request trong giờ qua (tổng ${counters.rateLimitRejected}). Kiểm tra driver app nếu số này tăng nhanh.`,
        );
      }
    } catch (error) {
      console.error('[DriverTrackingScheduler] alert check failed:', error);
    }
  });
};
