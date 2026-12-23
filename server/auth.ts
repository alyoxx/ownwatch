import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { UserRole } from './db.ts';

export const SESSION_COOKIE_NAME = 'ownwatch_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days

// Session signing secret read from env with strong ephemeral in-memory fallback (never hardcoded)
const STREAM_SECRET = process.env.OWNWATCH_SESSION_SECRET || crypto.randomBytes(32).toString('hex');

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  maxConcurrentStreams: number;
  sessionId: string;
}

export interface AuthedRequest extends Request {
  user?: AuthUser;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createStreamToken(userId: string, mediaItemId: string): string {
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 4; // 4 hours
  const payload = `${userId}.${mediaItemId}.${exp}`;
  const sig = crypto.createHmac('sha256', STREAM_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyStreamToken(token: string, expectedItemId: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [userId, mediaItemId, expStr, sig] = parts;
  if (mediaItemId !== expectedItemId) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;
  const payload = `${userId}.${mediaItemId}.${expStr}`;
  const expectedSig = crypto.createHmac('sha256', STREAM_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return userId;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

export function setSessionCookie(res: Response, rawToken: string): void {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  // Partitioned + SameSite=None + Secure ensures cookie auth works inside cross-origin preview iframes
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export function clearSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export function issueSession(db: DatabaseSync, userId: string, req: Request): { token: string; sessionId: string; expiresAt: string } {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const sessionId = `ses-${crypto.randomBytes(8).toString('hex')}`;
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const ua = String(req.headers['user-agent'] || '').slice(0, 240);
  const ip = String(req.ip || req.socket.remoteAddress || '').slice(0, 64);

  db.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(sessionId, userId, tokenHash, ua, ip, expiresAt);

  return { token: rawToken, sessionId, expiresAt };
}

export function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const t = authHeader.slice(7).trim();
    if (t) return t;
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

export function lookupSessionUser(db: DatabaseSync, rawToken: string): AuthUser | null {
  const tokenHash = hashToken(rawToken);
  const row = db.prepare(`
    SELECT s.id as session_id, s.expires_at, u.id, u.username, u.display_name, u.role, u.max_concurrent_streams
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash) as {
    session_id: string;
    expires_at: string;
    id: string;
    username: string;
    display_name: string;
    role: UserRole;
    max_concurrent_streams: number;
  } | undefined;

  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }

  db.prepare(`UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?`).run(row.session_id);
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    maxConcurrentStreams: row.max_concurrent_streams,
    sessionId: row.session_id,
  };
}

// Simple in-memory login rate limiter (10 attempts / 5 min per IP)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRateLimit(key: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= 12) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function clearLoginRateLimit(key: string): void {
  loginAttempts.delete(key);
}

// Verify CSRF protection on cookie-authenticated mutating requests
export function verifyCsrf(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  // Bearer token auth is immune to cross-site cookie CSRF
  if (req.headers.authorization?.toLowerCase().startsWith('bearer ')) return true;
  const xrw = req.headers['x-requested-with'];
  if (xrw === 'OwnWatch') return true;
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(String(origin)).host;
      return originHost === String(host).split(',')[0].trim();
    } catch {
      return false;
    }
  }
  // Allow same-origin non-cookie requests (e.g., initial setup)
  return !req.headers.cookie?.includes(`${SESSION_COOKIE_NAME}=`);
}

export function requireAuth(db: DatabaseSync) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const token = extractToken(req);
    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const user = lookupSessionUser(db, token);
    if (!user) {
      res.status(401).json({ error: 'Session expired or revoked' });
      return;
    }
    if (!verifyCsrf(req)) {
      res.status(403).json({ error: 'CSRF verification failed' });
      return;
    }
    req.user = user;
    next();
  };
}

export function requireRole(...roles: UserRole[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: 'Insufficient permissions' });
      return;
    }
    next();
  };
}

export function hasLibraryAccess(db: DatabaseSync, user: AuthUser, libraryId: string): boolean {
  if (user.role === 'Admin') return true;
  const perm = db.prepare(`
    SELECT can_view FROM user_library_permissions
    WHERE user_id = ? AND library_id = ?
  `).get(user.id, libraryId) as { can_view: number } | undefined;
  if (!perm) {
    // Members default to view if no explicit ACL rows exist for them; Guests require explicit ACL
    if (user.role === 'Member') {
      const anyAcl = db.prepare('SELECT COUNT(*) as c FROM user_library_permissions WHERE user_id = ?').get(user.id) as { c: number };
      return anyAcl.c === 0;
    }
    return false;
  }
  return perm.can_view === 1;
}
