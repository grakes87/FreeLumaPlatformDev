import { NextRequest } from 'next/server';
import { z } from 'zod';
import { randomBytes } from 'crypto';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { successResponse, errorResponse, serverError } from '@/lib/utils/api';
import { checkPartnerKey } from '@/lib/lumashort-partner/auth';
import { b2Client, B2_BUCKET, CDN_BASE_URL, isB2Configured } from '@/lib/storage/b2';

/** Finished LumaShorts are ~30 s at 1080x1920; 150 MB is generous. */
const MAX_BYTES = 150 * 1024 * 1024;

const bodySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  video_url: z.string().url().refine((u) => u.startsWith('https://'), 'video_url must be https'),
  replace: z.boolean().optional(),
});

/** True for loopback, private, link-local, CGNAT and other non-public ranges. */
function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 10 || a === 127 || a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

/** Download the partner's MP4, refusing private hosts, redirects, oversize and non-MP4 files. */
async function downloadVideo(url: string): Promise<Buffer> {
  const { hostname } = new URL(url);
  const addresses = await lookup(hostname, { all: true });
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error('video_url must point to a public host');
  }

  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (!res.ok || !res.body) throw new Error(`could not download video_url (HTTP ${res.status})`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('video is larger than 150 MB');

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > MAX_BYTES) throw new Error('video is larger than 150 MB');
    chunks.push(Buffer.from(chunk));
  }
  const buf = Buffer.concat(chunks);

  // An MP4 starts with a box whose type (bytes 4-8) is "ftyp".
  if (buf.length < 12 || buf.subarray(4, 8).toString('latin1') !== 'ftyp') {
    throw new Error('video_url is not an MP4 file');
  }
  return buf;
}

/**
 * POST /api/lumashort-partner/video
 *
 * Body: { date: "YYYY-MM-DD", video_url: "https://.../final.mp4", replace?: boolean }
 *
 * Copies the finished LumaShort onto the Free Luma CDN and attaches it to that
 * date's English Bible post. Refuses to overwrite an attached video unless
 * replace is true. Touches no other field.
 */
export async function POST(req: NextRequest) {
  const denied = checkPartnerKey(req);
  if (denied) return denied;

  try {
    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return errorResponse('Body must be JSON');
    }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || 'Invalid input');
    }
    const { date, video_url, replace } = parsed.data;

    if (!isB2Configured || !b2Client) {
      return errorResponse('Video storage is not configured on this server.', 503);
    }

    const { DailyContent } = await import('@/lib/db/models');
    const row = await DailyContent.findOne({
      where: { post_date: date, mode: 'bible', language: 'en' },
    });
    if (!row) {
      return errorResponse(`No Bible post exists for ${date}`, 404);
    }
    if (row.lumashort_video_url && !replace) {
      return errorResponse(
        `${date} already has a video (${row.lumashort_video_url}). Send "replace": true to swap it.`,
        409
      );
    }

    let buf: Buffer;
    try {
      buf = await downloadVideo(video_url);
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : 'could not download video_url', 422);
    }

    // A new key per upload: the CDN caches these files as immutable.
    const key = `daily-videos/lumashort/bible/${date}-${randomBytes(4).toString('hex')}.mp4`;
    await b2Client.send(
      new PutObjectCommand({
        Bucket: B2_BUCKET,
        Key: key,
        Body: buf,
        ContentType: 'video/mp4',
        CacheControl: 'public, max-age=31536000, immutable',
      })
    );
    const cdnUrl = `${CDN_BASE_URL}/${key}`;

    const previous = row.lumashort_video_url;
    await row.update({ lumashort_video_url: cdnUrl });
    console.log(
      `[LumaShort Partner] ${date}: attached ${cdnUrl} (${(buf.length / 1048576).toFixed(1)} MB)` +
        (previous ? `, replaced ${previous}` : '')
    );

    const today = new Date().toISOString().slice(0, 10);
    return successResponse({
      date,
      lumashort_video_url: cdnUrl,
      replaced: previous || null,
      bytes: buf.length,
      ...(date <= today && {
        warning:
          'This date is already live. The daily feed is cached for up to 14 days, so ask the Free Luma team to purge the feed cache for the video to show there.',
      }),
    });
  } catch (error) {
    return serverError(error, 'Failed to attach LumaShort video');
  }
}
