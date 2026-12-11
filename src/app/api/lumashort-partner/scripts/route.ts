import { NextRequest } from 'next/server';
import { successResponse, errorResponse, serverError } from '@/lib/utils/api';
import { checkPartnerKey } from '@/lib/lumashort-partner/auth';

/**
 * GET /api/lumashort-partner/scripts?month=YYYY-MM
 *
 * The Bible LumaShort video script for every English Bible day of the month,
 * for the outside video pipeline. Read only.
 */
export async function GET(req: NextRequest) {
  const denied = checkPartnerKey(req);
  if (denied) return denied;

  try {
    const month = req.nextUrl.searchParams.get('month') || '';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return errorResponse('month is required as YYYY-MM, for example 2027-01');
    }

    const [year, mon] = month.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
    const { Op } = await import('sequelize');
    const { DailyContent } = await import('@/lib/db/models');

    const rows = await DailyContent.findAll({
      where: {
        mode: 'bible',
        language: 'en',
        post_date: { [Op.between]: [`${month}-01`, `${month}-${String(lastDay).padStart(2, '0')}`] },
      },
      attributes: ['post_date', 'verse_reference', 'content_text', 'camera_script', 'lumashort_video_url'],
      order: [['post_date', 'ASC']],
    });

    const days = rows.map((row) => {
      const script = (row.camera_script || '').trim();
      return {
        date: String(row.post_date).slice(0, 10),
        verse_reference: row.verse_reference,
        verse_text_kjv: row.content_text,
        video_script: script || null,
        video_script_words: script ? script.split(/\s+/).length : 0,
        lumashort_video_url: row.lumashort_video_url,
      };
    });

    return successResponse({ month, mode: 'bible', language: 'en', days });
  } catch (error) {
    return serverError(error, 'Failed to load LumaShort scripts');
  }
}
