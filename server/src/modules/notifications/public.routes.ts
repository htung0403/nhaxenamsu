import { Router } from 'express';
import { zaloService } from './zalo.service';
import { successResponse, errorResponse } from '../../utils/response';
import { supabaseService } from '../../config/supabase';
import { logger } from '../../utils/logger';
import { BoundedTtlCache } from '../../utils/memoryCache';

const router = Router();

const PUBLIC_SUMMARY_CACHE_TTL = 60_000;
const publicSummaryCache = new BoundedTtlCache<any>({
  maxEntries: 100,
  defaultTtlMs: PUBLIC_SUMMARY_CACHE_TTL,
  maxBytes: 3 * 1024 * 1024,
});

/**
 * Public route for fetching daily summary data.
 * GET /api/public/summary/:type/:id/:date/:token
 */
router.get('/:type/:id/:date/:token', async (req, res) => {
  const { type, id, date, token } = req.params;

  try {
    // 1. Verify token
    const isValid = zaloService.verifyPublicToken(type, id, date, token);
    if (!isValid) {
      return res.status(403).json(errorResponse('Mã xác thực không hợp lệ hoặc đã hết hạn'));
    }

    if (type !== 'grocery' && type !== 'supplier' && type !== 'sender') {
      return res.status(400).json(errorResponse('Loại tổng kết không hợp lệ'));
    }

    // 2. Fetch data with bounded 60s server cache + in-flight coalescing
    const cacheKey = `${type}:${id}:${date}`;
    const data = await publicSummaryCache.getOrSet(cacheKey, async () => {
      if (type === 'grocery') {
        return zaloService.getGrocerySummaryData(supabaseService, id, date);
      }
      if (type === 'supplier') {
        return zaloService.getSupplierSummaryData(supabaseService, id, date);
      }
      return zaloService.getSenderSummaryData(supabaseService, id, date);
    });

    if (!data) {
      publicSummaryCache.delete(cacheKey);
      return res.status(404).json(errorResponse('Không tìm thấy dữ liệu tổng kết cho ngày này'));
    }

    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.status(200).json(successResponse(data));
  } catch (err: any) {
    logger.error(`[PublicSummary] Error fetching ${type} summary:`, err);
    return res.status(500).json(errorResponse(err.message));
  }
});

export default router;
