/**
 * LumaShort partner connection — authentication.
 *
 * An outside video pipeline (a separate Claude session that films the daily
 * LumaShort videos) reads Bible video scripts and sends finished videos back.
 * It authenticates with its own key, LUMASHORT_PARTNER_KEY, sent as
 * `Authorization: Bearer <key>`. The key grants only the two
 * /api/lumashort-partner routes; rotating it is a one-line env change.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'crypto';
import { errorResponse } from '@/lib/utils/api';
import { rateLimit } from '@/lib/utils/rate-limit';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Returns an error response when the request is not from the partner,
 * or null when it may proceed.
 */
export function checkPartnerKey(req: NextRequest): NextResponse | null {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const rl = rateLimit(`lumashort-partner:${ip}`, 60, 60 * 1000);
  if (!rl.success) {
    return errorResponse('Too many requests. Try again in a minute.', 429);
  }

  const expected = process.env.LUMASHORT_PARTNER_KEY;
  if (!expected) {
    return errorResponse('The LumaShort connection is not enabled on this server.', 503);
  }

  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!provided || !timingSafeEqual(digest(provided), digest(expected))) {
    return errorResponse('Missing or invalid LumaShort key.', 401);
  }

  return null;
}
