import { NextRequest } from 'next/server';
import { z } from 'zod';
import { SignJWT } from 'jose';
import { successResponse, errorResponse, serverError } from '@/lib/utils/api';
import { rateLimit } from '@/lib/utils/rate-limit';
import { sendPasswordResetEmail } from '@/lib/email';

const forgotPasswordSchema = z.object({
  email: z.string().email('Invalid email address'),
});

const SENT_MESSAGE = 'A reset link has been sent to your email.';

// Shown when no account matches — a silent "if an account exists" message left
// most reset requesters waiting for an email that was never sent.
const NOT_FOUND_MESSAGE =
  "We couldn't find an account with that email. Please check the spelling, or try the email address you used when you signed up.";

function getResetSecret(): Uint8Array {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET environment variable is not set');
  }
  return new TextEncoder().encode(jwtSecret);
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = forgotPasswordSchema.safeParse(body);

    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || 'Invalid input');
    }

    const { email } = parsed.data;
    const normalizedEmail = email.toLowerCase();

    // Rate limit: 3 per hour per email
    const rl = rateLimit(`forgot-password:${normalizedEmail}`, 3, 60 * 60 * 1000);
    if (!rl.success) {
      return errorResponse(
        'Too many password reset requests. Please try again later.',
        429
      );
    }

    // Lazy-import User model to avoid module initialization issues
    const { User } = await import('@/lib/db/models');

    const user = await User.findOne({
      where: { email: normalizedEmail },
      attributes: ['id', 'email'],
    });

    console.log(`[Forgot Password] Lookup for ${normalizedEmail}: ${user ? `found user ${user.id}` : 'not found'}`);

    if (!user) {
      return errorResponse(NOT_FOUND_MESSAGE, 404);
    }

    // Generate a signed JWT for password reset (no expiry)
    const resetToken = await new SignJWT({
      id: user.id,
      email: user.email,
      purpose: 'password_reset',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .sign(getResetSecret());

    try {
      await sendPasswordResetEmail(user.email, resetToken);
      console.log(`[Forgot Password] Reset email sent to ${user.email}`);
    } catch (emailErr) {
      console.error(`[Forgot Password] Failed to send reset email to ${user.email}:`, emailErr);
    }

    return successResponse({ message: SENT_MESSAGE });
  } catch (error) {
    console.error('[Forgot Password] Route error:', error);
    return serverError(error, 'Failed to process password reset request');
  }
}
