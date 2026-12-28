// Vercel Serverless Function — wraps Express app as a single catch-all handler
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';

import {
  HEB_FMT,
  hebrewParts,
  holidayOn,
  APPROX_HOLIDAYS,
  HOLIDAY_LEAD_DAYS,
  DAY_MS,
  isoDay,
  atNoonUTC,
  holidaySpans,
  heDate,
  daysBetween,
  hebrewCalendarBrief,
  HOLIDAY_ALIASES,
  HEB_LETTER,
  mentionsTerm,
  STALE_WINDOW_DAYS,
  staleHolidayRefs,
  CINEMA_KEYWORD_BANK,
  keywordBankFor,
  parseKeywordGroups,
  CORE_KEYWORDS,
  keywordBankBrief,
  hebrewAnchorsBrief,
  textShingles,
  shingleSimilarity,
  POST_SIMILARITY_LIMIT,
  demandCore,
  israelParts,
  publishBlockReason,
  nextPublishSlot,
} from './_lib/planner-lib.js';
import type { HolidaySpan, KeywordGroup } from './_lib/planner-lib.js';
import {
  catalogForBusiness,
  isRealEventPhotoUrl,
  pickImagePlan,
  readStoredScene,
  recentScenes,
  sceneQualityChecks,
} from './_lib/image-variety.js';
import type { ImagePlan } from './_lib/image-variety.js';

const app = express();

// ── Supabase ──
function getSupabase() {
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_KEY || '';
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

// ── Middleware ──
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));

// ── Put ids back into the path (see authFetch in src/lib/supabase.js) ──
app.use((req: any, _res: any, next: any) => {
  const i = req.url.indexOf('?');
  if (i < 0 || !req.url.includes('__p=')) return next();
  const params = new URLSearchParams(req.url.slice(i + 1));
  const ids = params.getAll('__p');
  params.delete('__p');
  let n = 0;
  const path = req.url.slice(0, i).replace(/\/item(?=\/|$)/g, () => '/' + (ids[n++] || 'item'));
  const qs = params.toString();
  req.url = path + (qs ? '?' + qs : '');
  next();
});

// ── Auth middleware — extract user from JWT ──
// Accounts created before this moment are grandfathered (only the owner existed).
const ACCESS_RULE_CUTOFF = Date.parse('2026-11-26T13:30:00Z'); // the only account (the owner) predates this

async function authMiddleware(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    // Allow unauthenticated for now (backwards compat) — will enforce later
    req.userId = null;
    return next();
  }
  try {
    const token = authHeader.split(' ')[1];
    const sb = getSupabase();
    if (!sb) { req.userId = null; return next(); }
    const { data: { user }, error } = await sb.auth.getUser(token);
    if (error || !user) { req.userId = null; return next(); }
    // Access is by invitation only. An account counts when an admin approved it
    // (app_metadata is writable only server-side) or it existed before this rule.
    // Anyone else who managed to create a Supabase account gets no access.
    const meta = (user as any).app_metadata || {};
    const approved = meta.approved === true
      || (meta.approved !== false && (user.created_at ? new Date(user.created_at).getTime() : Infinity) < ACCESS_RULE_CUTOFF);
    if (!approved) { req.userId = null; return next(); }
    // Google-only: when GOOGLE_ONLY=1 is set in the Vercel environment, a session
    // counts only if it was obtained through an OAuth (Google) sign-in. The switch
    // stays off until Google sign-in works, so nobody is locked out in between.
    if ((process.env.GOOGLE_ONLY || '').trim() === '1') {
      let viaOAuth = false;
      try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        viaOAuth = Array.isArray(payload.amr) && payload.amr.some((a: any) => a?.method === 'oauth');
      } catch { /* unreadable token: not accepted */ }
      if (!viaOAuth) { req.userId = null; return next(); }
    }
    req.userId = user.id;
    req.userEmail = user.email;
    // A user invited with a list of businesses (app_metadata.business_ids, set only
    // by an admin) is a member: they see and act on those businesses and nothing else.
    req.isMember = Array.isArray(meta.business_ids);
    req.assignedIds = req.isMember ? meta.business_ids.filter((x: any) => typeof x === 'string') : null;
  } catch {
    req.userId = null;
  }
  next();
}
app.use(authMiddleware);

// ── Locks for endpoints that publish, message customers or spend API credit ──
// These were callable by anyone on the internet: /api/cron/publish posts to
// the businesses' pages, /api/cron/dm-replies messages customers, and the
// generation endpoints spend the owner's Gemini/Claude keys.
// Vercel cron sends `Authorization: Bearer $CRON_SECRET`; the dashboard sends
// a logged-in user's token. Anything else is refused.
function isCronCaller(req: any): boolean {
  const secret = (process.env.CRON_SECRET || '').trim();
  return !!secret && String(req.headers.authorization || '').trim() === `Bearer ${secret}`;
}
// Enforced only once CRON_SECRET exists in the Vercel environment: before that,
// Vercel's own scheduler sends no header and locking would stop all publishing.
app.use('/api/cron', (req: any, res: any, next: any) => {
  if (!(process.env.CRON_SECRET || '').trim()) return next();
  if (isCronCaller(req)) return next();
  if (process.env.SUPABASE_SERVICE_KEY && req.headers['x-internal-key'] === INTERNAL_KEY) return next();
  if (!req.userId) return res.status(401).json({ error: 'cron endpoints require CRON_SECRET or a signed-in admin' });
  // Cron jobs act on every business (publish, reply, scan), so a regular
  // signed-in user must not be able to trigger them.
  isAdminUser(req.userId).then(ok => ok ? next() : res.status(403).json({ error: 'Admin only' })).catch(() => res.status(500).json({ error: 'auth check failed' }));
});
const _adminCache = new Map<string, { ok: boolean; at: number }>();
async function isAdminUser(userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const hit = _adminCache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const sb = getSupabase();
  if (!sb) return false;
  const { data } = await sb.from('user_profiles').select('is_admin').eq('id', userId).maybeSingle();
  const ok = !!data?.is_admin;
  _adminCache.set(userId, { ok, at: Date.now() });
  return ok;
}

// Tenant check: a signed-in user may only touch a business/post that belongs to
// them. Ownership is read from the row(s); a row with no recorded owner stays
// reachable so legacy data is never locked away from the real owner. Cron and
// server-to-server callers (no userId) are not restricted.
async function ownsBusiness(sb: any, userId: string | null, businessId: string, assigned: string[] | null = null): Promise<boolean> {
  if (!userId) return true;
  if (assigned && assigned.includes(businessId)) return true;
  const { data } = await sb.from('businesses').select('user_id').eq('id', businessId).maybeSingle();
  if (!data) return false;
  return !data.user_id || data.user_id === userId || await isAdminUser(userId);
}
async function ownsPost(sb: any, userId: string | null, postId: string): Promise<boolean> {
  if (!userId) return true;
  const { data: post } = await sb.from('content_posts').select('user_id, business_id').eq('id', postId).maybeSingle();
  if (!post) return true; // the route returns its own 404
  const owners: string[] = [];
  if (post.user_id) owners.push(post.user_id);
  if (post.business_id) {
    const { data: b } = await sb.from('businesses').select('user_id').eq('id', post.business_id).maybeSingle();
    if (b?.user_id) owners.push(b.user_id);
  }
  return !owners.length || owners.includes(userId) || await isAdminUser(userId);
}

const requireUserOrCron = (req: any, res: any, next: any) => {
  if (isCronCaller(req) || req.userId) return next();
  res.status(401).json({ error: 'sign in required' });
};
app.use(['/api/gemini', '/api/upload'], requireUserOrCron);

// ── Everything else under /api needs a signed-in user ──
// /api/businesses used to hand every page's Meta token to anyone who asked,
// and PUT could rewrite them. Only the routes below stay public.
// Server-to-server self-calls (monthly calendar, media fill) prove themselves
// with a hash of the service key, which never leaves the server.
const INTERNAL_KEY = createHash('sha256').update('internal:' + (process.env.SUPABASE_SERVICE_KEY || '')).digest('hex');
const internalHeaders = { 'Content-Type': 'application/json', 'x-internal-key': INTERNAL_KEY };
function isPublicApi(method: string, p: string): boolean {
  if (p.startsWith('/api/cron') || p.startsWith('/api/owner') || p.startsWith('/api/meta-ads')) return true; // own gates (meta-ads: x-ads-key)
  if (method === 'POST' && p === '/api/t') return true; // anonymous site counter
  if (method === 'GET' && (p === '/api/health' || p.startsWith('/api/landing/'))) return true;
  if (method === 'POST' && p === '/api/leads') return true; // public lead form
  if (method === 'POST' && p === '/api/inquiry') return true; // landing-page "get information" form
  if (method === 'GET' && /^\/api\/auth\/(facebook|google)(\/callback)?$/.test(p)) return true; // OAuth redirects
  return false;
}
app.use('/api', (req: any, res: any, next: any) => {
  if (req.method === 'OPTIONS' || isPublicApi(req.method, req.originalUrl.split('?')[0])) return next();
  if (req.userId || isCronCaller(req) || (process.env.SUPABASE_SERVICE_KEY && req.headers['x-internal-key'] === INTERNAL_KEY)) return next();
  res.status(401).json({ error: 'sign in required' });
});

// Members (invited with a business list) may only use the owner screens for their
// own businesses. Everything else (keys, cron, ads tokens, platform admin, the
// per-business classic endpoints) stays closed to them.
app.use('/api', async (req: any, res: any, next: any) => {
  if (!req.userId || !req.isMember) return next();
  const p = req.originalUrl.split('?')[0];
  try { if (await isAdminUser(req.userId)) return next(); } catch { /* treated as member */ }
  const ok = (p.startsWith('/api/owner') && !/^\/api\/owner\/ads-/.test(p))
    || p === '/api/superadmin/me' || p === '/api/health'
    || (isPublicApi(req.method, p) && !p.startsWith('/api/cron') && !p.startsWith('/api/meta-ads') && !p.startsWith('/api/owner'));
  if (ok) return next();
  res.status(403).json({ error: 'אין לך הרשאה לפעולה הזו' });
});

// ── Lightweight error tracking — last-N-errors ring buffer + daily summary email.
// No external service (no Sentry). When an endpoint catches an error, push it
// here. A cron summarizes once a day and emails the user if there were errors.
const _errorLog: { ts: string; path: string; method: string; userId: string | null; error: string; stack?: string }[] = [];
const ERR_BUFFER_MAX = 200;
function trackError(req: any, err: any) {
  try {
    _errorLog.push({
      ts: new Date().toISOString(),
      path: req?.path || req?.url || '?',
      method: req?.method || '?',
      userId: req?.userId || null,
      error: err?.message || String(err),
      stack: err?.stack?.slice(0, 800),
    });
    if (_errorLog.length > ERR_BUFFER_MAX) _errorLog.shift();
  } catch {}
}

// Endpoint to read recent errors (for debugging from dashboard)
app.get('/api/debug/errors', async (req: any, res) => {
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  res.json({ count: _errorLog.length, errors: _errorLog.slice(-50).reverse() });
});

// Debug: surface raw Cloud TTS error so we can see which project the GEMINI_API_KEY belongs to.
app.get('/api/debug/cloud-tts', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
  if (!apiKey) return res.json({ error: 'no GEMINI_API_KEY' });
  try {
    const r = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text: 'בדיקה' },
        voice: { languageCode: 'he-IL', name: 'he-IL-Wavenet-A', ssmlGender: 'FEMALE' },
        audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 24000 },
      }),
    });
    const d = await r.json() as any;
    res.json({
      http_status: r.status,
      ok: r.ok,
      error: d.error || null,
      has_audio: !!d.audioContent,
      audio_bytes: d.audioContent ? Buffer.from(d.audioContent, 'base64').length : 0,
      key_prefix: apiKey.slice(0, 8) + '...',
    });
  } catch (e: any) { res.json({ exception: e.message }); }
});

// Debug: get full post details (content + prompts) for a specific business.
// Used for inspection from the dashboard when a post looks off.
app.get('/api/debug/post-detail', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ error: 'no db' });
  const biz = req.query.biz as string;
  const id = req.query.id as string;
  if (!biz && !id) return res.json({ error: 'biz= or id= required' });
  try {
    const limit = Math.min(Number(req.query.limit) || 5, 30);
    const includePub = req.query.published === '1';
    let q: any = sb.from('content_posts').select('id, business_name, content, hashtags, image_prompt, motion_prompt, image_url, video_url, scheduled_at, published_at, performance, created_at').order('created_at', { ascending: false }).limit(limit);
    // Own posts only: this used to read any user's posts by business name.
    q = q.eq('user_id', req.userId);
    if (!includePub) q = q.is('published_at', null);
    if (id) q = q.eq('id', id);
    if (biz) q = q.eq('business_name', biz);
    const { data, error } = await q;
    if (error) return res.json({ error: error.message });
    res.json({ posts: data });
  } catch (e: any) { res.json({ error: e.message }); }
});

app.get('/api/debug/stuck-posts', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ error: 'no db' });
  const all = false; // cross-user listing removed
  try {
    let q: any = sb
      .from('content_posts')
      .select('id, user_id, business_name, content, status, scheduled_at, published_at, image_url, video_url, image_prompt, motion_prompt, performance, created_at')
      .is('published_at', null)
      .order('created_at', { ascending: false })
      .limit(50);
    if (!all) {
      q = q.eq('user_id', req.userId);
    }
    if (req.query.include_published === '1') {
      // override the is-null filter by re-selecting
      q = sb.from('content_posts')
        .select('id, user_id, business_name, content, status, scheduled_at, published_at, image_url, video_url, performance, created_at')
        .eq('user_id', req.userId)
        .order('created_at', { ascending: false })
        .limit(50) as any;
    }
    const { data, error } = await q;
    if (error) return res.json({ error: error.message });
    const stuck = (data || []).map((p: any) => {
      const issues: string[] = [];
      if (p.status === 'failed') issues.push('status=failed');
      if (!p.image_url && !p.video_url) issues.push('no media');
      if (p.scheduled_at && new Date(p.scheduled_at) < new Date()) issues.push('overdue');
      if (!p.scheduled_at) issues.push('not scheduled');
      return {
        id: p.id,
        user_id: p.user_id,
        business: p.business_name,
        content_preview: (p.content || '').slice(0, 80),
        status: p.status || 'draft',
        scheduled_at: p.scheduled_at,
        has_image: !!p.image_url,
        has_video: !!p.video_url,
        created_at: p.created_at,
        last_error: p.performance?.publish_error || null,
        issues,
      };
    });
    res.json({ count: stuck.length, posts: stuck });
  } catch (e: any) { res.json({ error: e.message }); }
});

// Daily error summary cron — emails if any errors in the last 24h
app.get('/api/cron/error-summary', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ skipped: 'no db' });
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const recent = _errorLog.filter(e => new Date(e.ts).getTime() > cutoff);
  if (recent.length === 0) return res.json({ message: 'no errors in last 24h' });
  try {
    const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
    const km: Record<string, string> = {};
    for (const k of (keys || [])) km[k.key_name] = k.key_value;
    const to = km.NOTIFICATION_EMAIL || process.env.NOTIFICATION_EMAIL;
    const gmailUser = km.GMAIL_USER || process.env.GMAIL_USER;
    const gmailPass = km.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PASSWORD;
    if (to && gmailUser && gmailPass) {
      const nodemailer = (await import('nodemailer')).default;
      const t = nodemailer.createTransport({ service: 'gmail', auth: { user: gmailUser, pass: gmailPass } });
      // Bucket by error message for de-dup
      const buckets: Record<string, number> = {};
      for (const e of recent) buckets[e.error] = (buckets[e.error] || 0) + 1;
      const rows = Object.entries(buckets).sort((a, b) => b[1] - a[1]).map(([msg, n]) =>
        `<tr><td style="padding:6px;border-bottom:1px solid #eee">${n}×</td>` +
        `<td style="padding:6px;border-bottom:1px solid #eee;font-family:monospace;font-size:11px">${msg.slice(0, 200)}</td></tr>`
      ).join('');
      await t.sendMail({
        from: gmailUser, to,
        subject: `📊 ${recent.length} שגיאות ב-24 השעות האחרונות`,
        html: `<div style="direction:rtl;font-family:Arial;padding:20px;max-width:600px">
          <h2>סיכום שגיאות יומי</h2>
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead><tr style="background:#f3f4f6"><th style="padding:8px;text-align:right">כמות</th><th style="padding:8px;text-align:right">שגיאה</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          <p style="color:#6b7280;font-size:12px">פירוט מלא ב-/api/debug/errors בדשבורד.</p>
        </div>`,
      });
    }
    res.json({ message: `Sent summary with ${recent.length} errors` });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Media generation cache ──
// AI media gen is expensive (Veo ≈ $0.50/clip, Imagen ≈ $0.04/img). When the same
// inputs produce the same output (deterministic prompt + same business + same TTS),
// reuse the existing file from a previous generation instead of paying again.
//
// Cache key = SHA-256(kind + business_id + prompt + tts_text + duration + aspectRatio).
// Storage path = `media-cache/{kind}/{key}.{ext}` — public bucket, dedup automatically.
import { createHash } from 'node:crypto';

function mediaCacheKey(kind: string, parts: (string | number | undefined | null)[]): string {
  const payload = `${kind}::${parts.map(p => String(p ?? '')).join('::')}`;
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

async function getCachedMediaUrl(sb: any, kind: 'video' | 'image', key: string, ext: string): Promise<string | null> {
  if (!sb) return null;
  const path = `cache/${kind}/${key}.${ext}`;
  try {
    // List the cache directory and look for the file
    const { data, error } = await sb.storage.from('media').list(`cache/${kind}`, { limit: 1, search: `${key}.${ext}` });
    if (error || !data?.length) return null;
    const found = data.find((f: any) => f.name === `${key}.${ext}`);
    if (!found) return null;
    const { data: urlData } = sb.storage.from('media').getPublicUrl(path);
    return urlData?.publicUrl || null;
  } catch { return null; }
}

async function saveCachedMedia(sb: any, kind: 'video' | 'image', key: string, ext: string, buffer: Buffer, contentType: string): Promise<string | null> {
  if (!sb) return null;
  const path = `cache/${kind}/${key}.${ext}`;
  try {
    await sb.storage.createBucket('media', { public: true }).catch(() => {});
    const { error } = await sb.storage.from('media').upload(path, buffer, { contentType, upsert: true });
    if (error) return null;
    const { data: urlData } = sb.storage.from('media').getPublicUrl(path);
    return urlData?.publicUrl || null;
  } catch { return null; }
}

// ── Hebrew text overlay on images ──
// AI image models can't reliably render Hebrew script. We keep the AI image clean
// of all text, then use @napi-rs/canvas (with an embedded Heebo TTF font) to draw
// a perfect Hebrew caption box on top. Canvas + custom font = guaranteed correct rendering.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

let _hebrewFontRegistered = false;
let _hebrewFontBuffer: Buffer | null = null;
async function ensureHebrewFont(): Promise<{ ok: boolean; via: string; err?: string; families?: string[] }> {
  if (_hebrewFontRegistered) return { ok: true, via: 'cached' };
  const attempts: string[] = [];
  try {
    const { GlobalFonts } = await import('@napi-rs/canvas');

    // Attempt 1: disk paths (bundled with function)
    const candidates = [
      path.join(process.cwd(), 'api', 'fonts', 'heebo-bold.ttf'),
      path.join(process.cwd(), 'fonts', 'heebo-bold.ttf'),
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'fonts', 'heebo-bold.ttf'),
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fonts', 'heebo-bold.ttf'),
    ];
    for (const fp of candidates) {
      if (fs.existsSync(fp)) {
        const ok = GlobalFonts.registerFromPath(fp, 'Heebo');
        attempts.push(`disk:${fp} → ${ok}`);
        if (ok) {
          _hebrewFontRegistered = true;
          return { ok: true, via: `disk:${fp}`, families: GlobalFonts.families.map((f: any) => f.family) };
        }
      } else {
        attempts.push(`disk:${fp} → not found`);
      }
    }

    // Attempt 2: CDN fetch as buffer
    if (!_hebrewFontBuffer) {
      const urls = [
        'https://raw.githubusercontent.com/google/fonts/main/ofl/heebo/Heebo%5Bwght%5D.ttf',
        'https://cdn.jsdelivr.net/fontsource/fonts/heebo@latest/hebrew-700-normal.ttf',
      ];
      for (const url of urls) {
        try {
          const r = await fetch(url);
          if (r.ok) {
            _hebrewFontBuffer = Buffer.from(await r.arrayBuffer());
            attempts.push(`cdn:${url} → ${_hebrewFontBuffer.length}b`);
            break;
          }
          attempts.push(`cdn:${url} → HTTP ${r.status}`);
        } catch (e: any) { attempts.push(`cdn:${url} → ${e.message}`); }
      }
    }
    if (_hebrewFontBuffer) {
      const ok = GlobalFonts.register(_hebrewFontBuffer, 'Heebo');
      attempts.push(`register(buffer) → ${ok}`);
      if (ok) {
        _hebrewFontRegistered = true;
        return { ok: true, via: `cdn-buffer (${_hebrewFontBuffer.length}b)`, families: GlobalFonts.families.map((f: any) => f.family) };
      }
    }

    return { ok: false, via: 'all-failed', err: attempts.join(' | '), families: GlobalFonts.families.map((f: any) => f.family) };
  } catch (e: any) {
    return { ok: false, via: 'exception', err: `${e.message} | attempts: ${attempts.join(' | ')}` };
  }
}

// Wrap Hebrew text into N lines that fit a given width.
function wrapHebrew(text: string, charsPerLine: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const candidate = cur ? cur + ' ' + w : w;
    if (candidate.length <= charsPerLine) {
      cur = candidate;
    } else {
      if (cur) lines.push(cur);
      cur = w;
      if (lines.length >= maxLines) break;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines.slice(0, maxLines);
}

// Skia uses ctx.direction for alignment only; it does not run the bidi
// algorithm across runs. A mixed line like "Black Friday הגיע לקולנוע" came out
// as "לקולנוע הגיע Black Friday" when read right to left. Lay the runs out
// ourselves: consecutive Latin words stay together as one LTR run, and runs are
// placed right to left in logical order. Pure Hebrew lines are a single run and
// render exactly as before.
function drawRtlLine(ctx: any, line: string, centerX: number, y: number) {
  const words = line.split(' ');
  const runs: { text: string; ltr: boolean }[] = [];
  for (const w of words) {
    const ltr = /[A-Za-z]/.test(w);
    const last = runs[runs.length - 1];
    if (last && last.ltr === ltr) last.text += ' ' + w;
    else runs.push({ text: w, ltr });
  }
  if (runs.length === 1) {
    ctx.textAlign = 'center';
    ctx.direction = runs[0].ltr ? 'ltr' : 'rtl';
    ctx.fillText(line, centerX, y);
    return;
  }
  const space = ctx.measureText(' ').width;
  const widths = runs.map(r => { ctx.direction = r.ltr ? 'ltr' : 'rtl'; return ctx.measureText(r.text).width; });
  const total = widths.reduce((a, b) => a + b, 0) + space * (runs.length - 1);
  let right = centerX + total / 2;
  ctx.textAlign = 'left';
  runs.forEach((r, i) => {
    const x = right - widths[i];
    ctx.direction = r.ltr ? 'ltr' : 'rtl';
    // With direction rtl, textAlign 'left' still means the run's left edge.
    ctx.fillText(r.text, x, y);
    right = x - space;
  });
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
}

async function addHebrewOverlay(imageBuffer: Buffer, hebrewText: string, brandColor = '#1a1a2e'): Promise<Buffer> {
  if (!hebrewText || hebrewText.trim().length < 3) return imageBuffer;
  try {
    // Without Heebo the canvas has no Hebrew glyphs: fillText draws nothing and
    // the image ships with an empty band and a stray accent bar. Ship the clean
    // photo instead.
    const font = await ensureHebrewFont();
    if (!font.ok) {
      console.error('[overlay] Hebrew font unavailable, skipping headline', font.err || '');
      return imageBuffer;
    }
    const sharpMod = (await import('sharp')).default;
    const { createCanvas } = await import('@napi-rs/canvas');

    const meta = await sharpMod(imageBuffer).metadata();
    const W = meta.width || 1024;
    const H = meta.height || 1024;

    // Designer overlay — gradient fade + white bold headline + brand accent line.
    // No white banner; text floats on the photo for a magazine/ad poster look.
    // Never drop words: wrapHebrew stops at maxLines and silently discards the
    // rest ("…בפח" vanished from a headline). Step the size down until the whole
    // headline fits in three lines; below that, the headline is too long to use.
    const wordCount = hebrewText.trim().split(/\s+/).length;
    let fontSize = Math.round(W / 14);                   // ~73px on 1024
    let lines = wrapHebrew(hebrewText, 26, 3);
    for (const [div, chars] of [[16, 30], [18, 34]] as const) {
      if (lines.join(' ').split(/\s+/).length >= wordCount) break;
      fontSize = Math.round(W / div);
      lines = wrapHebrew(hebrewText, chars, 3);
    }
    if (!lines.length || lines.join(' ').split(/\s+/).length < wordCount) return imageBuffer;
    const lineHeight = Math.round(fontSize * 1.18);

    const totalTextH = lines.length * lineHeight;
    // Gradient zone covers bottom 45% of the image — provides text legibility
    const gradH = Math.round(H * 0.45);
    const gradY = H - gradH;

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);

    // 1. Vertical gradient — transparent at top, ~75% black at bottom
    const grad = ctx.createLinearGradient(0, gradY, 0, H);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.4, 'rgba(0,0,0,0.35)');
    grad.addColorStop(1, 'rgba(0,0,0,0.78)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, gradY, W, gradH);

    // (The brand accent bar that sat above the headline is gone: viewers and the
    // quality gate both read it as a stray line floating over the photo.)

    // 3. Hebrew headline — bold white with soft drop shadow for legibility
    ctx.font = `bold ${fontSize}px Heebo, sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.direction = 'rtl';
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = Math.round(fontSize * 0.4);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.round(fontSize * 0.08);

    let textY = H - totalTextH - Math.round(H * 0.05) + lineHeight / 2;
    for (const line of lines) {
      drawRtlLine(ctx, line, W / 2, textY);
      textY += lineHeight;
    }

    const overlayPng = canvas.toBuffer('image/png');

    const out = await sharpMod(imageBuffer)
      .composite([{ input: overlayPng, top: 0, left: 0 }])
      .jpeg({ quality: 92 })
      .toBuffer();
    return out;
  } catch (e) {
    console.error('[overlay] failed:', (e as any).message);
    return imageBuffer;
  }
}

// ── Hebrew TTS (via Gemini) + audio/video muxing (ffmpeg-static) ──
// Veo's built-in Hebrew TTS is unreliable, so we generate clean visuals + ambient
// from Veo, then synthesize a proper Hebrew voiceover via Gemini's TTS model and
// mux it onto the video using ffmpeg-static.

function pcmToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * bitsPerSample / 8;
  const blockAlign = numChannels * bitsPerSample / 8;
  const dataSize = pcm.length;
  const fileSize = 36 + dataSize;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(fileSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm]);
}

// Generate Hebrew voiceover. Tries Google Cloud TTS first (explicit Hebrew
// female voice he-IL-Wavenet-A — much more reliable for Hebrew than Gemini TTS),
// falls back to Gemini TTS if Cloud TTS isn't enabled on the project.
// Returns { wav, source, error? } so callers can surface diagnostics.
async function generateHebrewTTS(
  text: string,
  apiKey: string,
  voice = 'Sulafat',
  cloudTtsKey?: string | null
): Promise<{ wav: Buffer; source: string } | { wav: null; source: 'failed'; error: string }> {
  if (!text || text.trim().length < 2) return { wav: null, source: 'failed', error: 'empty text' };
  const errors: string[] = [];

  // 1. Google Cloud Text-to-Speech (best for Hebrew — explicit gendered native voices).
  // Prefer dedicated CLOUD_TTS_API_KEY (which has TTS scope) over GEMINI_API_KEY
  // (which is usually restricted to Generative Language API only).
  const ttsKey = cloudTtsKey || apiKey;
  try {
    const r = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${ttsKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: {
          languageCode: 'he-IL',
          name: 'he-IL-Wavenet-A',     // adult female, native Hebrew speaker
          ssmlGender: 'FEMALE',
        },
        audioConfig: {
          audioEncoding: 'LINEAR16',    // raw PCM, 24kHz default
          sampleRateHertz: 24000,
          speakingRate: 1.05,           // slight uptempo for energetic marketing feel
          pitch: 0,
        },
      }),
    });
    const d = await r.json() as any;
    if (d.error) {
      errors.push(`cloud-tts: ${d.error.message}`);
    } else if (d.audioContent) {
      const pcm = Buffer.from(d.audioContent, 'base64');
      return { wav: pcmToWav(pcm, 24000), source: 'cloud-tts:he-IL-Wavenet-A' };
    } else {
      errors.push('cloud-tts: no audioContent in response');
    }
  } catch (e: any) {
    errors.push(`cloud-tts exception: ${e.message}`);
  }

  // 2. Gemini TTS fallback (if Cloud TTS is not enabled)
  const models = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
  for (const model of models) {
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
            },
          }),
        }
      );
      const d = await r.json() as any;
      if (d.error) { errors.push(`gemini-tts ${model}: ${d.error.message}`); continue; }
      const audioPart = d.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData?.mimeType?.startsWith('audio/'));
      const b64 = audioPart?.inlineData?.data;
      if (!b64) { errors.push(`gemini-tts ${model}: no audio`); continue; }
      const pcm = Buffer.from(b64, 'base64');
      const mt: string = audioPart.inlineData.mimeType || '';
      const rateMatch = mt.match(/rate=(\d+)/);
      const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
      return { wav: pcmToWav(pcm, sampleRate), source: `gemini-tts:${model}:${voice}` };
    } catch (e: any) {
      errors.push(`gemini-tts ${model} exception: ${e.message}`);
    }
  }

  return { wav: null, source: 'failed', error: errors.join(' | ') };
}

// Mux a WAV audio buffer onto an MP4 video buffer.
// Returns { buffer, error? } so callers can surface mux failures.
async function muxAudioOnVideo(videoBuffer: Buffer, audioBuffer: Buffer, videoDurationSec = 8): Promise<{ buffer: Buffer | null; error?: string; ffmpegPath?: string }> {
  let ffmpegPath: string | null = null;
  try {
    const mod: any = await import('ffmpeg-static');
    ffmpegPath = (mod.default || mod) as string;
    if (!ffmpegPath) return { buffer: null, error: 'ffmpeg-static returned no path' };
    if (!fs.existsSync(ffmpegPath)) return { buffer: null, error: `ffmpeg binary not found at ${ffmpegPath}`, ffmpegPath };

    const ts = Date.now();
    const tmpDir = '/tmp';
    const inV = `${tmpDir}/v-${ts}.mp4`;
    const inA = `${tmpDir}/a-${ts}.wav`;
    const out = `${tmpDir}/o-${ts}.mp4`;

    await fs.promises.writeFile(inV, videoBuffer);
    await fs.promises.writeFile(inA, audioBuffer);

    // Simpler audio filter — just stereo conversion + fade-out. Drop loudnorm
    // which is complex and can fail in serverless environments.
    const fadeStart = Math.max(0, videoDurationSec - 0.6);
    const audioFilter = `aformat=channel_layouts=stereo,afade=t=out:st=${fadeStart}:d=0.6`;

    const { spawn } = await import('node:child_process');
    const result = await new Promise<{ ok: boolean; err: string }>((resolve) => {
      const proc = spawn(ffmpegPath as string, [
        '-y',
        '-i', inV,
        '-i', inA,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-af', audioFilter,
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-t', String(videoDurationSec),
        out,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      proc.stderr?.on('data', (c) => { err += c.toString(); });
      proc.on('error', (e) => resolve({ ok: false, err: `spawn error: ${e.message}` }));
      proc.on('close', (code) => resolve({ ok: code === 0, err: code === 0 ? '' : `ffmpeg exit ${code}: ${err.slice(-800)}` }));
    });

    if (!result.ok) {
      fs.promises.unlink(inV).catch(() => {});
      fs.promises.unlink(inA).catch(() => {});
      return { buffer: null, error: result.err, ffmpegPath };
    }

    const outBuf = await fs.promises.readFile(out);
    fs.promises.unlink(inV).catch(() => {});
    fs.promises.unlink(inA).catch(() => {});
    fs.promises.unlink(out).catch(() => {});
    return { buffer: outBuf, ffmpegPath };
  } catch (e: any) {
    return { buffer: null, error: e.message, ffmpegPath: ffmpegPath || undefined };
  }
}

// ── Health ──
app.get('/api/health', (_req, res) => {
  const sb = getSupabase();
  res.json({ ok: true, ts: new Date().toISOString(), supabase: Boolean(sb), build: 'tool_use_calendar_v1' });
});

// Debug: report font registration status and what's available on the runtime
app.get('/api/debug/overlay-test', async (req, res) => {
  try {
    const fontStatus = await ensureHebrewFont();
    const { GlobalFonts, createCanvas } = await import('@napi-rs/canvas');
    const families = GlobalFonts.families.map((f: any) => ({ family: f.family, styles: f.styles }));

    if (req.query.image) {
      // Render a test PNG
      const W = 1024, H = 400;
      const canvas = createCanvas(W, H);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#000000';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 48px Heebo, sans-serif';
      ctx.fillText('English-123', W / 2, 60);
      ctx.fillText('שלום עולם', W / 2, 130);
      ctx.direction = 'rtl';
      ctx.fillText('שלום עולם RTL', W / 2, 200);
      ctx.direction = 'ltr';
      ctx.font = 'bold 48px sans-serif';
      ctx.fillText('default-font:שלום', W / 2, 270);
      ctx.font = 'bold 48px Heebo, sans-serif';
      ctx.fillText('מצאנו לך טיסה ב-199₪!', W / 2, 340);
      const png = canvas.toBuffer('image/png');
      res.set('Content-Type', 'image/png');
      return res.send(png);
    }

    res.json({ fontStatus, families, totalFamilies: families.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message, stack: e.stack });
  }
});

// ══════════════════════════════════════════════════════════════
// BUSINESSES
// ══════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════
// OWNER API — what the five-screen owner interface reads and writes.
// One call per screen, shaped for the screen: the old UI assembled the same
// picture from a dozen endpoints plus browser-only state that vanished on reload.
// Every route requires a signed-in user and only sees that user's businesses.
// ══════════════════════════════════════════════════════════════

const OWNER_DAY = 86_400_000;

// Businesses a user may work with: the ones they own plus the ones an admin assigned.
async function scopedBusinessRows(sb: any, userId: string, assigned: string[] | null, select: string) {
  const owned = (await sb.from('businesses').select(select).eq('user_id', userId)).data || [];
  const extraIds = (assigned || []).filter(id => !owned.some((o: any) => o.id === id));
  const extra = extraIds.length ? ((await sb.from('businesses').select(select).in('id', extraIds)).data || []) : [];
  return [...owned, ...extra];
}
async function ownerBusinesses(sb: any, userId: string, assigned: string[] | null = null) {
  const data = await scopedBusinessRows(sb, userId, assigned, 'id, name, url, color, schedule, social');
  return (data || []).map((b: any) => ({
    id: b.id, name: b.name, url: b.url, color: b.color || '#6366f1',
    schedule: b.schedule || null,
    fbConnected: !!b.social?.facebook?.tokens?.META_ACCESS_TOKEN,
    igConnected: !!b.social?.instagram?.tokens?.META_IG_ACCOUNT_ID,
  }));
}

// Shape a content_posts row for the owner screens. Never ships tokens or
// internal prompt text to the browser.
function ownerPost(p: any) {
  const pf = p.performance || {};
  return {
    id: p.id, business: p.business_name, businessId: p.business_id,
    content: p.content || '', hashtags: p.hashtags || [],
    scheduledAt: p.scheduled_at, publishedAt: p.published_at,
    approved: p.status === 'approved',
    image: p.image_url || null, video: p.video_url || null,
    gallery: Array.isArray(p.image_variants) ? p.image_variants : [],
    qc: pf.image_qc ? { pass: !!pf.image_qc.pass, score: pf.image_qc.score, problems: pf.image_qc.problems || [] } : null,
    skipped: pf.skipped || null,
    blocked: !!pf.publish_blocked, lastError: pf.last_publish_error || null,
    service: pf.calendar_meta?.service || null,
  };
}

// What needs the owner, in plain words, most urgent first.
function attentionFor(p: any): { level: 'high' | 'mid'; text: string } | null {
  const o = ownerPost(p);
  if (o.publishedAt || o.skipped) return null;
  if (o.blocked) return { level: 'high', text: 'הפרסום נכשל 3 פעמים ונעצר' };
  if (!o.image && !o.video) return { level: 'high', text: 'אין תמונה' };
  if (o.qc && !o.qc.pass && !o.approved) return { level: 'mid', text: 'התמונה מוחלפת אוטומטית, אין צורך בפעולה' };
  return null;
}

// The next holiday worth acting on now, from the exact Hebrew calendar.
function ownerSuggestion(todayISO: string) {
  const spans = holidaySpans(todayISO, 0, 120).filter(s => s.from > todayISO);
  for (const s of spans) {
    const away = daysBetween(todayISO, s.from);
    const lead = HOLIDAY_LEAD_DAYS[s.name] ?? 14;
    if (away <= lead) return { holiday: s.name, from: s.from, to: s.to, daysAway: away, approx: s.approx };
  }
  return null;
}

app.use('/api/owner', (req: any, res: any, next: any) => {
  if (!req.userId) return res.status(401).json({ error: 'sign in required' });
  next();
});

// Organic-SEO hub: what the daily run measured, did and still needs from the owner.
// Read-only here; rows are written to seo_log by the daily run.
app.get('/api/owner/seo', requireAdmin, async (_req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const since = new Date(Date.now() - 90 * OWNER_DAY).toISOString().slice(0, 10);
  const { data, error } = await sb.from('seo_log').select('day, business, kind, key, data')
    .gte('day', since).order('day', { ascending: false }).order('id', { ascending: true }).limit(3000);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ rows: data || [] });
});

app.get('/api/owner/overview', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const businesses = await ownerBusinesses(sb, req.userId, req.assignedIds);
    const names = businesses.map((b: any) => b.name);
    const ids = businesses.map((b: any) => b.id);
    const now = Date.now();
    const since14 = new Date(now - 14 * OWNER_DAY).toISOString();
    const until7 = new Date(now + 7 * OWNER_DAY).toISOString();

    // site_events: what the sites themselves counted (visits and contact clicks), which
    // is where most enquiries start. The leads table alone showed 0 for real activity.
    const [{ data: events }, { data: leads }, { data: posts }] = await Promise.all([
      sb.from('site_events').select('business, event, post, at').gte('at', new Date(now - 7 * OWNER_DAY).toISOString()).limit(5000),
      ids.length ? sb.from('leads').select('business_id, created_at').in('business_id', ids).gte('created_at', since14) : { data: [] },
      names.length ? sb.from('content_posts').select('*').in('business_name', names)
        .or(`published_at.gte.${new Date(now - 7 * OWNER_DAY).toISOString()},and(published_at.is.null,scheduled_at.lte.${until7})`)
        .limit(400) : { data: [] },
    ]);

    const weekAgo = new Date(now - 7 * OWNER_DAY).toISOString();
    const rows = businesses.map((b: any) => {
      const mine = (posts || []).filter((p: any) => p.business_name === b.name);
      const lb = (leads || []).filter((l: any) => l.business_id === b.id);
      const site = /קולנוע/.test(b.name) ? 'cinema' : /חידונ/.test(b.name) ? 'quiz' : null;
      const ev = site ? (events || []).filter((e: any) => e.business === site && e.post !== '00000000') : null;
      const upcoming = mine.filter((p: any) => !p.published_at && p.scheduled_at && !(p.performance || {}).skipped)
        .sort((a: any, c: any) => a.scheduled_at.localeCompare(c.scheduled_at));
      const attention = upcoming.map((p: any) => {
        const a = attentionFor(p);
        return a ? { ...a, postId: p.id, scheduledAt: p.scheduled_at, image: p.image_url, first: (p.content || '').split('\n')[0].slice(0, 90) } : null;
      }).filter(Boolean);
      return {
        ...b,
        visitsThisWeek: ev ? ev.filter((e: any) => e.event === 'visit').length : null,
        contactsThisWeek: ev ? ev.filter((e: any) => e.event !== 'visit').length : null,
        leadsThisWeek: lb.filter((l: any) => l.created_at >= weekAgo).length,
        leadsLastWeek: lb.filter((l: any) => l.created_at < weekAgo).length,
        publishedThisWeek: mine.filter((p: any) => p.published_at && p.published_at >= weekAgo).length,
        scheduledNextWeek: upcoming.length,
        next: upcoming[0] ? ownerPost(upcoming[0]) : null,
        attention,
      };
    });

    res.json({
      today: new Date().toISOString().slice(0, 10),
      businesses: rows,
      suggestion: ownerSuggestion(new Date().toISOString().slice(0, 10)),
    });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Upcoming (and optionally recent) posts for the approval queue and calendar.
app.get('/api/owner/posts', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const businesses = await ownerBusinesses(sb, req.userId, req.assignedIds);
    const names = businesses.map((b: any) => b.name);
    if (!names.length) return res.json({ posts: [] });
    const days = Math.min(Math.max(Number(req.query.days) || 14, 1), 60);
    const back = Math.min(Math.max(Number(req.query.back) || 0, 0), 60);
    const from = new Date(Date.now() - back * OWNER_DAY).toISOString();
    const to = new Date(Date.now() + days * OWNER_DAY).toISOString();
    const { data, error } = await sb.from('content_posts').select('*')
      .in('business_name', names).not('scheduled_at', 'is', null)
      .gte('scheduled_at', from).lte('scheduled_at', to)
      .order('scheduled_at', { ascending: true }).limit(300);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ posts: (data || []).map(ownerPost) });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// The owner's decisions on a post. Text edits go through here too, so the
// reviewed text is what the publisher sends.
app.post('/api/owner/posts/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const names = (await ownerBusinesses(sb, req.userId, req.assignedIds)).map((b: any) => b.name);
    const { data: post } = await sb.from('content_posts').select('*').eq('id', req.params.id).maybeSingle();
    if (!post || !names.includes(post.business_name)) return res.status(404).json({ error: 'not found' });
    if (post.published_at) return res.status(409).json({ error: 'already published' });

    const { action, content, scheduledAt } = req.body || {};
    const pf = post.performance || {};
    const upd: any = {};
    if (action === 'approve') { upd.status = 'approved'; upd.performance = { ...pf, skipped: null, publish_blocked: false, publish_failures: 0 }; }
    else if (action === 'unapprove') upd.status = 'draft';
    else if (action === 'skip') upd.performance = { ...pf, skipped: { reason: 'owner', at: new Date().toISOString() } };
    else if (action === 'restore') upd.performance = { ...pf, skipped: null };
    else if (action === 'edit') {
      if (typeof content !== 'string' || content.trim().length < 20) return res.status(400).json({ error: 'content too short' });
      upd.content = content.trim();
    } else if (action === 'reschedule') {
      const t = Date.parse(scheduledAt);
      if (!t || t < Date.now()) return res.status(400).json({ error: 'scheduledAt must be in the future' });
      upd.scheduled_at = new Date(t).toISOString();
      // A date the owner picked may share a day with another post.
      upd.performance = { ...pf, owner_date: true };
    } else return res.status(400).json({ error: 'unknown action' });

    const { data, error } = await sb.from('content_posts').update(upd).eq('id', post.id).select('*').single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, post: ownerPost(data) });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Every lead across the owner's businesses, newest first.
app.get('/api/owner/leads', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const businesses = await ownerBusinesses(sb, req.userId, req.assignedIds);
    const ids = businesses.map((b: any) => b.id);
    if (!ids.length) return res.json({ leads: [] });
    const { data, error } = await sb.from('leads')
      .select('id, business_id, business_name, name, phone, email, message, source, utm_source, status, created_at')
      .in('business_id', ids).order('created_at', { ascending: false }).limit(200);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ leads: data || [] });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/owner/leads/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const ids = (await ownerBusinesses(sb, req.userId, req.assignedIds)).map((b: any) => b.id);
    const status = String(req.body?.status || '');
    if (!['new', 'contacted', 'converted', 'closed'].includes(status)) return res.status(400).json({ error: 'bad status' });
    const { data, error } = await sb.from('leads').update({ status }).eq('id', req.params.id).in('business_id', ids).select('id, status').maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    if (!data) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, lead: data });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ── Growth: is the marketing actually moving leads? ──────────────────────
// Baseline = the 30 days before the growth plan started; goal = 5× that.
// Most real enquiries arrive by phone/WhatsApp, so the owner logs them here
// with their source — that is what makes the per-channel numbers honest.
const GROWTH_START = '2026-10-29';
const LEAD_SOURCES: Record<string, string> = {
  google: 'חיפוש בגוגל', google_ads: 'גוגל ממומן', directory: 'מידרג / דפי זהב', outreach: 'פנייה יזומה',
  referral: 'המלצה', social: 'פייסבוק / אינסטגרם', social_ads: 'מטא ממומן', ai: 'עוזר AI', site: 'האתר', other: 'אחר',
};
function leadSource(l: any): string {
  const s = String(l.source || ''), u = String(l.utm_source || '').toLowerCase(), m = String(l.utm_medium || '').toLowerCase();
  if (s.startsWith('manual:')) { const k = s.slice(7); return LEAD_SOURCES[k] ? k : 'other'; }
  if (s === 'outreach') return 'outreach';
  const paid = /cpc|paid|ads/.test(m);
  if (/google/.test(u)) return paid ? 'google_ads' : 'google';
  if (/facebook|instagram|meta|fb|ig/.test(u)) return paid ? 'social_ads' : 'social';
  if (/chatgpt|perplexity|claude|gemini|copilot/.test(u)) return 'ai';
  if (/midrag|d\.co\.il|zap|b144/.test(u)) return 'directory';
  if (s === 'dm' || s === 'comment') return 'social';
  return 'site';
}
type GrowthChannel = { key: string; label: string; owner: 'you' | 'me' | 'base44'; status: 'todo' | 'doing' | 'done' };
function defaultChannels(bizName: string): GrowthChannel[] {
  if (/טיסות/.test(bizName)) return [
    { key: 'domain', label: 'דומיין flighthunter.co.il', owner: 'me', status: 'doing' },
    { key: 'site_seo', label: 'תוכן גלוי לגוגל ו-AI באתר', owner: 'me', status: 'done' },
    { key: 'search_console', label: 'Google Search Console + מפת אתר', owner: 'you', status: 'todo' },
    { key: 'stats', label: 'אימות או הסרת הנתונים באתר', owner: 'you', status: 'todo' },
    { key: 'social', label: 'פוסטים לפי לוח השנה', owner: 'me', status: 'doing' },
  ];
  const cinema = /קולנוע/.test(bizName);
  return [
    { key: 'gbp', label: 'פרופיל Google Business', owner: 'you', status: 'todo' },
    { key: 'directories', label: 'מידרג ודפי זהב', owner: 'you', status: 'todo' },
    { key: 'reviews', label: 'ביקורות מ-5–10 לקוחות עבר', owner: 'you', status: 'todo' },
    { key: 'site_titles', label: 'כותרות ותגיות שיתוף בעברית (בייס 44)', owner: 'base44', status: 'doing' },
    ...(cinema ? [
      { key: 'landing', label: 'דפי נחיתה לפי קהל (בייס 44)', owner: 'base44' as const, status: 'todo' as const },
      { key: 'google_ads', label: 'קמפיין חיפוש בגוגל — ניסוי 14 יום', owner: 'you' as const, status: 'todo' as const },
      { key: 'outreach', label: 'פנייה יזומה לרשויות וקיבוצים', owner: 'me' as const, status: 'todo' as const },
    ] : []),
    { key: 'social', label: 'פוסטים לפי לוח השנה', owner: 'me', status: 'doing' },
  ];
}

app.get('/api/owner/growth', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const rows = await scopedBusinessRows(sb, req.userId, req.assignedIds, 'id, name, color, social');
    const ids = (rows || []).map((b: any) => b.id);
    const since = new Date(Date.parse(GROWTH_START) - 30 * OWNER_DAY).toISOString();
    const { data: leads } = ids.length
      ? await sb.from('leads').select('business_id, source, utm_source, utm_medium, created_at').in('business_id', ids).gte('created_at', since)
      : { data: [] as any[] };
    const now = Date.now(), start = Date.parse(GROWTH_START);
    const businesses = (rows || []).map((b: any) => {
      const mine = (leads || []).filter((l: any) => l.business_id === b.id);
      const t = (l: any) => Date.parse(l.created_at);
      const baseline = mine.filter((l: any) => t(l) < start).length;
      const last30 = mine.filter((l: any) => t(l) >= now - 30 * OWNER_DAY).length;
      const bySource: Record<string, number> = {};
      mine.filter((l: any) => t(l) >= start).forEach((l: any) => { const k = leadSource(l); bySource[k] = (bySource[k] || 0) + 1; });
      // 12 weekly buckets, oldest first
      const weeks = Array.from({ length: 12 }, (_, i) => {
        const to = now - (11 - i) * 7 * OWNER_DAY, from = to - 7 * OWNER_DAY;
        return { from: new Date(from).toISOString().slice(0, 10), n: mine.filter((l: any) => t(l) >= from && t(l) < to).length };
      });
      const g = b.social?.growth || {};
      const saved: Record<string, string> = g.channels || {};
      const channels = defaultChannels(b.name).map(c => ({ ...c, status: (saved[c.key] as any) || c.status }));
      return {
        id: b.id, name: b.name, color: b.color || '#6366f1',
        baseline, last30, goal: Math.max(5, baseline * 5), bySource, weeks, channels,
        aiChecks: g.aiChecks || [{ date: GROWTH_START, found: 0, total: 13 }],
        daysIn: Math.max(0, Math.floor((now - start) / OWNER_DAY)),
      };
    });
    res.json({ start: GROWTH_START, sources: LEAD_SOURCES, businesses });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/owner/growth/:bizId/channel', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const key = String(req.body?.key || ''), status = String(req.body?.status || '');
    if (!['todo', 'doing', 'done'].includes(status) || !/^[a-z_]{2,30}$/.test(key)) return res.status(400).json({ error: 'bad input' });
    const { data: b } = await sb.from('businesses').select('id, social, user_id').eq('id', req.params.bizId).maybeSingle();
    if (!b || !(b.user_id === req.userId || (req.assignedIds || []).includes(b.id))) return res.status(404).json({ error: 'not found' });
    const social = b.social || {};
    social.growth = { ...(social.growth || {}), channels: { ...(social.growth?.channels || {}), [key]: status } };
    const { error } = await sb.from('businesses').update({ social }).eq('id', b.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Owner logs an enquiry that came by phone/WhatsApp, with where it came from.
app.post('/api/owner/leads', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { businessId, name, phone, message, source } = req.body || {};
    if (!LEAD_SOURCES[source]) return res.status(400).json({ error: 'bad source' });
    const biz = (await ownerBusinesses(sb, req.userId, req.assignedIds)).find((b: any) => b.id === businessId);
    if (!biz) return res.status(404).json({ error: 'business not found' });
    const { data, error } = await sb.from('leads').insert({
      business_id: biz.id, business_name: biz.name, name: String(name || '').slice(0, 120) || 'פנייה טלפונית',
      phone: phone ? String(phone).slice(0, 30) : null, message: message ? String(message).slice(0, 1000) : null,
      source: `manual:${source}`, status: 'new',
    }).select('id, business_id, business_name, name, phone, email, message, source, utm_source, status, created_at').single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, lead: data });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.get('/api/businesses', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  let query = sb.from('businesses').select('*').order('created_at', { ascending: false });
  if (req.userId) query = query.eq('user_id', req.userId);
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data ?? []);
});

app.post('/api/businesses', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const row: Record<string, any> = {};
  const fields = ['name','url','industry','target_audience','tone','goals','icon','color','description','social','scan_result','full_scan_data','competitor_analysis','competitors','schedule','business_profile','visual_identity','whatsapp_number'];
  for (const f of fields) if (req.body[f] !== undefined) row[f] = req.body[f];
  if (req.userId) row.user_id = req.userId;
  const { data, error } = await sb.from('businesses').insert(row).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.put('/api/businesses/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const updates = { ...req.body };
  delete updates.id; delete updates.created_at; delete updates.user_id;
  let query = sb.from('businesses').update(updates).eq('id', req.params.id);
  if (req.userId) query = query.eq('user_id', req.userId);
  const { data, error } = await query.select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.delete('/api/businesses/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  // Get the business name first (posts reference by name)
  let bizQuery = sb.from('businesses').select('name').eq('id', req.params.id);
  if (req.userId) bizQuery = bizQuery.eq('user_id', req.userId);
  const { data: biz } = await bizQuery.maybeSingle();
  let delQuery = sb.from('businesses').delete().eq('id', req.params.id);
  if (req.userId) delQuery = delQuery.eq('user_id', req.userId);
  const { error } = await delQuery;
  if (error) return res.status(500).json({ error: error.message });
  // Also delete related posts by business name
  if (biz?.name) await sb.from('posts').delete().eq('business', biz.name);
  res.json({ ok: true });
});

app.post('/api/businesses/sync', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { businesses: items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'businesses array required' });
  const results = [];
  for (const item of items) {
    const row: Record<string, any> = {
      name: item.name, url: item.url || null, icon: item.icon || null,
      color: item.color || null, description: item.description || null,
      social: item.social || {}, scan_result: item.scanResult || null,
      full_scan_data: item.fullScanData || null,
      competitor_analysis: item.competitorAnalysis || null,
      business_profile: item.businessProfile || null,
    };
    let exq: any = sb.from('businesses').select('id').eq('name', item.name);
    if (req.userId) { exq = exq.eq('user_id', req.userId); row.user_id = req.userId; }
    const { data: existing } = await exq.maybeSingle();
    if (existing) {
      const { data } = await sb.from('businesses').update(row).eq('id', existing.id).select().single();
      if (data) results.push(data);
    } else {
      const { data } = await sb.from('businesses').insert(row).select().single();
      if (data) results.push(data);
    }
  }
  res.json(results);
});

// ── Backfill: assign orphan rows to the logged-in user ──
app.post('/api/claim-data', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  // Claiming orphan rows hands over everything with no owner (including posts
  // the monthly cron created), so only an admin may do it.
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  // Assign all businesses with null user_id to this user
  const { data: biz, error: bizErr } = await sb.from('businesses').update({ user_id: req.userId }).is('user_id', null).select('id, name');
  // Assign all content_posts with null user_id to this user
  const { data: posts, error: postErr } = await sb.from('content_posts').update({ user_id: req.userId }).is('user_id', null).select('id');
  res.json({ claimed: { businesses: biz?.length || 0, posts: posts?.length || 0 }, errors: { biz: bizErr?.message, posts: postErr?.message } });
});

// ══════════════════════════════════════════════════════════════
// CONTENT / POSTS
// ══════════════════════════════════════════════════════════════

app.get('/api/content', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  let query = sb.from('content_posts').select('*').order('created_at', { ascending: false });
  if (req.userId) query = query.eq('user_id', req.userId);
  if (req.query.business_id) query = query.eq('business_id', req.query.business_id as string);
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data ?? []);
});

app.post('/api/content', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const row: Record<string, any> = {
    platform: req.body.platform || 'פייסבוק',
    type: req.body.type || 'פוסט קצר',
    content: req.body.content || '',
  };
  const optFields = ['business_id','business_name','hashtags','status','fb_post_id','published_at','date_label','media','ugc','image_url','video_url','ugc_video_url','image_prompt','motion_prompt','ugc_script','scheduled_at','ab_variant'];
  for (const f of optFields) if (req.body[f]) row[f] = req.body[f];
  if (req.userId) row.user_id = req.userId;
  const { data, error } = await sb.from('content_posts').insert(row).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.put('/api/content/:id', async (req, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const updates = { ...req.body }; delete updates.id; delete updates.created_at; delete updates.user_id;
  let uq: any = sb.from('content_posts').update(updates).eq('id', req.params.id);
  if ((req as any).userId) uq = uq.eq('user_id', (req as any).userId);
  const { data, error } = await uq.select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.delete('/api/content/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  let query = sb.from('content_posts').delete().eq('id', req.params.id);
  if (req.userId) query = query.eq('user_id', req.userId);
  const { error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

app.post('/api/content/sync', async (req, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { posts: items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'posts array required' });
  const results = [];
  for (const item of items) {
    let status = 'draft';
    if (item.published) status = 'published';
    else if (item.approved) status = 'approved';
    const row: Record<string, any> = {
      business_name: item.business || null, platform: item.platform || 'פייסבוק',
      type: item.type || 'פוסט קצר', content: item.content || '',
      hashtags: item.hashtags || [], status, fb_post_id: item.fbPostId || null,
      published_at: item.publishedAt || null, date_label: item.date || null,
      media: item.media || null, ugc: item.ugc || null,
    };
    const { data } = await sb.from('content_posts').insert(row).select().single();
    if (data) results.push(data);
  }
  res.json(results);
});

// ══════════════════════════════════════════════════════════════
// CLAUDE PROXY
// ══════════════════════════════════════════════════════════════

app.post('/api/content/claude', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  const { prompt, maxTokens = 800 } = req.body;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    res.json({ text: (d.content || []).find((c: any) => c.type === 'text')?.text || '' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// CLAUDE MANAGED AGENTS — autonomous agents with sandboxed tools
// Beta: managed-agents-2026-04-01
// ══════════════════════════════════════════════════════════════

const MA_BASE = 'https://api.anthropic.com/v1';
const MA_HEADERS = (apiKey: string) => ({
  'x-api-key': apiKey,
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'managed-agents-2026-04-01',
  'content-type': 'application/json',
});

// Create agent
app.post('/api/managed-agents/agents', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const r = await fetch(`${MA_BASE}/agents`, {
      method: 'POST',
      headers: MA_HEADERS(apiKey),
      body: JSON.stringify(req.body),
    });
    const d = await r.json();
    if (!r.ok) return res.status(r.status).json(d);
    res.json(d);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// List agents
app.get('/api/managed-agents/agents', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const r = await fetch(`${MA_BASE}/agents`, { headers: MA_HEADERS(apiKey) });
    const d = await r.json();
    res.status(r.ok ? 200 : r.status).json(d);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Create environment
app.post('/api/managed-agents/environments', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const r = await fetch(`${MA_BASE}/environments`, {
      method: 'POST',
      headers: MA_HEADERS(apiKey),
      body: JSON.stringify(req.body),
    });
    const d = await r.json();
    if (!r.ok) return res.status(r.status).json(d);
    res.json(d);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Create session
app.post('/api/managed-agents/sessions', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const r = await fetch(`${MA_BASE}/sessions`, {
      method: 'POST',
      headers: MA_HEADERS(apiKey),
      body: JSON.stringify(req.body),
    });
    const d = await r.json();
    if (!r.ok) return res.status(r.status).json(d);
    res.json(d);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Send event to session
app.post('/api/managed-agents/sessions/:id/events', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const r = await fetch(`${MA_BASE}/sessions/${req.params.id}/events?beta=true`, {
      method: 'POST',
      headers: MA_HEADERS(apiKey),
      body: JSON.stringify(req.body),
    });
    const text = await r.text();
    res.status(r.status).type('application/json').send(text || '{}');
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Stream session events (SSE proxy)
app.get('/api/managed-agents/sessions/:id/stream', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const upstream = await fetch(`${MA_BASE}/sessions/${req.params.id}/stream?beta=true`, {
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'agent-api-2026-03-01',
        Accept: 'text/event-stream',
      },
    });
    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text();
      return res.status(upstream.status).json({ error: errText });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    const reader = (upstream.body as any).getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
    } catch {}
    res.end();
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Convenience: get session
app.get('/api/managed-agents/sessions/:id', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
  try {
    const r = await fetch(`${MA_BASE}/sessions/${req.params.id}`, { headers: MA_HEADERS(apiKey) });
    const d = await r.json();
    res.status(r.ok ? 200 : r.status).json(d);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// GEMINI PROXY — text generation + image generation
// ══════════════════════════════════════════════════════════════

app.post('/api/gemini/generate', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not set' });
  const { prompt, maxTokens = 800 } = req.body;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    const text = d.candidates?.[0]?.content?.parts?.[0]?.text || '';
    res.json({ text });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/gemini/image', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not set' });
  const { prompt } = req.body;

  let lastError = '';
  const TIMEOUT = 45_000; // 45s per model attempt

  // Method 1: Gemini Flash with native image generation
  const geminiImageModels = ['gemini-3-pro-image-preview', 'gemini-2.5-flash-image'];
  for (const model of geminiImageModels) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), TIMEOUT);
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      clearTimeout(timer);
      const d = await r.json();
      if (d.error) { lastError = `${model}: ${d.error.message}`; continue; }
      const parts = d.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find((p: any) => p.inlineData?.mimeType?.startsWith('image/'));
      if (imgPart) {
        return res.json({ imageBase64: imgPart.inlineData.data, contentType: imgPart.inlineData.mimeType });
      }
      lastError = `${model}: No image generated — may be filtered`;
    } catch (err: any) {
      lastError = `${model}: ${err.name === 'AbortError' ? 'timeout (45s)' : err.message}`;
    }
  }

  // Method 2: Imagen 4.0 Fast (predict endpoint)
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT);
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({
        instances: [{ prompt }],
        parameters: { sampleCount: 1, aspectRatio: '1:1' },
      }),
    });
    clearTimeout(timer);
    const d = await r.json();
    if (!d.error) {
      const imageBytes = d.predictions?.[0]?.bytesBase64Encoded;
      if (imageBytes) return res.json({ imageBase64: imageBytes, contentType: 'image/png' });
    }
    lastError += ` | imagen-4.0-fast: ${d.error?.message || 'no image'}`;
  } catch (err: any) {
    lastError += ` | imagen-4.0-fast: ${err.name === 'AbortError' ? 'timeout (45s)' : err.message}`;
  }

  res.status(500).json({ error: lastError });
});

// ══════════════════════════════════════════════════════════════
// GEMINI VEO — Video generation
// ══════════════════════════════════════════════════════════════

app.post('/api/gemini/video', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not set' });
  const { prompt, aspectRatio = '9:16', durationSeconds = 8 } = req.body;
  // Clamp duration to supported values: 4, 6, 8
  const dur = [4, 6, 8].includes(Number(durationSeconds)) ? Number(durationSeconds) : 8;
  // Only 9:16 and 16:9 supported by Veo 3
  const ar = ['9:16', '16:9'].includes(aspectRatio) ? aspectRatio : '9:16';
  // Try Veo models in order — newer first
  const veoModels = [
    'veo-3.1-generate-preview',
    'veo-3.1-lite-generate-preview',
    'veo-3.0-generate-001',
  ];
  let lastError = '';
  for (const model of veoModels) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:predictLongRunning?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: { aspectRatio: ar, durationSeconds: dur },
        }),
      });
      const d = await r.json();
      if (d.error) { lastError = `${model}: ${d.error.message || JSON.stringify(d.error)}`; continue; }
      const opName = d.name;
      if (!opName) { lastError = `${model}: no operation returned`; continue; }
      return res.json({ operationName: opName, model });
    } catch (err: any) {
      lastError = `${model}: ${err.message}`;
    }
  }
  res.status(500).json({ error: lastError || 'All Veo models failed' });
});

app.get('/api/gemini/video/:operationName', async (req: any, res) => {
  const sb = getSupabase();
  const apiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
  if (!apiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not set' });
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/${req.params.operationName}?key=${apiKey}`);
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    if (!d.done) return res.json({ done: false });
    const video = d.response?.generateVideoResponse?.generatedSamples?.[0]?.video;
    if (!video) return res.json({ done: true, error: 'No video generated' });

    // Download video from Google's protected URI and upload to Supabase Storage
    let publicUrl = '';
    if (video.uri) {
      const videoR = await fetch(`${video.uri}&key=${apiKey}`);
      if (!videoR.ok) throw new Error(`Failed to download video: ${videoR.status}`);
      const videoBuffer = Buffer.from(await videoR.arrayBuffer());
      const fileName = `media/${req.userId || 'anon'}/video_${Date.now()}.mp4`;
      if (sb) {
        await sb.storage.createBucket('media', { public: true }).catch(() => {});
        const { error: upErr } = await sb.storage.from('media').upload(fileName, videoBuffer, { contentType: 'video/mp4', upsert: true });
        if (upErr) throw new Error(`Upload failed: ${upErr.message}`);
        const { data: urlData } = sb.storage.from('media').getPublicUrl(fileName);
        publicUrl = urlData.publicUrl;
      }
    } else if (video.bytesBase64Encoded) {
      const videoBuffer = Buffer.from(video.bytesBase64Encoded, 'base64');
      const fileName = `media/${req.userId || 'anon'}/video_${Date.now()}.mp4`;
      if (sb) {
        await sb.storage.createBucket('media', { public: true }).catch(() => {});
        const { error: upErr } = await sb.storage.from('media').upload(fileName, videoBuffer, { contentType: 'video/mp4', upsert: true });
        if (upErr) throw new Error(`Upload failed: ${upErr.message}`);
        const { data: urlData } = sb.storage.from('media').getPublicUrl(fileName);
        publicUrl = urlData.publicUrl;
      }
    }

    if (!publicUrl) throw new Error('Could not create public video URL');
    res.json({ done: true, videoUrl: publicUrl });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// UPLOAD — base64 image to Supabase Storage → public URL
// ══════════════════════════════════════════════════════════════

app.post('/api/upload/image', async (req: any, res) => {
  try {
    const sb = getSupabase();
    if (!sb) return res.status(503).json({ error: 'Supabase not configured' });
    const { base64, contentType = 'image/png' } = req.body;
    if (!base64) return res.status(400).json({ error: 'base64 is required' });

    // Strip data URI prefix if present
    const raw = base64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(raw, 'base64');
    const ext = contentType.includes('jpeg') || contentType.includes('jpg') ? 'jpg' : 'png';
    const fileName = `media/${req.userId || 'anon'}/${Date.now()}.${ext}`;

    // Ensure bucket exists (ignore error if already exists)
    await sb.storage.createBucket('media', { public: true }).catch(() => {});

    const { error: uploadErr } = await sb.storage.from('media').upload(fileName, buffer, {
      contentType,
      upsert: true
    });
    if (uploadErr) throw new Error(uploadErr.message);

    const { data: urlData } = sb.storage.from('media').getPublicUrl(fileName);
    res.json({ url: urlData.publicUrl });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// SHORT LINKS — self-hosted URL shortener (Supabase-backed)
// ══════════════════════════════════════════════════════════════

async function ensureShortLinksTable(sb: any) {
  // Best-effort: try a simple select; if fails, we'll rely on external migration
  try {
    await sb.from('short_links').select('code').limit(1);
  } catch {}
}

function generateShortCode(len = 6): string {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let c = '';
  for (let i = 0; i < len; i++) c += chars[Math.floor(Math.random() * chars.length)];
  return c;
}

app.post('/api/shorten', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { url, business_id } = req.body;
    if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Invalid URL' });
    await ensureShortLinksTable(sb);
    // Reuse existing short link for same URL+user if present
    let existingQuery = sb.from('short_links').select('*').eq('url', url).limit(1);
    if (req.userId) existingQuery = existingQuery.eq('user_id', req.userId);
    const { data: existing } = await existingQuery;
    if (existing && existing[0]) {
      const shortUrl = `${req.protocol}://${req.get('host')}/s/${existing[0].code}`;
      return res.json({ code: existing[0].code, shortUrl });
    }
    // Create new with unique code
    let code = '';
    for (let tries = 0; tries < 5; tries++) {
      code = generateShortCode();
      const { data: existing2 } = await sb.from('short_links').select('code').eq('code', code).maybeSingle();
      if (!existing2) break;
    }
    const row: any = { code, url, clicks: 0 };
    if (req.userId) row.user_id = req.userId;
    if (business_id) row.business_id = business_id;
    const { error } = await sb.from('short_links').insert(row);
    if (error) return res.status(500).json({ error: error.message });
    const shortUrl = `${req.protocol}://${req.get('host')}/s/${code}`;
    res.json({ code, shortUrl });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Public redirect — /s/:code → 302 to original URL
app.get('/s/:code', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).send('DB not configured');
  try {
    const { data } = await sb.from('short_links').select('url, clicks').eq('code', req.params.code).maybeSingle();
    if (!data?.url) return res.status(404).send('Not found');
    // Increment clicks (fire and forget)
    sb.from('short_links').update({ clicks: (data.clicks || 0) + 1 }).eq('code', req.params.code).then(() => {}, () => {});
    res.redirect(302, data.url);
  } catch (err: any) {
    res.status(500).send(err.message);
  }
});

// List user's short links
app.get('/api/shorten', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  let q = sb.from('short_links').select('*').order('created_at', { ascending: false });
  if (req.userId) q = q.eq('user_id', req.userId);
  const { data } = await q;
  res.json(data || []);
});

app.delete('/api/shorten/:code', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  let q = sb.from('short_links').delete().eq('code', req.params.code);
  if (req.userId) q = q.eq('user_id', req.userId);
  const { error } = await q;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════════
// AGENT PRESETS — manageable preset configs for Managed Agents
// ══════════════════════════════════════════════════════════════

app.get('/api/agent-presets', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  let q = sb.from('agent_presets').select('*').order('created_at', { ascending: false });
  if (req.userId) q = q.eq('user_id', req.userId);
  const { data, error } = await q;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

app.post('/api/agent-presets', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const row: any = {};
  const fields = ['name','icon','description','system_prompt','default_task','agent_id'];
  for (const f of fields) if (req.body[f] !== undefined) row[f] = req.body[f];
  if (req.userId) row.user_id = req.userId;
  const { data, error } = await sb.from('agent_presets').insert(row).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.put('/api/agent-presets/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const updates: any = { updated_at: new Date().toISOString() };
  const fields = ['name','icon','description','system_prompt','default_task','agent_id'];
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f];
  let q = sb.from('agent_presets').update(updates).eq('id', req.params.id);
  if (req.userId) q = q.eq('user_id', req.userId);
  const { data, error } = await q.select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.delete('/api/agent-presets/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  let q = sb.from('agent_presets').delete().eq('id', req.params.id);
  if (req.userId) q = q.eq('user_id', req.userId);
  const { error } = await q;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════════
// BYOK — per-user API key management
// ══════════════════════════════════════════════════════════════

// Helper: get a user's API key (falls back to env var)
async function getUserKey(sb: any, userId: string | null, keyName: string): Promise<string | null> {
  if (userId && sb) {
    const { data } = await sb.from('user_api_keys').select('key_value').eq('user_id', userId).eq('key_name', keyName).maybeSingle();
    if (data?.key_value) return data.key_value;
  }
  // Fallback: env var
  if (process.env[keyName]) return process.env[keyName] as string;
  // Fallback 2: grab ANY user's key, only for cron/server calls that have no
  // user. A signed-in user must never run on someone else's keys.
  if (sb && !userId) {
    const { data } = await sb.from('user_api_keys').select('key_value').eq('key_name', keyName).limit(1).maybeSingle();
    if (data?.key_value) return data.key_value;
  }
  return null;
}

// Get all keys for current user (names + masked values)
app.get('/api/admin/keys', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  const sb = getSupabase();
  if (!sb) return res.json({ keys: {} });
  const { data } = await sb.from('user_api_keys').select('key_name, key_value, updated_at').eq('user_id', req.userId);
  const keys: Record<string, { masked: string; updatedAt: string }> = {};
  for (const row of (data || [])) {
    const v = row.key_value;
    keys[row.key_name] = {
      masked: v.length > 8 ? v.slice(0, 4) + '•'.repeat(Math.min(v.length - 8, 20)) + v.slice(-4) : '••••••••',
      updatedAt: row.updated_at,
    };
  }
  res.json({ keys });
});

// Save/update a key
app.put('/api/admin/keys/:keyName', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { value } = req.body;
  if (!value) {
    // Delete key
    await sb.from('user_api_keys').delete().eq('user_id', req.userId).eq('key_name', req.params.keyName);
    return res.json({ ok: true, deleted: true });
  }
  const { error } = await sb.from('user_api_keys').upsert({
    user_id: req.userId,
    key_name: req.params.keyName,
    key_value: value,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id,key_name' });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// Test a key
app.post('/api/admin/test-key', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  const sb = getSupabase();
  const { keyId, value } = req.body;
  // Use provided value, or fetch from DB
  const keyValue = value || (sb ? (await getUserKey(sb, req.userId, keyId)) : null);
  if (!keyValue) return res.json({ ok: false, error: 'ריק' });
  const testers: Record<string, (v: string) => Promise<void>> = {
    ANTHROPIC_API_KEY: async (v) => { const r = await fetch('https://api.anthropic.com/v1/models', { headers: { 'x-api-key': v, 'anthropic-version': '2023-06-01' } }); if (!r.ok) throw new Error(`HTTP ${r.status}`); },
    META_ACCESS_TOKEN: async (v) => { const r = await fetch(`https://graph.facebook.com/v25.0/me?access_token=${v}`); if (!r.ok) throw new Error(`HTTP ${r.status}`); },
    GEMINI_API_KEY: async (v) => { const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${v}`); if (!r.ok) throw new Error(`HTTP ${r.status}`); },
  };
  const tester = testers[keyId];
  if (!tester) return res.json({ ok: true });
  try { await tester(keyValue); res.json({ ok: true }); }
  catch (err: any) { res.json({ ok: false, error: err.message }); }
});

// ══════════════════════════════════════════════════════════════
// FACEBOOK METRICS — workaround without pages_read_engagement
// ══════════════════════════════════════════════════════════════

app.get('/api/fb-metrics/:pageId', async (req, res) => {
  try {
    const { pageId } = req.params;
    const accessToken = req.query.token as string;
    if (!accessToken) return res.status(400).json({ error: 'Missing token param' });

    const gf = (path: string) =>
      fetch(`https://graph.facebook.com/v25.0/${path}&access_token=${accessToken}`).then(r => r.json());

    // 1) Page info — works without pages_read_engagement
    const pageInfo = await gf(`${pageId}?fields=name,fan_count,followers_count,new_like_count,talking_about_count,were_here_count`);

    // 2) Published posts — basic fields work with pages_manage_posts
    let postsData: any = { data: [] };
    try {
      postsData = await gf(`${pageId}/published_posts?fields=id,message,created_time&limit=50`);
      if (postsData.error) postsData = { data: [] };
    } catch (_) {}

    // 2b) Try to get extra fields (full_picture etc) — may fail, that's ok
    let extraFields: Record<string,any> = {};
    try {
      const extraData = await gf(`${pageId}/published_posts?fields=id,full_picture,status_type&limit=50`);
      if (!extraData.error && extraData.data) {
        for (const p of extraData.data) extraFields[p.id] = { full_picture: p.full_picture, status_type: p.status_type };
      }
    } catch (_) {}

    // 3) Try engagement (might fail — graceful fallback)
    let engagementAvailable = false;
    let postsWithEngagement: any[] = [];
    try {
      const engData = await gf(`${pageId}/published_posts?fields=id,message,created_time,likes.summary(true),comments.summary(true),shares&limit=50`);
      if (!engData.error && engData.data) {
        engagementAvailable = true;
        postsWithEngagement = engData.data.map((p: any) => ({
          id: p.id,
          message: (p.message || '').substring(0, 120),
          created_time: p.created_time,
          full_picture: extraFields[p.id]?.full_picture || null,
          status_type: extraFields[p.id]?.status_type || null,
          permalink_url: `https://facebook.com/${p.id}`,
          likes: p.likes?.summary?.total_count || 0,
          comments: p.comments?.summary?.total_count || 0,
          shares: p.shares?.count || 0,
        }));
      }
    } catch (_) { /* engagement not available */ }

    // 4) Build response
    const posts = engagementAvailable ? postsWithEngagement : (postsData.data || []).map((p: any) => ({
      id: p.id,
      message: (p.message || '').substring(0, 120),
      created_time: p.created_time,
      full_picture: extraFields[p.id]?.full_picture || null,
      status_type: extraFields[p.id]?.status_type || null,
      permalink_url: `https://facebook.com/${p.id}`,
      likes: null,
      comments: null,
      shares: null,
    }));

    res.json({
      page: {
        id: pageInfo.id,
        name: pageInfo.name,
        fans: pageInfo.fan_count || 0,
        followers: pageInfo.followers_count || 0,
        talking_about: pageInfo.talking_about_count || 0,
      },
      posts,
      engagementAvailable,
      totalPosts: posts.length,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// CRON — Daily metrics collection (called by Vercel Cron)
// ══════════════════════════════════════════════════════════════

// How many people actually saw each recent post, Facebook and Instagram.
// Needs insights permissions on the tokens; what Meta refuses is reported as is.
async function collectReach(sb: any, businesses: any[], today: string) {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const out: Record<string, any> = {};
  await Promise.all(businesses.map(async (biz: any) => {
    const token = biz.social?.facebook?.tokens?.META_ACCESS_TOKEN;
    const r: any = { facebook: 0, instagram: 0, fb_posts: 0, ig_posts: 0, ig_likes: 0, errors: [] as string[] };
    out[biz.name] = r;
    if (!token) { r.errors.push('no token'); return; }
    const { data: posts } = await sb.from('content_posts').select('fb_post_id, content, performance')
      .eq('business_name', biz.name).gte('published_at', since).order('published_at', { ascending: false }).limit(12);
    const get = async (path: string) => {
      const res = await fetch(`https://graph.facebook.com/v25.0/${path}${path.includes('?') ? '&' : '?'}access_token=${token}`, { signal: AbortSignal.timeout(12_000) });
      return await res.json() as any;
    };
    const note = (m: string) => { if (!r.errors.includes(m) && r.errors.length < 4) r.errors.push(m); };
    // Which Meta app publishes for this page (name and id only, never the token):
    // while that app is in development mode its posts are hidden from the public.
    try {
      const t = await get(`debug_token?input_token=${encodeURIComponent(token)}`);
      if (t.data) r.app = { id: t.data.app_id, name: t.data.application };
    } catch { /* informational only */ }
    for (const p of posts || []) {
      try {
        if (p.fb_post_id) {
          let d = await get(`${p.fb_post_id}/insights?metric=post_total_media_view_unique`);
          if (d.error) d = await get(`${p.fb_post_id}/insights?metric=post_impressions_unique`);
          const v = d.data?.[0]?.values?.[0]?.value;
          if (d.error) note(`facebook: ${d.error.message}`);
          else if (typeof v === 'number') {
            r.facebook += v; r.fb_posts++;
            await sb.from('post_metrics').update({ reach: v }).eq('post_id', p.fb_post_id).eq('date', today);
          }
        }
        const ig = p.performance?.ig_post_id;
        if (ig) {
          const m = await get(`${ig}?fields=like_count,comments_count,permalink`);
          const d = await get(`${ig}/insights?metric=reach`);
          if (m.error) note(`instagram: ${m.error.message}`);
          if (d.error) note(`instagram insights: ${d.error.message}`);
          const v = d.data?.[0]?.values?.[0]?.value;
          if (!m.error) {
            r.ig_posts++; r.ig_likes += m.like_count || 0;
            if (typeof v === 'number') r.instagram += v;
            await sb.from('post_metrics').upsert({ post_id: String(ig), business_name: biz.name, date: today, likes: m.like_count ?? null,
              comments: m.comments_count ?? null, reach: typeof v === 'number' ? v : null, permalink_url: m.permalink || null,
              message: (p.content || '').slice(0, 200), source: 'instagram' }, { onConflict: 'post_id,date' });
          }
        }
      } catch (e: any) { note(e.message); }
    }
  }));
  return out;
}

// One-off, approved by the owner on 27.12.2026: hide (never delete) every Facebook post
// this dashboard published before that day, because many carry outdated prices and offers.
// The -test route hides a single post, so the result can be checked before the rest.
// Undo: POST timeline_visibility=normal to the same post ids (is_hidden is refused for the page's own posts); each post keeps performance.fb_hidden_at.
const hideOldPosts = (max: number) => async (_req: any, res: any) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: businesses } = await sb.from('businesses').select('name, social');
    const tokens = new Map((businesses || []).map((b: any) => [b.name, b.social?.facebook?.tokens || {}]));
    const { data: rows, error } = await sb.from('content_posts').select('id, business_name, fb_post_id, performance')
      .eq('status', 'published').not('fb_post_id', 'is', null).lt('published_at', '2026-12-26T22:00:00Z')
      .order('published_at', { ascending: false }).limit(500);
    if (error) throw error;
    const todo = (rows || []).filter((p: any) => !p.performance?.fb_hidden_at && !p.performance?.fb_show_requested).slice(0, max);
    const out: any = { hidden: 0, failed: 0, ids: [], errors: {} as Record<string, number> };
    const started = Date.now();
    const one = async (p: any) => {
      if (Date.now() - started > 240_000) return;
      const t: any = tokens.get(p.business_name) || {};
      const id = String(p.fb_post_id).includes('_') ? p.fb_post_id : `${t.META_PAGE_ID}_${p.fb_post_id}`;
      const url = `https://graph.facebook.com/v25.0/${id}`;
      const send = async (body: Record<string, string>) => (await (await fetch(url, {
        method: 'POST', body: new URLSearchParams({ ...body, access_token: t.META_ACCESS_TOKEN || '' }), signal: AbortSignal.timeout(20_000),
      })).json()) as any;
      let msg = '';
      try {
        let hidden = false;
        for (const body of [{ is_hidden: 'true' }, { timeline_visibility: 'hidden' }] as Record<string, string>[]) {
          const d = await send(body);
          if (d.error) { msg = d.error.message; continue; }
          const check: any = await (await fetch(`${url}?fields=is_hidden,timeline_visibility&access_token=${encodeURIComponent(t.META_ACCESS_TOKEN || '')}`, { signal: AbortSignal.timeout(20_000) })).json();
          if (check.is_hidden === true) { hidden = true; break; }
          msg = check.error?.message || `accepted but is_hidden=${check.is_hidden}, timeline_visibility=${check.timeline_visibility}`;
        }
        if (hidden) {
          await sb.from('content_posts').update({ performance: { ...(p.performance || {}), fb_hidden_at: new Date().toISOString() } }).eq('id', p.id);
          out.hidden++; if (out.ids.length < 5) out.ids.push(id);
          return;
        }
      } catch (e: any) { msg = e.message; }
      out.failed++; out.errors[msg.slice(0, 160)] = (out.errors[msg.slice(0, 160)] || 0) + 1;
    };
    for (let i = 0; i < todo.length; i += 5) await Promise.all(todo.slice(i, i + 5).map(one));
    res.json({ ...out, considered: todo.length });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
};
// Puts back on the page only the hidden posts the owner asked for (performance.fb_show_requested).
app.get('/api/cron/show-posts', async (_req: any, res: any) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: rows, error } = await sb.from('content_posts').select('id, business_name, fb_post_id, performance')
      .eq('performance->>fb_show_requested', 'true').not('performance->>fb_hidden_at', 'is', null).limit(20);
    if (error) throw error;
    const { data: businesses } = await sb.from('businesses').select('name, social');
    const out: any[] = [];
    for (const p of rows || []) {
      const t: any = businesses?.find((b: any) => b.name === p.business_name)?.social?.facebook?.tokens || {};
      const id = String(p.fb_post_id).includes('_') ? p.fb_post_id : `${t.META_PAGE_ID}_${p.fb_post_id}`;
      const url = `https://graph.facebook.com/v25.0/${id}`;
      try {
        let shown = false; const tries: string[] = [];
        for (const v of ['normal', 'visible', 'forced_allow']) {
          const d: any = await (await fetch(url, { method: 'POST', body: new URLSearchParams({ timeline_visibility: v, access_token: t.META_ACCESS_TOKEN || '' }), signal: AbortSignal.timeout(20_000) })).json();
          const check: any = await (await fetch(`${url}?fields=is_hidden,timeline_visibility&access_token=${encodeURIComponent(t.META_ACCESS_TOKEN || '')}`, { signal: AbortSignal.timeout(20_000) })).json();
          tries.push(`${v}: ${d.error?.message || 'accepted'}; now ${check.timeline_visibility}, hidden=${check.is_hidden}`);
          if (check.is_hidden === false) { shown = true; break; }
        }
        if (shown) {
          const { fb_hidden_at: _gone, ...rest } = p.performance as any;
          await sb.from('content_posts').update({ performance: rest }).eq('id', p.id);
        }
        out.push({ id, shown, tries });
      } catch (e: any) { out.push({ id, shown: false, error: 'request failed' }); }
    }
    res.json({ posts: out });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Read only: what each business is connected to on Meta and who published its recent
// posts. Returns names, ids, permissions and expiry; never a token.
app.get('/api/cron/fb-audit', async (_req: any, res: any) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: businesses } = await sb.from('businesses').select('name, social');
    const out: any = { dashboard_login_app: null, businesses: {} };
    const day = (s: any) => (s ? new Date(s * 1000).toISOString().slice(0, 10) : 'never');
    const loginApp = (process.env.FB_APP_ID || '').trim();
    out.dashboard_login_app = { id: loginApp || 'not set' };
    for (const b of businesses || []) {
      const r: any = out.businesses[b.name] = {};
      const t = b.social?.facebook?.tokens || {};
      const ig = b.social?.instagram?.tokens || {};
      r.saved = { facebook: Object.keys(t), instagram: Object.keys(ig), same_token: t.META_ACCESS_TOKEN === ig.META_ACCESS_TOKEN };
      const token = t.META_ACCESS_TOKEN;
      if (!token) { r.connected = false; continue; }
      const get = async (path: string, tok = token) => {
        try {
          const d: any = await (await fetch(`https://graph.facebook.com/v25.0/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(tok)}`, { signal: AbortSignal.timeout(20_000) })).json();
          return d.error ? { error: String(d.error.message).slice(0, 140) } : d;
        } catch { return { error: 'request failed' }; }
      };
      const dbg = (await get(`debug_token?input_token=${encodeURIComponent(token)}`)).data || {};
      r.token = { app: dbg.application, app_id: dbg.app_id, type: dbg.type, valid: dbg.is_valid, expires: day(dbg.expires_at), data_access_expires: day(dbg.data_access_expires_at), scopes: dbg.scopes };
      const pg = await get(`${t.META_PAGE_ID}?fields=name,username,is_published,category,fan_count,instagram_business_account{username,media_count,followers_count}`);
      r.page = pg;
      if (loginApp && !out.dashboard_login_app.name) out.dashboard_login_app = { id: loginApp, ...(await get(`${loginApp}?fields=name`)) };
      const by: any = {};
      let path = `${t.META_PAGE_ID}/published_posts?fields=created_time,application,is_hidden,status_type&limit=50`;
      const posts = await get(path);
      if (posts.error) r.posts_error = posts.error;
      for (const p of posts.data || []) {
        const k = `${p.application?.name || 'no app shown'}${p.is_hidden ? ' (hidden)' : ''}`;
        const d = String(p.created_time).slice(0, 10);
        const o = by[k] ||= { n: 0, first: d, last: d };
        o.n++; if (d < o.first) o.first = d; if (d > o.last) o.last = d;
      }
      r.publishers = by;
      r.subscribed_apps = ((await get(`${t.META_PAGE_ID}/subscribed_apps`)).data || []).map((x: any) => x.name);
      const sch = await get(`${t.META_PAGE_ID}/scheduled_posts?fields=scheduled_publish_time&limit=25`);
      r.scheduled_on_facebook = sch.error || (sch.data || []).length;
    }
    res.json(out);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Read only: which Meta app published each dashboard post (name and id, never tokens),
// so we know which posts become public when an app is switched to Live.
app.get('/api/cron/post-apps', async (_req: any, res: any) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: businesses } = await sb.from('businesses').select('name, social');
    const tokens = new Map((businesses || []).map((b: any) => [b.name, b.social?.facebook?.tokens || {}]));
    const { data: rows, error } = await sb.from('content_posts').select('business_name, fb_post_id, published_at')
      .eq('status', 'published').not('fb_post_id', 'is', null).order('published_at').limit(500);
    if (error) throw error;
    const out: Record<string, any> = {};
    const one = async (p: any) => {
      const t: any = tokens.get(p.business_name) || {};
      const id = String(p.fb_post_id).includes('_') ? p.fb_post_id : `${t.META_PAGE_ID}_${p.fb_post_id}`;
      let key = '';
      try {
        const d: any = await (await fetch(`https://graph.facebook.com/v25.0/${id}?fields=application,is_hidden&access_token=${encodeURIComponent(t.META_ACCESS_TOKEN || '')}`, { signal: AbortSignal.timeout(20_000) })).json();
        key = d.error ? `error: ${String(d.error.message).replace(/\d{6,}[_\d]*/g, '#').slice(0, 120)}` : `${d.application?.name || 'no app'} ${d.application?.id || ''} hidden=${d.is_hidden}`;
      } catch { key = 'fetch failed'; }
      key = `${p.business_name} | ${key}`;
      const day = String(p.published_at).slice(0, 10);
      const o = out[key] ||= { n: 0, first: day, last: day };
      o.n++; if (day < o.first) o.first = day; if (day > o.last) o.last = day;
    };
    for (let i = 0; i < (rows || []).length; i += 10) await Promise.all(rows!.slice(i, i + 10).map(one));
    res.json(out);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.get('/api/cron/hide-old-posts-test', hideOldPosts(1));
app.get('/api/cron/hide-old-posts', hideOldPosts(500));

app.get('/api/cron/metrics', async (req: any, res) => {
  // Optional auth: Vercel cron sends Authorization header
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    // Get all businesses with FB tokens
    const { data: businesses } = await sb.from('businesses').select('id, name, social');
    if (!businesses?.length) return res.json({ message: 'No businesses', saved: 0 });

    const today = new Date().toISOString().split('T')[0];
    let saved = 0;

    const errors: string[] = [];
    for (const biz of businesses) {
      const pageId = biz.social?.facebook?.tokens?.META_PAGE_ID;
      const accessToken = biz.social?.facebook?.tokens?.META_ACCESS_TOKEN;
      if (!pageId || !accessToken) { errors.push(`${biz.name}: no FB tokens`); continue; }

      try {
        // Try with engagement fields first
        let r = await fetch(
          `https://graph.facebook.com/v25.0/${pageId}/published_posts?fields=id,message,created_time,full_picture,permalink_url,likes.summary(true),comments.summary(true),shares&limit=50&access_token=${accessToken}`
        );
        let d = await r.json();
        // Fallback: without engagement fields
        if (d.error) {
          errors.push(`${biz.name} engagement: ${d.error.message}`);
          r = await fetch(
            `https://graph.facebook.com/v25.0/${pageId}/published_posts?fields=id,message,created_time,full_picture,permalink_url&limit=50&access_token=${accessToken}`
          );
          d = await r.json();
        }
        if (d.error || !d.data) { errors.push(`${biz.name}: ${d.error?.message || 'no data'}`); continue; }

        for (const p of d.data) {
          const row = {
            post_id: p.id,
            business_name: biz.name,
            date: today,
            likes: p.likes?.summary?.total_count ?? null,
            comments: p.comments?.summary?.total_count ?? null,
            shares: p.shares?.count ?? null,
            permalink_url: p.permalink_url || `https://facebook.com/${p.id}`,
            full_picture: p.full_picture || null,
            message: (p.message || '').substring(0, 200),
            source: 'facebook',
          };
          await sb.from('post_metrics').upsert(row, { onConflict: 'post_id,date' });
          saved++;
        }
      } catch (e: any) { errors.push(`${biz.name}: ${e.message}`); }
    }

    const reach = await collectReach(sb, businesses, today).catch((e: any) => ({ error: e?.message || 'failed' }));
    await sb.from('seo_log').upsert({ day: today, business: 'both', kind: 'note', key: 'post-reach', data: reach, updated_at: new Date().toISOString() },
      { onConflict: 'day,business,kind,key' }).then(() => {}, () => {});

    res.json({ message: `Metrics collected for ${today}`, saved, reach, errors: errors.length ? errors : undefined });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// CONTENT CALENDAR — Generate monthly content plans
// ══════════════════════════════════════════════════════════════

// Israeli holidays + cultural events by month (Gregorian dates — approx for 2025-2026)

const ISRAELI_EVENTS: Record<number, { date: string; name: string; vibe: string }[]> = {
  1: [
    { date: '01-01', name: 'ראש השנה האזרחית', vibe: 'התחלה חדשה, סיכום, החלטות' },
    { date: '01-15', name: 'ט"ו בשבט (בערך)', vibe: 'טבע, צמיחה, ירוק' },
  ],
  2: [
    { date: '02-14', name: 'ולנטיינס', vibe: 'אהבה, זוגות, מתנות' },
  ],
  3: [
    { date: '03-08', name: 'יום האישה הבינלאומי', vibe: 'חיזוק נשים, העצמה' },
    { date: '03-20', name: 'פורים (משתנה)', vibe: 'מסיבה, תחפושות, כיף משפחתי' },
  ],
  4: [
    { date: '04-14', name: 'פסח (משתנה)', vibe: 'משפחה, חופש, מסורת, חוצות' },
    { date: '04-22', name: 'יום השואה (משתנה)', vibe: 'זיכרון, רצינות' },
    { date: '04-30', name: 'יום הזיכרון + יום העצמאות (משתנה)', vibe: 'גאווה לאומית, חגיגה' },
  ],
  5: [
    { date: '05-01', name: 'חג העצמאות (לעיתים)', vibe: 'מסיבה לאומית, קולנוע ציבורי, חוצות' },
    { date: '05-10', name: 'ל"ג בעומר (משתנה)', vibe: 'מדורות, חוץ, קבוצות' },
    { date: '05-25', name: 'שבועות (משתנה)', vibe: 'מסורת, מוצרי חלב, משפחה' },
  ],
  6: [
    { date: '06-01', name: 'תחילת עונת החתונות', vibe: 'חתונות, אירועים, קיץ' },
    { date: '06-20', name: 'סוף שנה"ל — חופש גדול מתחיל', vibe: 'ילדים חופשיים, מחפשים פעילות' },
  ],
  7: [
    { date: '07-01', name: 'חופש גדול בעיצומו', vibe: 'פעילות משפחתית, חוץ, מים' },
  ],
  8: [
    { date: '08-15', name: 'ט"ו באב (משתנה)', vibe: 'אהבה, זוגות, חתונות' },
    { date: '08-30', name: 'ערב חזרה ללימודים', vibe: 'סיום חופש, מסיבות סיום' },
  ],
  9: [
    { date: '09-01', name: 'חזרה ללימודים', vibe: 'שגרה, חזרה למסגרת' },
    { date: '09-20', name: 'ראש השנה העברי (משתנה)', vibe: 'התחלות, משפחה, תפילות' },
    { date: '09-30', name: 'יום כיפור (משתנה)', vibe: 'רצינות, מחשבה, צום' },
  ],
  10: [
    { date: '10-05', name: 'סוכות (משתנה)', vibe: 'חוץ, משפחה, מסורת, שמחה' },
    { date: '10-13', name: 'שמחת תורה (משתנה)', vibe: 'ריקודים, שמחה' },
    { date: '10-31', name: 'ליל כל הקדושים', vibe: 'תחפושות, ילדים, כיף' },
  ],
  11: [
    { date: '11-11', name: 'יום הרווקים / Black Friday', vibe: 'דילים, הזדמנויות, קניות' },
    { date: '11-27', name: 'Black Friday', vibe: 'מכירות, דילים, הרצה' },
  ],
  12: [
    { date: '12-15', name: 'חנוכה (משתנה)', vibe: 'אור, נרות, משפחה, סופגניות' },
    { date: '12-25', name: 'כריסמס', vibe: 'חגיגה כללית, אווירה חורפית' },
    { date: '12-31', name: 'סילבסטר', vibe: 'מסיבה, סיכום שנה, התחלות' },
  ],
};

// Fetch Israel trending topics (unofficial — scrapes Google Trends RSS)
async function fetchIsraelTrends(): Promise<string[]> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const r = await fetch('https://trends.google.com/trending/rss?geo=IL', {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 MarketingBot/1.0' },
    });
    clearTimeout(timer);
    if (!r.ok) return [];
    const xml = await r.text();
    // Parse <title> entries inside <item>
    const titles: string[] = [];
    const itemRegex = /<item>[\s\S]*?<title><!\[CDATA\[(.*?)\]\]><\/title>/g;
    let match;
    while ((match = itemRegex.exec(xml)) && titles.length < 10) {
      const t = match[1].trim();
      if (t) titles.push(t);
    }
    return titles;
  } catch { return []; }
}

// The weekly organic run writes what people really search for to seo_log
// (kind=note, key=keyword-bank, data={groups, core}). The planner uses the newest
// one, so posts follow the same demand data as the sites.
async function loadKeywordBank(sb: any, biz: any): Promise<{ bank: KeywordGroup[]; core?: string[] }> {
  const slug = /קולנוע/.test(biz?.name || '') ? 'cinema' : /חידונ/.test(biz?.name || '') ? 'quiz' : '';
  if (slug) {
    try {
      const { data } = await sb.from('seo_log').select('data').eq('kind', 'note').eq('key', 'keyword-bank')
        .eq('business', slug).order('day', { ascending: false }).limit(1).maybeSingle();
      const bank = parseKeywordGroups(data?.data?.groups);
      if (bank.length) return { bank, core: (data.data.core || []).filter((t: any) => typeof t === 'string').slice(0, 8) };
    } catch { /* fall back to the built-in bank */ }
  }
  // No stored bank: take the core terms from the Search Console rows the daily
  // run writes, so the plan follows current demand without another job.
  const bank = keywordBankFor(biz);
  if (slug) {
    try {
      const since = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
      const { data } = await sb.from('seo_log').select('key, data').eq('kind', 'keyword')
        .eq('business', slug).gte('day', since).limit(1000);
      const core = demandCore(bank, (data || []).map((r: any) => ({ key: r.key, impressions: Number(r.data?.impressions) || 0 })));
      if (core.length) return { bank, core };
    } catch { /* built-in core terms */ }
  }
  return { bank };
}

// What the weekly analysis of this business's own posts concluded.
function learningsBrief(biz: any): string {
  const t = String(biz?.business_profile?.learnings || '').trim();
  return t ? `\n\n🧠 מסקנות מניתוח הפוסטים הקודמים של העסק (הכוונה לסגנון ולנושאים; אינן מקור לעובדות, מחירים או המלצות):\n${t.slice(0, 2500)}` : '';
}

// Posts that got the most reactions, so the planner leans towards what worked.
async function topPostsBrief(sb: any, bizName: string): Promise<string> {
  try {
    const since = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const { data } = await sb.from('post_metrics').select('post_id, message, likes, comments, shares')
      .eq('business_name', bizName).gte('date', since).gt('likes', 0).order('likes', { ascending: false }).limit(60);
    const seen = new Set<string>();
    const top = (data || []).filter((m: any) => m.message && !seen.has(m.post_id) && seen.add(m.post_id)).slice(0, 5);
    if (!top.length) return '';
    return `\n\n📈 הפוסטים שקיבלו הכי הרבה תגובות (למד מהסגנון והנושא, אל תעתיק):\n` + top.map((m: any) =>
      `- ${m.likes} לייקים, ${m.comments || 0} תגובות: ${String(m.message).replace(/\s+/g, ' ').slice(0, 140)}`).join('\n');
  } catch { return ''; }
}

app.post('/api/calendars/generate', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { business_id, year, month, posts_count = 10 } = req.body;
    if (!business_id) return res.status(400).json({ error: 'business_id required' });

    // Get business
    const { data: biz, error: bizErr } = await sb.from('businesses').select('*').eq('id', business_id).single();
    if (bizErr || !biz) return res.status(404).json({ error: 'Business not found' });
    if (!(await ownsBusiness(sb, req.userId, business_id, req.assignedIds))) return res.status(403).json({ error: 'Not your business' });

    // Get Claude + Gemini keys (Gemini is the fallback if Claude billing is out)
    let _kq: any = sb.from('user_api_keys').select('key_name, key_value').limit(20);
    if (req.userId) _kq = _kq.eq('user_id', req.userId);
    const { data: keys } = await _kq;
    const keyMap: Record<string, string> = {};
    for (const k of (keys || [])) keyMap[k.key_name] = k.key_value;
    const claudeKey = keyMap.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    const geminiKey = keyMap.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '';
    if (!claudeKey && !geminiKey) return res.status(503).json({ error: 'No LLM key (ANTHROPIC_API_KEY or GEMINI_API_KEY)' });

    const targetYear = year || new Date().getFullYear();
    const targetMonth = month || (new Date().getMonth() + 1); // 1-12

    // Get recent posts for this business (to avoid repetition)
    const { data: recentPosts } = await sb
      .from('content_posts')
      .select('content, created_at')
      .eq('business_name', biz.name)
      .order('created_at', { ascending: false })
      .limit(20);

    // Get events for the month. The hardcoded table keeps only the civil dates
    // (New Year, Valentine's, Women's Day, Halloween); every Hebrew-calendar
    // entry in it was an approximation marked "(משתנה)"/"(בערך)" and is dropped
    // in favour of the exact computed dates below.
    const events = (ISRAELI_EVENTS[targetMonth] || [])
      .filter(e => !/משתנה|בערך/.test(e.name));

    // Exact Hebrew-calendar brief for the slots this calendar will actually fill.
    const todayISO = new Date().toISOString().slice(0, 10);
    const windowFrom = `${targetYear}-${String(targetMonth).padStart(2, '0')}-01`;
    const windowTo = new Date(Date.UTC(targetYear, targetMonth, 0)).toISOString().slice(0, 10);
    const daysInMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
    const calendarBrief = hebrewCalendarBrief(
      todayISO,
      windowFrom > todayISO ? windowFrom : todayISO,
      windowTo,
    ) + hebrewAnchorsBrief(windowFrom > todayISO ? windowFrom : todayISO, windowTo);
    const { bank: keywordBank, core: keywordCore } = await loadKeywordBank(sb, biz);
    const keywordBrief = keywordBankBrief(keywordBank, keywordCore) + await topPostsBrief(sb, biz.name) + learningsBrief(biz);

    // Build prompt
    const viContext = biz.visual_identity ? `\nזהות ויזואלית: ${biz.visual_identity.slice(0, 500)}` : '';
    const toneContext = biz.tone ? `\nטון: ${biz.tone}` : '';
    const audienceContext = biz.target_audience ? `\nקהל יעד: ${biz.target_audience}` : '';
    const scanAnalysis = biz.scan_result && Object.keys(biz.scan_result).length > 0
      ? `\nתובנות ממותג: ${JSON.stringify(biz.scan_result).slice(0, 800)}`
      : '';
    // Knowledge Base — business documents (mentions prices, services, FAQs, etc.)
    // Cap at 5k chars — larger KB caused Claude to hit token limit before finishing JSON
    const kbContent = await getBizKnowledgeBase(sb, business_id, 14_000);
    const kbContext = kbContent ? `\n\n📚 ידע על העסק (מסמכים שהועלו — השתמש בפרטים קונקרטיים מתוכם!):${kbContent}` : '';
    const recentTitles = recentPosts?.length
      ? recentPosts.slice(0, 20).map(p => `- ${(p.content || '').replace(/\s+/g, ' ').slice(0, 150)}`).join('\n')
      : '(אין היסטוריה)';
    const eventsText = events.length
      ? events.map(e => `- ${e.date}: ${e.name} (${e.vibe})`).join('\n')
      : '(אין אירועים מיוחדים)';

    // Fetch Israel trending topics for timely content
    const trends = await fetchIsraelTrends();
    const trendsText = trends.length
      ? '\n\n🔥 טרנדים חמים בישראל היום (שקול לשלב פוסט אחד שמתייחס באופן יצירתי לאחד מהם, אם רלוונטי לעסק):\n' + trends.slice(0, 8).map(t => `- ${t}`).join('\n')
      : '';

    const prompt = `החזר JSON בלבד. אין טקסט לפני או אחרי. אין markdown. אין הסברים. התחל מיד עם { וסיים עם }.

אתה מתכנן תוכן לעסק "${biz.name}". תאריך עברי: ${targetMonth}/${targetYear}.

פרטי העסק:
- שם: ${biz.name}
- תיאור: ${biz.description || 'N/A'}
- אתר: ${biz.url || 'N/A'}${toneContext}${audienceContext}${viContext}${scanAnalysis}${kbContext}

פוסטים אחרונים (אל תחזור על אותו נושא!):
${recentTitles}

${calendarBrief}
${keywordBrief}

אירועים לועזיים בחודש ${targetMonth}:
${eventsText}${trendsText}

צור לוח תוכן חודשי עם ${posts_count} פוסטים מגוונים. כלול סוגים שונים:
- 📢 הצגת שירות/מוצר (לא יותר מ-2)
- 📚 תוכן חינוכי/טיפים
- 💬 עדויות או סיפורים
- 🎬 אחורי הקלעים
- ❓ שאלה לקהילה / אינטראקציה
- 🎉 קישור לאירוע/חג אם רלוונטי
- 💡 תובנה/מחשבה
- 🌟 הישג/מעמד חדש

🔀 חובה — גיוון לפי שירות וקהל יעד (הכי חשוב!):
לעסק הזה יש מנעד שירותים וקהלים שונים (ראה את בסיס הידע ואת קהל היעד למעלה).
- כל פוסט חייב להתמקד ב-**שירות אחר או קהל יעד אחר**. אל תחזור על אותו שירות פעמיים ברצף.
- עבור על כל השירותים/הקהלים שמופיעים בבסיס הידע ופרוס אותם על פני החודש — כולל שירותים נישתיים ופחות מוכרים, לא רק ה"דגל".
- אם יש מסלולי שירות שונים עם מחירים שונים — הקדש פוסטים נפרדים לכל מסלול, ואל תערבב ביניהם באותו פוסט.
- שדה "service" של כל פוסט חייב לציין במדויק באיזה שירות/קהל הוא עוסק.
- ❌ אסור: 8 פוסטים שכולם על אותו שירות בניסוח אחר.
- ✅ נדרש: כל פוסט פותח חלון לפינה אחרת של העסק.

🎯 דיוק עובדתי — קריטי:
- כל מחיר, מידה, שם מוצר ותנאי חייבים להילקח **מילה במילה** מבסיס הידע. אל תמציא ואל תערבב פרטים בין שירותים שונים.
- אם בסיס הידע כולל רשימת "איסורים" — ציית לה בדייקנות.

לכל פוסט בחר media_type בהתאם לנושא:
- "video" — לכ-20-30% מהפוסטים, במיוחד ל: אחורי הקלעים, תהליך, דמו, אירועים חיים, תנועה/אקשן. סרטונים קצרים 8 שניות, אנכיים.
- "image" — ברירת מחדל, לתוכן סטטי (ציטוטים, הצגה, עדויות, חגים, טיפים ויזואליים).

⚠️ חשוב מאוד — visual_concept חייב להיות **סצנה קונקרטית של ${biz.name}** עם אנשים/אובייקטים אמיתיים!
- ❌ לא: "סמל שאלה עם כדורים מחוברים", "אייקונים מופשטים", "רקע גיאומטרי", "גרפיקה מטאפורית"
- ✅ כן: "מנחה חידון מחזיק מיקרופון מול קהל של 50 אנשים בבימה מוארת", "מסך גדול עם שאלות חידון, קבוצות שחקנים מקפיצים ידיים", "עובדים יושבים סביב שולחן לונג עם טאבלטים, צוחקים על תשובה"
- כל visual_concept חייב להזכיר: מי (אנשים אמיתיים), איפה (מקום מזוהה), מה עושים (פעולה קונקרטית), תאורה/mood.

החזר JSON בלבד, ללא שום טקסט לפני או אחרי. כל שדה — קצר וענייני (מקסימום 120 תווים לשדה):
{"posts":[{"day":1,"theme":"נושא קצר","service":"השירות/קהל היעד הספציפי של הפוסט","landing_path":"/ServicePage או ריק","keywords":["ביטוי חיפוש 1","ביטוי חיפוש 2"],"type":"תוכן חינוכי","media_type":"image","caption_short":"משפט פתיחה","hook":"הוק","visual_concept":"סצנה קונקרטית: מי, איפה, מה עושים"}, ...]}

חוקים: day — מספר יום בחודש (1-${daysInMonth}), פרוס על פני כל החודש כולל סופו (גם השבוע האחרון), מרווחים הגיוניים. ${keywordBank.length ? 'keywords — 2-3 ביטויים מהבנק של אותו שירות בלבד. ' : ''}אין שדות נוספים.`;

    // Force Claude to return structured JSON via tool_use — no string parsing needed
    const calendarSchema = {
      type: 'object',
      properties: {
        posts: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              day: { type: 'integer', minimum: 1, maximum: 31, description: `יום בחודש (1-${daysInMonth}) — לפרוס על כל החודש כולל סופו` },
              keywords: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 60 }, description: '2-3 ביטויי חיפוש מבנק המילים, מאותו שירות של הפוסט בלבד' },
              theme: { type: 'string', maxLength: 120, description: 'נושא קצר של הפוסט' },
              service: { type: 'string', maxLength: 120, description: 'השירות או קהל היעד הספציפי שהפוסט עוסק בו — חייב להיות שונה בין פוסטים' },
              landing_path: { type: 'string', maxLength: 60, description: 'נתיב יחסי לעמוד הנחיתה המתאים באתר, אם קיים ברשימת עמודי הנחיתה בבסיס הידע (לדוגמה /EquipmentRental). אם אין התאמה — השאר ריק' },
              type: { type: 'string', maxLength: 120, description: 'סוג הפוסט (תוכן חינוכי, עדות, אירוע וכו)' },
              media_type: { type: 'string', enum: ['image', 'video'], description: 'image לרוב, video ל-20-30% מהפוסטים' },
              caption_short: { type: 'string', maxLength: 200, description: 'משפט פתיחה או כותרת' },
              hook: { type: 'string', maxLength: 150, description: 'הוק — שורה שמושכת תשומת לב' },
              visual_concept: { type: 'string', maxLength: 300, description: 'סצנה קונקרטית: מי, איפה, מה עושים, תאורה' },
            },
            required: ['day', 'theme', 'service', 'type', 'media_type', 'caption_short', 'hook', 'visual_concept'],
          },
        },
      },
      required: ['posts'],
    };

    console.log(`[calendar] prompt length: ${prompt.length} chars`);
    let calendar: any;
    try {
      calendar = await callTextForJson(prompt, calendarSchema, claudeKey || null, geminiKey || null, 16000);
      console.log(`[calendar] got ${calendar?.posts?.length || 0} posts via tool_use`);
    } catch (firstErr: any) {
      // Retry with stripped-down prompt (no KB, no trends, no events)
      console.log(`[calendar] first attempt failed: ${firstErr.message}, retrying with simpler prompt`);
      const simplePrompt = `צור ${posts_count} פוסטים מגוונים לעסק "${biz.name}" (${biz.description || ''}) לחודש ${targetMonth}/${targetYear}.

לכל פוסט:
- day: יום בחודש (1-28), מפוזרים
- theme + type: סוג וכותרת
- media_type: רוב "image", ~20% "video"
- caption_short: משפט פתיחה
- hook: שורת פתיחה מושכת
- visual_concept: סצנה קונקרטית — אנשים אמיתיים, פעולה, מיקום
${keywordBrief}`;
      try {
        calendar = await callTextForJson(simplePrompt, calendarSchema, claudeKey || null, geminiKey || null, 8000);
        console.log(`[calendar] retry got ${calendar?.posts?.length || 0} posts`);
      } catch (retryErr: any) {
        return res.status(500).json({
          error: 'Claude structured output failed',
          details: `First: ${firstErr.message}\nRetry: ${retryErr.message}`,
        });
      }
    }

    if (!calendar || !Array.isArray(calendar?.posts) || calendar.posts.length === 0) {
      return res.status(500).json({
        error: 'Claude returned empty calendar',
        details: `posts array was missing or empty. Got: ${JSON.stringify(calendar).slice(0, 300)}`,
      });
    }

    // Enrich posts with actual dates
    const enrichedPosts = (calendar.posts || []).map((p: any) => {
      const day = Math.min(Math.max(1, Number(p.day) || 1), daysInMonth);
      const date = new Date(targetYear, targetMonth - 1, day, 10, 0, 0);
      return { ...p, date: date.toISOString(), day };
    });

    // Variety report: services used and how much of the keyword bank is covered.
    const bankTerms = keywordBank.flatMap(g => g.terms);
    const usedTerms = new Set(enrichedPosts.flatMap((p: any) => Array.isArray(p.keywords) ? p.keywords : []));
    const serviceCounts: Record<string, number> = {};
    for (const p of enrichedPosts) { const s = p.service || '—'; serviceCounts[s] = (serviceCounts[s] || 0) + 1; }
    const variety = {
      services: serviceCounts,
      keywords_total: bankTerms.length,
      keywords_covered: bankTerms.filter(t => usedTerms.has(t)).length,
      keywords_missing: bankTerms.filter(t => !usedTerms.has(t)),
    };

    res.json({
      business: { id: biz.id, name: biz.name, color: biz.color },
      year: targetYear,
      month: targetMonth,
      events,
      trends,
      variety,
      posts: enrichedPosts,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Create actual posts from approved calendar
app.post('/api/calendars/approve', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { business_id, posts: calendarPosts } = req.body;
    if (!business_id || !Array.isArray(calendarPosts)) {
      return res.status(400).json({ error: 'business_id and posts array required' });
    }

    const { data: biz } = await sb.from('businesses').select('*').eq('id', business_id).single();
    if (!biz) return res.status(404).json({ error: 'Business not found' });
    if (!(await ownsBusiness(sb, req.userId, business_id, req.assignedIds))) return res.status(403).json({ error: 'Not your business' });

    // Get Claude + Gemini keys for expanding posts (Gemini fallback when Claude billing is out)
    let _kq: any = sb.from('user_api_keys').select('key_name, key_value').limit(20);
    if (req.userId) _kq = _kq.eq('user_id', req.userId);
    const { data: keys } = await _kq;
    const keyMap: Record<string, string> = {};
    for (const k of (keys || [])) keyMap[k.key_name] = k.key_value;
    const claudeKey = keyMap.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    const geminiKey = keyMap.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '';
    const hasLLM = !!(claudeKey || geminiKey);

    // Get KB context once
    const kbContent = hasLLM ? await getBizKnowledgeBase(sb, business_id, 10_000) : '';

    // Fetch ACTUAL historical FB posts as style examples — the cached scan_result.fbPosts
    // is usually empty, so we pull live via Graph API. These get cached in the system prompt.
    let fbSamples: string[] = [];
    try {
      const pageId = biz.social?.facebook?.tokens?.META_PAGE_ID;
      const pageTok = biz.social?.facebook?.tokens?.META_PAGE_ACCESS_TOKEN || biz.social?.facebook?.tokens?.META_ACCESS_TOKEN;
      if (pageId && pageTok) {
        const r = await fetch(`https://graph.facebook.com/v25.0/${pageId}/posts?fields=message&limit=20&access_token=${pageTok}`);
        const d = await r.json() as any;
        if (!d.error) {
          fbSamples = (d.data || [])
            .map((p: any) => (p.message || '').trim())
            .filter((m: string) => m.length >= 150 && m.length <= 800)
            .slice(0, 5);
        }
      }
    } catch {}

    // Build cached business context with style examples (10 calls × same biz = 90% savings)
    const cachedSystem = buildBusinessContext(biz, kbContent, fbSamples);

    // Determine scheduling: prefer business schedule slots if enabled
    const schedule = biz.schedule || {};
    const slotDays: number[] = schedule.days || [];
    const slotTimes: string[] = schedule.times || [];
    const useBizSlots = schedule.enabled && slotDays.length > 0 && slotTimes.length > 0;

    // Get already-taken slots (existing scheduled posts for this biz)
    const { data: existingScheduled } = await sb
      .from('content_posts')
      .select('scheduled_at, performance')
      .eq('business_name', biz.name)
      .not('scheduled_at', 'is', null)
      .is('published_at', null);
    const takenDays = new Set<string>((existingScheduled || [])
      .filter((p: any) => !p.performance?.skipped)
      .map((p: any) => israelParts(new Date(p.scheduled_at)).day));

    // Variety guard inputs: what this business already posted, plus what this
    // batch has produced so far.
    const { data: recentForSim } = await sb
      .from('content_posts')
      .select('content')
      .eq('business_name', biz.name)
      .order('created_at', { ascending: false })
      .limit(30);
    const priorShingles: Set<string>[] = (recentForSim || []).map((p: any) => textShingles(p.content || ''));
    const { bank: keywordBank } = await loadKeywordBank(sb, biz);
    const bankLookup = new Set(keywordBank.flatMap(g => g.terms));

    const created: any[] = [];
    for (const cp of calendarPosts) {
      let scheduledAt = cp.date;
      if (useBizSlots) {
        // Next free slot of the business on or after the desired date: one post a
        // day, never on Shabbat, a holiday or a memorial day.
        const wanted = Date.parse(cp.date) || Date.now();
        const slot = nextPublishSlot(new Date(Math.max(Date.now(), wanted)), slotDays, slotTimes, takenDays);
        if (slot) { scheduledAt = slot.toISOString(); takenDays.add(israelParts(slot).day); }
      }

      // Expand calendar brief into FULL post — ORIGINAL simple prompt (restored from 396ae8c).
      // Keeps Gemini fallback for resilience but does NOT push for length or examples,
      // which was causing Claude to invent facts (popcorn, fake customer counts, etc.).
      let content = '';
      let hashtags: string[] = [];
      if (hasLLM) {
        try {
          const expandPrompt = `Write a Facebook post in HEBREW based on this brief (stay ON-THEME):

TOPIC (must stay faithful to this!): ${cp.theme}
POST TYPE: ${cp.type}
השירות / קהל היעד שהפוסט הזה עוסק בו (התמקד רק בו, אל תגלוש לשירותים אחרים): ${cp.service || ''}
HOOK (use as inspiration, feel free to rephrase): "${cp.hook}"
ANGLE/POINT: ${cp.angle || ''}
GOAL: ${cp.rationale || ''}
${Array.isArray(cp.keywords) && cp.keywords.length ? `SEARCH TERMS (weave 2-3 of these into the text naturally, as real sentences — never as a list, never stuffed, and use only the terms of THIS service): ${cp.keywords.join(' | ')}` : ''}

🚫 FORBIDDEN:
- Changing the topic. If topic is "Independence Day" — post MUST be about Independence Day.
- Inventing facts/prices/services not in the knowledge base above.
- First person singular ("אני").
- ⛔ INVENTED TESTIMONIALS — the most damaging failure. Never write a quoted customer
  story, a named customer, a specific city, or a before/after number pair unless that
  exact quote or number appears verbatim in the knowledge base. Writing
  "מצאתי טיסה ב-₪1,890 ומצאו לי ב-₪1,410" when those numbers are not in the KB is
  fabricating evidence about a real business. If you want a story angle and the KB has
  no real story, write about the PROCESS or the GUARANTEE instead — never invent one.
- Any price, measurement, count or statistic that does not appear verbatim in the
  knowledge base. When the KB states a price with "+ מע\"מ", always carry the "+ מע\"מ".

✅ REQUIRED:
- First person plural ("אנחנו") — see guidelines above.
- 3-6 lines, structured: strong opening → content → CTA/question.
- Use real info from the business knowledge base where relevant.
- Max 2 emojis.

Return ONLY JSON: {"content": "full post text in Hebrew", "hashtags": ["#tag1", "#tag2", "#tag3"]}`;
          let raw = '';
          if (claudeKey) {
            try { raw = await callClaudeWithCache(cachedSystem, expandPrompt, claudeKey, 800); } catch {}
          }
          if (!raw && geminiKey) {
            const fullPrompt = `${cachedSystem}\n\n${expandPrompt}`;
            try { raw = await callGemini(fullPrompt, geminiKey, 800); } catch {}
          }
          if (raw) {
            let clean = raw.replace(/```json\n?|```/g, '').trim();
            const fb = clean.indexOf('{'); const lb = clean.lastIndexOf('}');
            if (fb >= 0 && lb > fb) clean = clean.slice(fb, lb + 1);
            const parsed = JSON.parse(clean);
            content = (parsed.content || '').trim();
            hashtags = Array.isArray(parsed.hashtags) ? parsed.hashtags.slice(0, 5) : [];
          }
        } catch {}
      }

      // No fallback post. The old fallback stitched hook + angle into a one or
      // two line "post" that then published like any other. A missing post is
      // visible and refillable; a broken one goes out under the business's name.
      if (!content || content.length < 200) {
        created.push({ error: 'expansion failed — no post created', theme: cp.theme });
        continue;
      }

      // ── Near-duplicate guard: reject a post that mostly repeats an earlier one
      //    (this business's recent posts, or another post from this batch).
      const myShingles = textShingles(content);
      let worst = 0;
      for (const s of priorShingles) worst = Math.max(worst, shingleSimilarity(myShingles, s));
      if (worst >= POST_SIMILARITY_LIMIT) {
        created.push({ error: `too similar to an earlier post (${Math.round(worst * 100)}%) — not created`, theme: cp.theme });
        continue;
      }
      priorShingles.push(myShingles);

      // Which bank terms actually made it into the text (a term the model was
      // told to use but dropped does not count as covered).
      const usedKeywords = [...bankLookup].filter(t => mentionsTerm(content, t));

      // ── CONVERSION CTA — every post ends with a link to the business's REAL
      //    website (clean, professional-looking), not the dashboard short link.
      if (biz.url && !/https?:\/\//i.test(content)) {
        try {
          const targetUrl = /^https?:\/\//i.test(biz.url) ? biz.url : `https://${biz.url}`;
          let displayUrl = targetUrl.replace(/^https?:\/\//i, '').replace(/\/$/, '');
          // Deep-link to the specific service landing page when the calendar picked one.
          // Only accept a simple relative path so a hallucinated full URL can't leak in.
          const path = String(cp.landing_path || '').trim();
          if (/^\/[A-Za-z0-9\-_/]{1,60}$/.test(path)) displayUrl += path;
          content += `\n\n👈 לכל הפרטים: ${displayUrl}`;
        } catch {}
      }

      const row: any = {
        platform: 'פייסבוק',
        type: cp.type || 'פוסט קצר',
        content,
        hashtags: hashtags.length > 0 ? hashtags : null,
        business_id: biz.id,
        business_name: biz.name,
        scheduled_at: scheduledAt,
        status: 'draft',
        image_prompt: cp.visual_concept || null,
        motion_prompt: cp.media_type === 'video' ? (cp.visual_concept || null) : null,
        performance: {
          calendar_meta: {
            theme: cp.theme,
            rationale: cp.rationale,
            type: cp.type,
            media_type: cp.media_type || 'image',
            // headline = short Hebrew text we overlay on the generated image (real font, perfect rendering)
            headline: cp.caption_short || cp.hook || cp.theme,
            hook: cp.hook || null,
            // visual_concept = rich Hebrew scene description (who/where/what/lighting). The
            // image generator reads this so it draws a quiz scene, not generic professionals.
            visual_concept: cp.visual_concept || null,
            // service = which service line / audience this post covers. Stored so we can
            // audit variety across the month and keep images on-topic.
            service: cp.service || null,
            keywords_planned: Array.isArray(cp.keywords) ? cp.keywords : [],
            keywords_used: usedKeywords,
          }
        },
      };
      if (req.userId) row.user_id = req.userId;
      const { data: newPost, error } = await sb.from('content_posts').insert(row).select().single();
      if (error) { created.push({ error: error.message, theme: cp.theme }); continue; }
      created.push({ id: newPost.id, theme: cp.theme, scheduled_at: scheduledAt });
    }

    // Variety report for the batch: services, back-to-back repeats, bank coverage.
    const ok = calendarPosts.map((cp: any, i: number) => ({ cp, c: created[i] })).filter((x: any) => x.c && !x.c.error);
    const sameServiceRuns = ok.filter((x: any, i: number) => i > 0 && x.cp.service && x.cp.service === ok[i - 1].cp.service).length;
    const coveredTerms = new Set(ok.flatMap((x: any) => Array.isArray(x.cp.keywords) ? x.cp.keywords : []));
    const variety = {
      back_to_back_same_service: sameServiceRuns,
      rejected_as_similar: created.filter(c => c.error && /too similar/.test(c.error)).length,
      keywords_total: bankLookup.size,
      keywords_covered: [...bankLookup].filter(t => coveredTerms.has(t)).length,
    };

    res.json({ message: `Created ${created.filter(c => !c.error).length} posts`, created, variety });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// AUTO MEDIA GEN — Generate image for a specific post
// ══════════════════════════════════════════════════════════════

// Real event photos already in our storage: owner uploads, and files kept
// under an event-photo prefix. Generated images (including the business
// site's AI pictures) are not photos of an event.
function walkPhotoFields(node: unknown, push: (u: unknown) => void, depth = 0) {
  if (depth > 6 || node == null) return;
  if (typeof node === 'string') { push(node); return; }
  if (Array.isArray(node)) {
    for (const x of node) walkPhotoFields(x, push, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (/photo|image|media|gallery|upload/i.test(k)) walkPhotoFields(v, push, depth + 1);
    }
  }
}

const MEMORIAL_RE = /הנצחה|שכול|לזכר/;
// Self-service rental kit (frame screen, no crew). A different product from the
// full service: its pictures must not show the inflatable screen or a crowd.
function isRentalPost(bizName: string, content: string): boolean {
  return /קולנוע/.test(bizName) && /משכירים|השכרת (ה)?ציוד|ערכת הקרנה|איסוף עצמי|מסך מסגרת/.test(content);
}
const RENTAL_SCENE = 'A small group of about 12-20 friends and family in a cosy Israeli living room, clubroom or small community room in the evening, sitting on sofas, chairs and cushions, watching a colourful film on a freestanding flat projection screen about 3.5 metres wide by 2 metres high: a taut white surface in a slim rigid black aluminium frame standing on two simple folding legs. The colourful film picture fills the whole screen. Relaxed do-it-yourself home movie night, no staff.';

async function collectRealEventPhotos(sb: any, biz: any, rows: any[]): Promise<{ url: string }[]> {
  const urls: string[] = [];
  const blocked = new Set<string>();
  const push = (u: unknown) => {
    if (typeof u !== 'string' || !isRealEventPhotoUrl(u)) return;
    const clean = u.split('?')[0];
    if (!urls.includes(clean)) urls.push(clean);
  };
  for (const p of rows || []) {
    // A memorial post's photo must never illustrate any other post.
    if (MEMORIAL_RE.test(String(p?.content || ''))) { blocked.add(String(p?.image_url || '').split('?')[0]); continue; }
    push(p?.image_url);
    if (Array.isArray(p?.image_variants)) for (const v of p.image_variants) push(v);
    push(p?.performance?.image_scene?.photoUrl);
  }
  for (const bag of [biz?.business_profile, biz?.scan_result, biz?.full_scan_data]) walkPhotoFields(bag, push);
  if (biz?.id && sb?.storage) {
    for (const prefix of [`events/${biz.id}`, `event-photos/${biz.id}`, `real-photos/${biz.id}`]) {
      try {
        const { data, error } = await sb.storage.from('media').list(prefix, { limit: 100 });
        if (error || !Array.isArray(data)) continue;
        for (const f of data) {
          if (!f?.name || !/\.(jpe?g|png|webp)$/i.test(f.name)) continue;
          push(sb.storage.from('media').getPublicUrl(`${prefix}/${f.name}`).data.publicUrl);
        }
      } catch { /* no folder is not a photo library */ }
    }
  }
  return urls.filter(url => !blocked.has(url)).map(url => ({ url }));
}

async function resolveImageVariety(sb: any, args: {
  businessName: string;
  postText: string;
  business: any;
}): Promise<{ photo: ImagePlan | null; generated: ImagePlan } | null> {
  const catalog = catalogForBusiness(args.businessName);
  if (!catalog) return null;
  let list: any[] = [];
  try {
    const { data, error } = await sb.from('content_posts')
      .select('id, content, performance, scheduled_at, created_at, image_url, image_variants')
      .eq('business_name', args.businessName)
      .order('created_at', { ascending: false })
      .limit(40);
    if (!error && data) list = data;
  } catch { /* an empty history still rotates off the repeated street scene */ }
  const realPhotos = await collectRealEventPhotos(sb, args.business, list);
  return pickImagePlan({
    catalog,
    postText: args.postText,
    recent: recentScenes(list),
    realPhotos,
  });
}

// A real photo is used as the post image itself. The caption text is untouched,
// and no headline strip is painted on, so it doesn't collapse back into the
// generated look. Returns null when the file can't be read.
async function publishRealEventPhoto(sb: any, post: any, plan: ImagePlan, claudeKey: string): Promise<any | null> {
  if (!plan.photoUrl) return null;
  const imgRes = await fetch(plan.photoUrl);
  if (!imgRes.ok) return null;
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (buf.length < 1000 || buf.length > 12_000_000) return null;
  const sharpMod = (await import('sharp')).default;
  const jpg = await sharpMod(buf).rotate().resize({ width: 1080, withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  // A real photo still has to fit this post. Without a verdict, generate instead.
  const verdict = claudeKey ? await judgeImage(claudeKey, jpg, post.content || '', '', [
    'This is a real photo from the business library. It must match the mood, audience and activity of THIS post. Fail soldiers, a stretcher, combat gear or a memorial scene for any post that is not about exactly that.',
  ]) : null;
  if (!verdict?.pass) return null;
  await sb.storage.createBucket('media', { public: true }).catch(() => {});
  const fileName = `media/${post.user_id || 'anon'}/${Date.now()}-${post.id}-real.jpg`;
  const { error: upErr } = await sb.storage.from('media').upload(fileName, jpg, { contentType: 'image/jpeg', upsert: true });
  if (upErr) return null;
  const url = sb.storage.from('media').getPublicUrl(fileName).data.publicUrl;
  const gallery = mergeGallery([url], post.image_url, post.image_variants);
  const at = new Date().toISOString();
  const scene = { ...plan.scene, at };
  const { error } = await sb.from('content_posts').update({
    image_url: url,
    image_prompt: 'real event photo',
    image_variants: gallery,
    performance: {
      ...(post.performance || {}),
      image_scene: scene,
      image_qc: { ...verdict, source: 'real_photo', at },
    },
  }).eq('id', post.id);
  if (error) return null;
  return { ok: true, url, variants: gallery, count: 1, source: 'real_photo', scene, prompt: plan.prompt, headline: '' };
}

// ══════════════════════════════════════════════════════════════
// IMAGE QUALITY GATE
// Images were reaching the queue with a blank white projection screen, an empty
// band where the headline should be, or a posed stock group unrelated to the
// post. Nothing looked at them before they were scheduled. Claude now does.
// ══════════════════════════════════════════════════════════════

const ImageVerdict = z.object({
  pass: z.boolean(),
  score: z.number(),
  problems: z.array(z.string()),
});
type ImageVerdictT = z.infer<typeof ImageVerdict>;

// Facts about a business that an image can visibly get wrong. A generic judge
// passed a front-projector setup for a company whose whole pitch is rear
// projection; these make the gate check the brand, not just the photo.
function brandImageChecks(bizName: string, content = ''): string[] {
  if (/הנצחה|שכול|לזכר/.test(content)) return [
    'This is a MEMORIAL post. Soldiers in berets photographed from behind on a peacetime stretcher march with Israeli flags (or at a cemetery) IS on-topic and desired: do not fail it for not showing a quiz or phones. A candle or quiet hillside also passes.',
    'Fail the image if any face is clearly visible, if the flag is wrong or garbled, if it shows combat, weapons aimed, blood or violence, cheerful or playful content, children, phones, any text, or anything that feels commercial, political or disrespectful.',
  ];
  if (isRentalPost(bizName, content)) return [
    'This post is for the self-service RENTAL kit: a freestanding frame screen about 3.5x2 m for up to 50 viewers. Fail the image if it shows an inflatable screen, a large outdoor crowd, or a crew operating equipment.',
    'The screen is missing, blank or shows no film, or a projector is visible in front of it.',
  ];
  if (/קולנוע/.test(bizName)) return [
    'A projector is visible in front of the screen or among the audience (this company projects from BEHIND the screen; showing a front projector advertises the competition).',
    'The screen is not a large freestanding inflatable screen (indoors in a hall or outdoors), or it shows no film.',
    'The setting contradicts the post: an outdoor park for a post about an indoor venue (senior club, hall, ceremony, winter), or an indoor hall for a post about an outdoor evening.',
  ];
  if (/טיסות/.test(bizName)) return [
    'Note for this business: an aspirational destination abroad, an airport gate or travellers with luggage IS on-topic for a flight-deal service. Do not fail an image for not depicting searching, screens or AI.',
  ];
  if (/חידונ/.test(bizName)) return [
    'People sit still or pose; the activity is teams moving outdoors between stations, phones in hand.',
    'It is the repeated composition: a stone pedestrian street at sunset or golden hour, kids and families walking toward the camera, and a white or blank caption strip along the bottom.',
  ];
  return [];
}

async function judgeImage(apiKey: string, jpeg: Buffer, postText: string, headline: string, extraChecks: string[] = []): Promise<ImageVerdictT | null> {
  try {
    const client = new Anthropic({ apiKey, timeout: 45_000, maxRetries: 1 });
    const response = await client.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 2000,
      output_config: { effort: 'low', format: zodOutputFormat(ImageVerdict) },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } },
          { type: 'text', text:
`This image will be published as a social media post for a small Israeli business. Judge it as the business owner would before paying to promote it.

The post says:
"""${postText.slice(0, 900)}"""
${headline ? `
The image is supposed to show this Hebrew headline, rendered over the photo: "${headline}"` : `
No text overlay is expected.`}

Fail the image (pass=false) if ANY of these is true:
- A headline was expected but is missing, cut off, misspelled, or unreadable.
- A large empty or blank region: a blank band, or a projection screen showing plain white with nothing projected.
- The scene does not clearly show what the post is about.
- Visible AI artifacts: malformed hands or faces, floating objects, duplicated people, gibberish lettering.
- It reads as a generic posed stock photo (a group lined up smiling at the camera) rather than a real moment.${extraChecks.map(c => `
- ${c}`).join('')}

score: 1-10 for how well it would stop someone scrolling. problems: short phrases IN HEBREW, written for the business owner (they are shown to them as-is), empty when it passes.` },
        ],
      }],
    });
    if (response.stop_reason === 'refusal') return null;
    return response.parsed_output ?? null;
  } catch (e: any) {
    console.error('[judgeImage]', e?.message || e);
    return null;   // a judge failure must never block publishing
  }
}

// The calendar's "headline" is the post's opening sentence (up to 200 chars).
// Clipping it to fit produced half-sentences ("את הדילים הכי") that the quality
// gate rightly failed. Take the first candidate short enough to be a whole
// headline; if none is, the image ships as a clean photo with no text.
function pickOverlayHeadline(calMeta: any): string {
  const candidates = [calMeta?.headline, calMeta?.hook, calMeta?.theme]
    .map(c => String(c || '').trim().replace(/[\s,:;–-]+$/, ''))
    .filter(Boolean);
  return candidates.find(c => c.length <= 60) || '';
}

app.post('/api/posts/:id/generate-media', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const postId = req.params.id;
    // Get post + business
    const { data: post, error: postErr } = await sb.from('content_posts').select('*').eq('id', postId).single();
    if (postErr || !post) return res.status(404).json({ error: 'Post not found' });

    const { data: biz } = await sb.from('businesses').select('*').eq('name', post.business_name).single();

    // Skip if already has media — unless ?force=1
    const forceFresh = req.query.force === '1' || req.body?.force === true;
    if (!forceFresh && (post.image_url || post.video_url)) {
      return res.json({ ok: true, skipped: true, reason: 'already has media', url: post.image_url || post.video_url });
    }

    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    const geminiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
    if (!geminiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not set' });

    // Pull the headline up front — we pass it directly to the image model
    // so it draws the exact Hebrew letters instead of inventing gibberish.
    const calMeta = (post.performance || {}).calendar_meta || {};
    // Memorial posts (הנצחה / שכול / לזכר) get a quiet symbolic image: no people, no phones, no text.
    const isMemorialPost = MEMORIAL_RE.test(String(post.content || ''));
    const isRental = !isMemorialPost && isRentalPost(post.business_name || '', String(post.content || ''));
    const hebrewHeadline = isMemorialPost ? '' : (String(req.body?.overlay_text || '').trim() || pickOverlayHeadline(calMeta));
    const brandColor = biz?.color || '#1a1a2e';

    // CACHE NOTE: `topic` feeds the cache key — must be deterministic. Use post.content.
    const topic = (post.content || '').slice(0, 300) || (post.image_prompt || '').slice(0, 300);
    // SCENE NOTE: the visual_concept (stored in calendar_meta during approve) is a rich,
    // business-specific Hebrew scene description — feed THAT to the scene model, not the
    // (often short) post.content. Without this the model invents generic scenes that have
    // nothing to do with the business. Fallback to image_prompt then content.
    const sceneSource = isRental ? RENTAL_SCENE : String(req.body?.scene || '').trim() || (calMeta.visual_concept as string) || post.image_prompt || topic;
    const vi = biz?.visual_identity || '';
    const bizDescription = biz?.description || '';
    const bizName = biz?.name || '';

    // ── Step 1: Claude writes a SHORT English scene description (no text, no logos)
    //    The scene description is then combined with an explicit Hebrew text
    //    instruction in the next step — Nano Banana renders Hebrew correctly only
    //    when given the exact letters to draw, not when guessing.
    // Pull the post body and theme — they are the AUTHORITATIVE source for what the image
    // should show. The visual_concept is just a hint; the actual post content carries the
    // real meaning the photo needs to illustrate.
    const postContent = (post.content || '').slice(0, 800);
    const postTheme = ((post.performance || {}).calendar_meta || {}).theme || '';

    // The scene is chosen here, from the business catalog and the last posts,
    // before any model gets to invent "a street at sunset". Memorial posts keep
    // their own brief. A real event photo, when one is due, replaces generation.
    const imageVariety = (isMemorialPost || isRental) ? null : await resolveImageVariety(sb, {
      businessName: bizName,
      postText: [post.content || '', postTheme, String(calMeta.service || '')].join('\n'),
      business: biz,
    });
    if (imageVariety?.photo) {
      try {
        const applied = await publishRealEventPhoto(sb, post, imageVariety.photo, claudeKey);
        if (applied) return res.json(applied);
      } catch (e: any) {
        console.error('[real-photo] using a generated scene instead:', e?.message || e);
      }
    }
    const varietyLock = imageVariety?.generated ?? null;

    const sceneDescription = varietyLock
      ? varietyLock.prompt
      : ((claudeKey || geminiKey) && !isMemorialPost && !isRental)
      ? await (async () => {
          const claudeMessage = `You write photography briefs in the style of REAL Israeli documentary photographers (think: actual brand pages, lifestyle photographers shooting community events). NOT corporate stock. NOT LinkedIn-style.

BUSINESS: ${bizName} — ${bizDescription}

⭐ THIS IS THE FACEBOOK POST WE NEED TO ILLUSTRATE — your scene MUST visually express what the post is saying:
"""
${postContent}
"""

POST THEME (one-line summary): ${postTheme}

VISUAL CONCEPT (optional hint from the calendar — ignore if it conflicts with the post content above): ${sceneSource}

🚫 FORBIDDEN — corporate-stock failure modes:
- Suits, blazers, button-down shirts, business-casual office wear, watches, ties
- Skyscraper, glass tower, conference room, "sunset behind window" trope
- Posed group facing camera, "diverse team" model line-up
- Models with styled hair/makeup, white teeth, perfect skin
- Marble floors, polished surfaces, editorial portrait framing
- Single thoughtful person with a single tablet/document
- "Sitting in a circle on grass" stock-photo cliché
- Westerners / generic models — this is ISRAEL

✅ REQUIRED — Israeli community lifestyle photography:
- AUDIENCE FIRST: ${bizName === 'החידונאים' ? 'PRIMARY audience = families with kids (5-15), youth groups, school classes, community groups. Adults are SECONDARY. Most images should show kids/teens/families in motion.' : bizName === 'הקולנוע הנודד' ? 'PRIMARY audience = families with kids, couples, neighborhood communities, kibbutzim. Show kids on blankets, parents lounging, friends laughing under projection.' : 'PRIMARY audience = Israeli travellers (couples, families, friends). Show real travel moments, real luggage, real airports.'}
- ACTION not seated posing: people MID-GAME, MID-LAUGH, MID-RUN, MID-DISCOVERY. Hands gesturing. Bodies leaning forward. Kids pointing. Someone shouting "מצאתי!" with arm raised.
- Clothing: cotton t-shirts, casual dresses, denim shorts, sneakers, sandals, sun hats. Kids in colorful play clothes. Sweaty if active.
- People: Mediterranean features, real bodies, varied ages. For ${bizName === 'החידונאים' ? 'Quizmasters: kids 8-15 running between locations, families huddled around phones, parents leading children to clues, ' : ''}families and youth FRONT AND CENTER.
- Setting: dusty Israeli park with eucalyptus, sandy schoolyard, kibbutz lawn at golden hour, neighborhood sidewalk with low limestone walls, beach promenade. NEVER skyscrapers or polished interiors.
- Lighting: harsh Israeli midday sun (strong shadows), or warm golden-hour, or cool blue dusk. Slightly overexposed feel.
- Camera: documentary photographer who happened on the moment — wide environmental, natural over-the-shoulder, low angle when kids are subjects, slight motion blur OK.

CRAFT REFERENCES:
- "A wide photojournalistic shot of a family with three kids (ages 7-12) and their parents in t-shirts and shorts running between Israeli neighborhood landmarks, the youngest pointing excitedly at a smartphone screen, mid-laughter, late-afternoon golden light, eucalyptus dust in the air, motion blur on the running feet"
- "A photojournalistic close-up over a 10-year-old's shoulder as she shows her phone screen to two friends crouched beside her on a dusty schoolyard; pure focus and discovery in their faces; harsh midday Israeli sun, strong shadows"

⛔ If the Hebrew scene says "sitting" or "circle on grass" — REPLACE that with active MID-GAME movement (running between clues, gathered around a discovery, pointing at a landmark).
⛔ If the Hebrew says "office workers" or "employees on lawn" — REPLACE with families/kids/youth as primary subjects.
⛔ No text/signs/logos/billboards/screens-with-readable-content — blur if incidental.

Output ONE dense paragraph (3-5 sentences) in the style of the CRAFT REFERENCES. No labels, no quotes:`;
          try { return (await callText(claudeMessage, claudeKey, geminiKey, 600)).trim(); }
          catch { return sceneSource; }
        })()
      : sceneSource;

    // ── Step 2: Ask Nano Banana for a CLEAN scene only (no banner, no text).
    //    The model proved it can produce clean Israeli lifestyle scenes well; what
    //    it can NOT do is reliably reproduce a specific Hebrew string letter-for-letter
    //    (it renders correctly-shaped Hebrew letters but the wrong words). So we
    //    handle the headline ourselves with a real font overlay after generation.
    function buildImagePrompt(scene: string, hebrewScene: string): string {
      if (isMemorialPost) return `Generate a deeply moving, respectful, photorealistic documentary-style photograph, square format (1:1). A group of Israeli soldiers in olive-green IDF uniforms and berets (NO helmets) photographed strictly FROM BEHIND, on a real IDF beret march ("masa kumta / masa alonka"), carrying a stretcher with a comrade lying on it. Style: candid photojournalism by an IDF Spokesperson or news agency photographer, shot on a telephoto lens from a distance, slightly compressed perspective, natural imperfect composition, NOT posed, NOT symmetrical, NOT cinematic. Soldiers are dusty and tired: faded wrinkled work uniforms, worn backpacks and vests, sweat-darkened shirts, uneven postures, bowed heads, a few helping each other, slight motion blur on feet, dust in the air, film grain. ONE or TWO Israeli flags (white with a blue Star of David and two blue stripes) on poles, slightly crumpled and windblown, not pristine. Plain rocky dirt road in dry Israeli hills, soft early-morning or overcast light, muted natural colors, no glowing golden-hour effect, no lens flare, no HDR look. Not a cemetery, not a battlefield.

SCENE TO CAPTURE:
${scene}

RULES: all people are seen ONLY from behind or as silhouettes: NO faces visible at all, no one looking at the camera. No weapons pointed, no blood, no combat, no violence, no explosions. The flag must be a correct Israeli flag with no text on it. No text, no letters, no numbers, no logos, no watermarks anywhere. Soft golden-hour light, muted warm palette, shallow depth of field, solemn and respectful mood: not cheerful, not dramatic, not political. Keep the lower third calm and uncluttered.`;
      const isQuiz = bizName === 'החידונאים';
      const isCinema = bizName === 'הקולנוע הנודד';
      const isFlights = bizName === 'צייד טיסות';
      const hebrewBlock = hebrewScene && hebrewScene !== scene
        ? `\nORIGINAL HEBREW SCENE — match these specifics exactly:\n${hebrewScene}\n`
        : '';
      let brandRules = '';
      if ((isQuiz || isCinema) && varietyLock) brandRules = varietyLock.reinforcement;
      else if (isQuiz) brandRules = `🏃 MANDATORY for ${bizName} (חידונאים / חידוניווט) — OUTDOOR SMARTPHONE QUEST in a REAL Israeli neighborhood at NEIGHBORHOOD SCALE (not festival-scale). The IMAGE MUST VARY across posts. Pick ONE archetype based on the post topic:

   ARCHETYPE A — kids race (5-15 children, 8-13yo): 2-3 small teams of 3-4 children each running between landmarks, one per team gripping a smartphone at chest height, schoolyard or neighborhood plaza
   ARCHETYPE B — teen group huddle (4-6 teens, 13-17yo): teenagers leaning over a single smartphone someone is holding, animated discussion, pointing at the screen and at a landmark, dusty park bench area
   ARCHETYPE C — multi-generational family squad (1 family, 4-6 people): parents and 2-3 kids of mixed ages walking together, kid in the middle holding the phone, parent pointing at a building or sign, neighborhood sidewalk
   ARCHETYPE D — neighborhood-event (15-30 people MAX, NOT thousands): several distinct small groups spread across a single park or plaza, each group with their own phone, treasure-hunt energy — looks like an actual community event NOT a music festival
   ARCHETYPE E — discovery close-up (2-4 people): a small group gathered around an old neighborhood object/landmark, one holding a phone showing the quiz, faces lit with "aha!" recognition
   ARCHETYPE F — school class (8-12 kids + 1 teacher): elementary or middle-school class in a loose pack with a teacher visible at the edge, kids in motion holding several phones, schoolyard or nearby park

   🇮🇱 REALISTIC ISRAELI LOOK:
   - Secular/hiloni Israelis — t-shirts, shorts, jeans, sandals, hair uncovered
   - Mediterranean (Mizrahi) + Ashkenazi features mix
   - Multi-cultural Israelis OK (Russian-Israeli, Ethiopian-Israeli, etc.)
   - NO religious styling (no kippot, no head coverings, no modesty-coded clothing) — keep secular Israeli vibe

   COMMON RULES for all archetypes:
   ✅ Smartphones GRIPPED IN HANDS at chest/eye level — fingers wrapped around the device
   ✅ Outdoor Israeli setting — REAL Israeli architecture: limestone walls, eucalyptus, neighborhood streets, dusty parks, schoolyards with chain-link fences
   ✅ Mid-action energy — gesturing, pointing, mid-stride, mid-laugh, lean-forward body language
   ✅ Plain t-shirts/casual clothes — no logos, no text, no race bibs
   ✅ REALISTIC group size — small or medium clusters, NEVER festival-scale (no "5000 people", no concert crowds)

   🚫 FORBIDDEN:
   ❌ THOUSANDS of people, festival crowds, concert audiences — this is a NEIGHBORHOOD event, max 30 visible people total
   ❌ Smartphones floating/levitating, phones held up like trophies
   ❌ Race bibs, numbered tags, text on shirts
   ❌ Subjects SITTING (must be in motion)
   ❌ Haredi/ultra-Orthodox styling (this brand's market is municipalities + schools, not Haredi communities)
   ❌ Generic "American suburb" aesthetic — must feel ISRAELI
   ❌ Adults-only crowds with no kids/teens visible
   ❌ ANY readable sign, street sign, banner, poster, shop sign, flag lettering, signpost or billboard: if a sign must exist it is blank or seen only from behind. AI-drawn signs come out as garbled gibberish and fail quality control.
`;
      if (isQuiz && !varietyLock && /גמלא|גיל השלישי|סבא|סבתא|מילואים|יחידה|מתנדב|עובדים|בוגרים|דיור מוגן/.test(`${post.content || ''} ${sceneSource || ''}`)) {
        brandRules += `
   ⚠️ THIS POST IS FOR AN ADULT AUDIENCE (seniors, grandparents with grandchildren, a military unit, volunteers or employees). This OVERRIDES the rules above about kids, running and sitting: the primary subjects are those adults. Seniors (65-85): a small group walking slowly through a real Israeli neighbourhood, some with a cane or light walker, a guide pointing at a landmark, one person holding a phone, relaxed smiles. Grandparents with grandchildren: the generations side by side, phone passed between them. Unit or volunteers: 8-15 adults in casual clothes in a team. Adults-only IS allowed here. Movement is a calm walk between stops, not running. Everything else stays: real Israeli setting, no text, no logos.
`;
      }
      if (isRental) brandRules = 'MANDATORY: the screen is a flat FRAME screen on folding legs, never inflatable. Small private gathering, 12-20 people, secular Israeli look, casual clothes, everyone facing the screen. The film picture is colourful and fills the screen, never blank. Nothing stands between the audience and the screen.';
      else if (isCinema && !varietyLock) brandRules = `🎬 MANDATORY for ${bizName} (Moving Cinema / קולנוע נודד) — INFLATABLE CINEMA, OUTDOORS OR INDOORS, at a REALISTIC NEIGHBORHOOD/EVENT scale (NOT concert/festival scale). The service runs in closed venues too (senior clubs, day centers, assisted-living halls, community halls, school multipurpose rooms, sports halls, ceremony halls, winter/rainy-day events). If the post text or the scene brief mentions an indoor or closed venue, seniors/pensioners, a hall, a ceremony, winter or rain, you MUST pick an INDOOR archetype (G, H, I or J) — never put such a post in a park. Otherwise pick an outdoor one. Pick ONE archetype:

   ARCHETYPE A — backyard family screening (4-8 people): one family on blankets/beanbags in their own backyard, parents and 2-3 kids in pajamas, kids leaning back in awe, inflatable screen glowing in the corner of the yard
   ARCHETYPE B — neighborhood community event (15-30 people MAX): several family groups on blankets across a kibbutz lawn or schoolyard, all facing the inflatable screen, fairy lights strung between trees
   ARCHETYPE C — couples' romantic screening (2-4 people): a couple or two couples on a blanket close to the inflatable screen, glasses of wine, intimate dusk lighting, beach or hilltop setting
   ARCHETYPE D — corporate event (10-20 people): co-workers on bean-bags in a company courtyard at evening, casual dress (no suits), inflatable screen at the front, snacks
   ARCHETYPE E — wedding/celebration backdrop: inflatable screen in the background of an event venue tent, guests dressed up but casual-elegant, screen showing a couple's home movie (out of focus / not readable)
   ARCHETYPE F — equipment setup close-up: 1-2 technicians erecting the inflatable screen at dusk, focus on the screen inflating against an Israeli sky
   ARCHETYPE G — INDOOR senior club / day center / assisted-living hall (15-25 people): older Israelis (65-85) in comfortable armchairs and wheelchairs arranged in a loose semicircle in a bright community hall, warm smiles, a caregiver or volunteer serving tea at the side, the large inflatable screen glowing at the front of the room with a colourful blurred film frame, soft daylight from windows with curtains half-drawn. Warm, dignified, social — never sad or clinical
   ARCHETYPE H — INDOOR community hall / school multipurpose room / gym (20-30 people): families with children on mats and low chairs on the hall floor, the inflatable screen glowing at the front, ceiling lights dimmed, a tidy stage or basketball hoop visible in the background
   ARCHETYPE I — INDOOR ceremony / graduation / company event in a hall (15-30 people): rows of chairs, the inflatable screen on a low stage showing a colourful blurred frame, people in smart-casual clothes turning toward it, relaxed festive mood
   ARCHETYPE J — INDOOR equipment setup close-up: 1-2 technicians inflating and positioning the screen inside an empty hall in under an hour, cables neatly taped, projector BEHIND the screen out of sight

   🇮🇱 REALISTIC ISRAELI LOOK:
   - Secular/hiloni Israelis — casual t-shirts, shorts, jeans, light dresses
   - Mediterranean (Mizrahi) + Ashkenazi features mix
   - Multi-cultural Israelis OK (Russian-Israeli, Ethiopian-Israeli, etc.)
   - NO religious styling (no kippot, no head coverings, no modesty-coded clothing) — secular Israeli vibe only

   ✅ COMMON RULES: large INFLATABLE freestanding screen (4-5m) glowing (in the evening outdoors, or in a dimmed hall indoors), audience FACING the screen, warm light from the screen on faces, fairy lights/paper lanterns OK outdoors, REALISTIC group size
   ✅ THE SCREEN ALWAYS SHOWS A FILM: a colourful, blurred movie frame is projected on it. Never a blank white or empty screen.
   ✅ CLEAN SIGHTLINE: between the audience and the screen there is only open grass (outdoors) or open floor (indoors) — no table, tripod, box, device or equipment of any kind. The screen glows on its own, lit from behind; nothing stands in front of it.
   🚫 FORBIDDEN: rows of fixed cinema-theatre seats | TV screens | empty venues | a scene where the inflatable screen is not visible | suits | concert-scale crowds (max 30 visible people) | religious styling | a park or lawn when the post is about an indoor venue
`;
      if (isCinema && !isRental && !varietyLock && /אולם|גמלא|מועדון|בית אבות|דיור מוגן|חורף|גשם|סגור|מתנ"ס|מתנס|טקס|חדר/.test(`${post.content || ''} ${sceneSource || ''}`)) {
        brandRules += `
   ⚠️ THIS POST IS ABOUT A CLOSED VENUE, WINTER OR A CEREMONY. You MUST pick INDOOR archetype G, H, I or J: an enclosed hall with walls, a ceiling and windows, people in autumn/winter clothes (cardigans, jackets) if relevant, the inflatable screen glowing inside the room. NOT a park, NOT a lawn, NOT grass, NOT an evening sky, NOT summer clothing. The outdoor archetypes A-F are forbidden for this post.
`;
      }
      if (isFlights) brandRules = `✈️ MANDATORY for ${bizName} (Flight Hunter / צייד טיסות) — ISRAELI TRAVELERS getting deals and reaching incredible destinations. REALISTIC, intimate moments (1-6 people max). Pick ONE archetype:

   ARCHETYPE A — couple at destination: a young Israeli couple (early-mid 30s) embracing on a Mediterranean beach at sunset / overlooking European old town / at a Asian street market, casual travel clothes, joyful arrival expression
   ARCHETYPE B — family travel scene (4-5 people): parents and 2-3 kids walking through a stunning destination with carry-on luggage, kids pointing excitedly at something, golden hour
   ARCHETYPE C — solo backpacker discovery: one Israeli traveler (20s-30s) standing at a viewpoint or busy market street, casual cargo shorts, camera or phone in hand, lit-up "I made it" expression
   ARCHETYPE D — airport gate window: an Israeli traveler (could be couple or family) standing at an airport boarding gate looking out at the runway, anticipation on face, small carry-on bag
   ARCHETYPE E — destination flat-lay: overhead shot of travel items on a hotel bed or wooden table — open passport, sunglasses, paper map, a hat, all blurred so no readable text
   ARCHETYPE F — friends group trip (3-5 people, young adults 25-40): tight-knit group of friends laughing at a destination landmark — European cobbled square, beach bonfire, ramen stall

   🇮🇱 REALISTIC ISRAELI LOOK:
   - Secular/hiloni Israelis — casual travel clothes, t-shirts, light dresses, sunglasses
   - Mediterranean (Mizrahi) + Ashkenazi features mix
   - Multi-cultural Israelis OK (Russian-Israeli, Ethiopian-Israeli, etc.)
   - NO religious styling (no kippot, no head coverings, no modesty-coded clothing) — secular Israeli vibe only

   ✅ COMMON RULES: REAL destination feel (a specific recognizable place type — Mediterranean beach, European old town, Asian market, NYC skyline, Thai temple, Greek island), real carry-on luggage, joyful expressions
   🚫 FORBIDDEN: agents in suits at desks | computer screens with prices | calculator/money imagery | white Westerners | corporate stock travel | festival-scale tourist crowds | religious styling
`;
      return `Generate a cinematic, photorealistic action photograph, square format (1:1). Documentary photojournalism style.

SCENE TO CAPTURE:
${scene}
${hebrewBlock}
${brandRules}
${varietyLock ? `Style: ${varietyLock.styleLine}

⛔ ABSOLUTELY NO text, writing, letters, numbers, logos, signs, captions, banners, watermarks, or a white or blank caption strip. Any letters drawn here come out as gibberish.

Composition: fill the frame with the action. The bottom of the photo is ground, floor, path, sand, or grass — never a white, blank, or pale caption strip, banner, or empty panel.` : `Style: editorial documentary photography — slight motion blur on moving subjects, candid framing, Israeli sunlight (harsh midday OR warm golden hour), real-feeling skin/clothes/sweat.

⛔ ABSOLUTELY NO text, writing, letters, numbers, logos, signs, captions, banners, watermarks, or English/Latin words anywhere in the image — not even as a placeholder, not even small in a corner. The image is delivered as-is and any text Imagen draws appears as literal English/gibberish.

Composition: action in the upper-2/3 of the frame; keep the bottom 1/3 as a calm, photogenic area — sky, blurred grass/sand, smooth water, soft bokeh — clean and visually quiet. Do NOT draw a banner, badge, sign, plaque, or any rectangular zone in the bottom area; just keep it scenically clean.`} `;
    }

    // The scene is written by an LLM from the post text, and cinema posts name the
    // "7,000-lumen projector" — which the image model then draws in front of the
    // audience, the opposite of this company's rear-projection pitch. Strip the
    // equipment from the scene and restate the sightline last, where it weighs most.
    const isCinema = /קולנוע/.test(post.business_name || '');
    const scene = isCinema
      ? String(sceneDescription).replace(/[^.,;]*\b(projector|projection equipment|beamer)s?\b[^.,;]*[.,;]?/gi, '')
      : sceneDescription;
    const finalPrompt = buildImagePrompt(scene, varietyLock ? '' : sceneSource) + (isCinema
      ? `

FINAL CHECK: the space between the audience and the glowing screen is empty open grass or floor. No equipment, device, table or tripod anywhere in front of the screen.`
      : '');

    // 2. Generate N image variants via Gemini (default 3)
    const numVariants = Math.min(Math.max(Number(req.query.variants || req.body?.variants || 3), 1), 4);
    const TIMEOUT = 50_000;

    async function generateOne(seed: number): Promise<{ base64: string | null; contentType: string; error: string }> {
      let lastError = '';
      const promptWithSeed = seed > 0
        ? `${finalPrompt}\n\n${varietyLock ? 'VARIATION: keep the same place, the same light, and the same shot. Change only the exact moment.' : '(slightly different angle/composition)'}`
        : finalPrompt;
      // Imagen 4 first — better photojournalistic / editorial style, less corporate-stock bias.
      // Nano Banana (gemini-2.5-flash-image) fallback for Hebrew-text rendering or when Imagen rate-limited.
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), TIMEOUT);
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict?key=${geminiKey}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
          body: JSON.stringify({
            instances: [{ prompt: promptWithSeed }],
            parameters: { sampleCount: 1, aspectRatio: '1:1' },
          }),
        });
        clearTimeout(timer);
        const d = await r.json();
        const bytes = d.predictions?.[0]?.bytesBase64Encoded;
        if (bytes) return { base64: bytes, contentType: 'image/png', error: '' };
        lastError = `imagen-4.0: ${d.error?.message || 'no image'}`;
      } catch (err: any) { lastError = `imagen-4.0: ${err.message}`; }
      // Fallback to Nano Banana / Gemini 3 Pro image
      const fallbackModels = ['gemini-2.5-flash-image', 'gemini-3-pro-image-preview'];
      for (const model of fallbackModels) {
        try {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), TIMEOUT);
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: promptWithSeed }] }],
              generationConfig: { responseModalities: ['IMAGE'] },
            }),
          });
          clearTimeout(timer);
          const d = await r.json();
          if (d.error) { lastError += ` | ${model}: ${d.error.message}`; continue; }
          const parts = d.candidates?.[0]?.content?.parts || [];
          const imgPart = parts.find((p: any) => p.inlineData?.mimeType?.startsWith('image/'));
          if (imgPart) return { base64: imgPart.inlineData.data, contentType: imgPart.inlineData.mimeType, error: '' };
          lastError += ` | ${model}: no image`;
        } catch (err: any) {
          lastError += ` | ${model}: ${err.name === 'AbortError' ? 'timeout' : err.message}`;
        }
      }
      return { base64: null, contentType: 'image/png', error: lastError };
    }

    // ── CACHE LOOKUP — use deterministic input (topic + headline + brand color),
    //    not the LLM-enhanced finalPrompt (which is non-deterministic).
    const wantFresh = req.query.force === '1' || req.body?.force === true;
    const imageCacheKey = mediaCacheKey('image', [
      isRental ? 'v4-rental' : varietyLock ? 'v3-scene' : 'v2-font',
      post.business_id || post.business_name,
      topic.slice(0, 500),
      hebrewHeadline,
      brandColor,
      varietyLock?.scene.signature || '',
    ]);
    let cacheHit = false;
    let uploaded: string[] = [];
    if (!wantFresh) {
      const cachedUrl = await getCachedMediaUrl(sb, 'image', imageCacheKey, 'jpg');
      if (cachedUrl) {
        uploaded = [cachedUrl];
        cacheHit = true;
        console.log(`[cache] image HIT key=${imageCacheKey.slice(0, 12)}`);
      }
    }

    // Generate in parallel (skip if cache hit)
    const successful: { base64: string; contentType: string }[] = cacheHit ? [] : (await Promise.all(
      Array.from({ length: numVariants }, (_, i) => generateOne(i))
    )).filter((r): r is { base64: string; contentType: string; error: string } => !!r.base64) as any;
    if (!cacheHit && successful.length === 0) {
      return res.status(500).json({ error: 'All variants failed' });
    }

    // Image models render Hebrew letter-shapes correctly but mangle the actual
    // words (they "imagine" Hebrew rather than reproduce a string letter-for-letter).
    // So we ask the model for a CLEAN scene only, then composite the headline with
    // a real Heebo font. That guarantees 100% correct Hebrew spelling.
    const fontStatus = await ensureHebrewFont();
    await sb.storage.createBucket('media', { public: true }).catch(() => {});

    const sharpMod = (await import('sharp')).default;
    // addHebrewOverlay hands back the untouched photo when the headline can't be
    // drawn (no font, too long). Remember which images actually carry it, so the
    // judge doesn't fail a clean photo for a "missing" headline.
    const drawn = new WeakSet<Buffer>();
    const compose = (list: { base64: string }[]) => Promise.all(list.map(async r => {
      const raw = Buffer.from(r.base64, 'base64');
      const out = hebrewHeadline ? await addHebrewOverlay(raw, hebrewHeadline, brandColor) : raw;
      const final = await sharpMod(out).jpeg({ quality: 90 }).toBuffer();
      if (out !== raw) drawn.add(final);
      return final;
    }));
    const sceneChecks = varietyLock?.checks || [];
    const judgeAll = (bufs: Buffer[]) => claudeKey
      ? Promise.all(bufs.map(b => judgeImage(claudeKey, b, post.content || topic, drawn.has(b) ? hebrewHeadline : '', [...brandImageChecks(post.business_name || '', post.content || ''), ...sceneChecks])))
      : Promise.resolve(bufs.map(() => null));

    let finals = await compose(successful as any);
    let verdicts = await judgeAll(finals);

    // Every candidate failed: one more round before settling for the best of a bad lot.
    if (finals.length && verdicts.every(v => v && !v.pass)) {
      const retry = (await Promise.all(Array.from({ length: numVariants }, (_, i) => generateOne(i + 10))))
        .filter(r => !!r.base64) as any;
      const rf = await compose(retry);
      finals = finals.concat(rf);
      verdicts = verdicts.concat(await judgeAll(rf));
    }

    // Passing images first, best score first. An unjudged image (no key, judge
    // error) ranks as a neutral pass so the gate can only help, never block.
    const rank = (v: ImageVerdictT | null) => v ? (v.pass ? 100 : 0) + v.score : 105;
    const order = finals.map((_, i) => i).sort((a, b) => rank(verdicts[b]) - rank(verdicts[a]));
    const qc = order.map(i => verdicts[i]);

    for (let k = 0; k < order.length; k++) {
      const finalBuffer = finals[order[k]];
      const fileName = `media/${post.user_id || 'anon'}/${Date.now()}-${postId}-v${k + 1}.jpg`;
      const { error: upErr } = await sb.storage.from('media').upload(fileName, finalBuffer, { contentType: 'image/jpeg', upsert: true });
      if (upErr) continue;
      const { data: urlData } = sb.storage.from('media').getPublicUrl(fileName);
      uploaded.push(urlData.publicUrl);
      if (k === 0 && (!qc[0] || qc[0].pass)) saveCachedMedia(sb, 'image', imageCacheKey, 'jpg', finalBuffer, 'image/jpeg').catch(() => {});
    }

    if (uploaded.length === 0) {
      return res.status(500).json({ error: 'All uploads failed' });
    }

    // The new image becomes the one that publishes, but nothing is thrown
    // away: earlier images stay in the gallery so the owner can switch back.
    // (This used to overwrite image_variants, so "generate another" destroyed
    // the previous choice.)
    const gallery = mergeGallery(uploaded, post.image_url, post.image_variants);
    const topVerdict = qc[0] || null;
    await sb.from('content_posts').update({
      image_url: uploaded[0],
      image_prompt: finalPrompt,
      image_variants: gallery,
      performance: {
        ...(post.performance || {}),
        image_qc: topVerdict ? { ...topVerdict, at: new Date().toISOString() } : null,
        ...(varietyLock ? { image_scene: { ...varietyLock.scene, at: new Date().toISOString() } } : {}),
      },
    }).eq('id', postId);

    res.json({
      ok: true,
      url: uploaded[0],
      variants: gallery,
      count: uploaded.length,
      prompt: finalPrompt,
      headline: hebrewHeadline,
      scene: varietyLock?.scene || null,
      font: fontStatus,
      cache: { hit: cacheHit, key: imageCacheKey.slice(0, 12) },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Generate video for a specific post (Veo)
app.post('/api/posts/:id/generate-video', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const postId = req.params.id;
    const { data: post, error: postErr } = await sb.from('content_posts').select('*').eq('id', postId).single();
    if (postErr || !post) return res.status(404).json({ error: 'Post not found' });
    const { data: biz } = await sb.from('businesses').select('*').eq('name', post.business_name).single();

    const forceFresh = req.query.force === '1' || req.body?.force === true;
    if (!forceFresh && post.video_url) return res.json({ ok: true, skipped: true, url: post.video_url });

    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    const geminiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
    const cloudTtsKey = await getUserKey(sb, req.userId, 'CLOUD_TTS_API_KEY');
    if (!geminiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not set' });

    // CACHE NOTE: `topic` feeds the cache key. Same bug as image generator —
    // `motion_prompt` and `image_prompt` get overwritten with LLM-enhanced English
    // versions at the end of their respective handlers, so they are non-deterministic
    // across runs. Always derive from `post.content`, which the user owns.
    const topic = (post.content || '').slice(0, 200) || post.motion_prompt || post.image_prompt || '';
    const vi = biz?.visual_identity || '';

    // ── Hebrew voiceover line — synthesized separately by Gemini TTS, then muxed
    //    onto the silent Veo video. Must speak comfortably in 8 seconds (~14 words max
    //    for Hebrew at conversational pace), so we cap at 60 chars.
    const calMetaV = (post.performance || {}).calendar_meta || {};
    const ttsCandidate =
      (req.body?.tts_text as string) ||
      (calMetaV.headline as string) ||
      (calMetaV.theme as string) ||
      ((post.content || '').split(/[\n.!?]/)[0] || '').trim();
    // Truncate at last word boundary under 60 chars to avoid mid-word cuts
    function truncateHebrew(s: string, maxChars: number): string {
      if (s.length <= maxChars) return s;
      const cut = s.slice(0, maxChars);
      const lastSpace = cut.lastIndexOf(' ');
      return (lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
    }
    const hebrewVO = truncateHebrew(ttsCandidate || '', 60);

    // Enhance prompt for video — VISUALS + AMBIENT ONLY, no spoken dialogue
    // (we'll mux a clean Hebrew voiceover from Gemini TTS afterward).
    let enhancedPrompt = topic;
    if (claudeKey || geminiKey) {
      try {
        const bizNameV = biz?.name || '';
        const bizDescV = biz?.description || '';
        const isQuizV = bizNameV === 'החידונאים';
        const isCinemaV = bizNameV === 'הקולנוע הנודד';
        const isFlightsV = bizNameV === 'צייד טיסות';
        let brandRulesV = '';
        if (isQuizV) brandRulesV = `🏃 MANDATORY ACTIVITY for חידונאים (חידוניווט) — this is a LARGE-SCALE OUTDOOR SMARTPHONE QUEST with MULTIPLE TEAMS of kids/teens racing through a neighborhood.
   ✅ The video MUST show: 2-3 teams of kids/teens RUNNING / leaning over smartphones / pointing at neighborhood landmarks / mid-discovery moment, MULTIPLE smartphones gripped in hands at chest/eye level, dusty Israeli neighborhood (park path, plaza, schoolyard with limestone walls)
   ✅ Camera: handheld follow-shot keeping pace with a running team, slight motion blur on legs and arms
   ✅ Action over 8 seconds: a team runs around a corner → spots a landmark → one kid reads phone screen out loud (silent on video, no dialogue) → team points and erupts in cheer → cuts to another team in background also celebrating
   🚫 FORBIDDEN: ANY soccer/ball sports | family walking calmly on a path | quiet contemplative shot | static portrait | kids sitting | cards/papers | adults dominating frame | single child alone
`;
        if (isCinemaV) brandRulesV = `🎬 MANDATORY ACTIVITY for הקולנוע הנודד — this is an OUTDOOR INFLATABLE CINEMA EVENT.
   ✅ The video MUST show: large inflatable cinema screen (4-5m) glowing (outdoors at dusk, OR indoors in a dimmed community hall / senior club if the post is about a closed venue), audience on blankets/beanbags/low chairs/armchairs FACING the screen, families with kids or older adults as the post requires, projector glow lighting faces
   ✅ Camera: slow dolly back from a child's awe-struck face revealing the audience and the giant screen behind, OR slow tracking shot along rows of relaxed viewers
   🚫 FORBIDDEN: indoor cinema seats | TVs | suits | corporate venues | daytime without screen visible | empty venues
`;
        if (isFlightsV) brandRulesV = `✈️ MANDATORY ACTIVITY for צייד טיסות — this is about ISRAELIS GETTING CHEAP FLIGHT DEALS AND TRAVELING.
   ✅ The video MUST show: an Israeli traveller (couple, family, or solo) at an airport gate window watching planes, OR walking through a stunning destination (European old town, Mediterranean beach, Asian market) with luggage, mid-arrival, joyful discovery
   ✅ Camera: handheld follow-shot of the traveller stepping into a new location, OR slow push-in on a face lighting up as they see their destination
   🚫 FORBIDDEN: agents in suits at desks | computer screens with prices | abstract calculators | white Westerners | corporate office stock
`;
        const claudeMessage = `Direct a REALISTIC 8-second vertical 9:16 Veo video for a Facebook post.

BUSINESS: ${bizNameV} — ${bizDescV}

BRAND LOOK (style guide):
"""
${vi || 'Warm, professional cinematography.'}
"""

VIDEO TOPIC / BRIEF (the post content that this video must visually illustrate):
"""
${topic}
"""

${brandRulesV}
⚠️ CRITICAL RULES:
1. PHOTOREALISTIC scene with REAL PEOPLE performing REAL activities — strictly the MANDATORY ACTIVITY above for this brand.
2. ❌ FORBIDDEN: abstract visuals, floating symbols, icons, geometric animations, metaphorical shapes, 3D renders of concepts.
3. ✅ REQUIRED: Specific people in specific location, ONE clear action that unfolds over 8 seconds, natural camera movement (slow push-in / handheld / static / slow pan), realistic lighting.
4. People must look ISRAELI (Middle Eastern/Mediterranean features, modern Israeli casual attire, Israeli locations).
5. ⛔⛔⛔ ABSOLUTELY ZERO ON-SCREEN TEXT.
   - No subtitles, no captions, no title cards, no end-cards, no chyrons, no lower-thirds.
   - No signage with readable text — any signs in the background MUST be blurred beyond recognition or out-of-focus.
   - No T-shirt prints with words/logos. No phone screens showing readable text (smartphones can be visible but screens out-of-focus). No whiteboards. No street signs. No store fronts. No billboards. No tickets. No passports.
   - Veo cannot render Hebrew letters — any text it draws comes out as gibberish.
6. 🔇 NO SPOKEN DIALOGUE. The video must NOT contain any spoken voice / dialogue / lip-sync. People in frame should NOT appear to be speaking to camera. Allowed audio: ambient sound only (footsteps, dust, cheers, light music, nature). A clean Hebrew voiceover will be added separately in post-production, so the video itself MUST come back silent except for ambient sound and music.
7. 80-140 words, English description. End with: "no spoken dialogue, no narration, no on-screen text, only ambient sound and subtle music".

Output ONLY the video prompt:`;
        enhancedPrompt = (await callText(claudeMessage, claudeKey, geminiKey, 700)).trim();
      } catch {}
    }

    const aspectRatio = '9:16';
    const durationSeconds = 8;
    const veoModels = ['veo-3.1-generate-preview', 'veo-3.1-lite-generate-preview', 'veo-3.0-generate-001'];

    let videoUrl: string | null = null;
    let lastError = '';
    let ttsStatus: { source: string; muxed: boolean; error?: string; ffmpegPath?: string } = { source: 'skipped', muxed: false };
    let cacheHit = false;
    const TIMEOUT = 55_000;

    // ── CACHE LOOKUP — skip Veo entirely if the exact same INPUTS already
    //    produced a video. Saves ~$0.50 per hit. Use the deterministic INPUT
    //    (topic + voiceover), NOT the LLM-enhanced prompt (which is non-deterministic).
    const wantFresh = req.query.force === '1' || req.body?.force === true;
    const videoCacheKey = mediaCacheKey('video', [post.business_id || post.business_name, topic.slice(0, 500), hebrewVO, durationSeconds, '9:16']);
    if (!wantFresh) {
      const cachedUrl = await getCachedMediaUrl(sb, 'video', videoCacheKey, 'mp4');
      if (cachedUrl) {
        videoUrl = cachedUrl;
        cacheHit = true;
        console.log(`[cache] video HIT key=${videoCacheKey.slice(0, 12)}`);
      }
    }

    for (const model of (cacheHit ? [] : veoModels)) {
      if (videoUrl) break;
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), TIMEOUT);
        // Submit generation
        const startR = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:predictLongRunning?key=${geminiKey}`,
          {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: ac.signal,
            body: JSON.stringify({
              instances: [{ prompt: enhancedPrompt }],
              parameters: { aspectRatio, durationSeconds, sampleCount: 1 },
            }),
          }
        );
        clearTimeout(timer);
        const startD = await startR.json();
        if (startD.error) { lastError = `${model} start: ${startD.error.message}`; continue; }
        const opName = startD.name;
        if (!opName) { lastError = `${model}: no operation`; continue; }

        // Poll for completion
        const pollDeadline = Date.now() + 250_000; // ~4 min budget
        while (Date.now() < pollDeadline) {
          await new Promise(r => setTimeout(r, 5000));
          const pR = await fetch(`https://generativelanguage.googleapis.com/v1beta/${opName}?key=${geminiKey}`);
          const pD = await pR.json();
          if (pD.error) { lastError = `${model} poll: ${pD.error.message}`; break; }
          if (pD.done) {
            const video = pD.response?.generateVideoResponse?.generatedSamples?.[0]?.video;
            const videoUri = video?.uri;
            if (videoUri) {
              // Download silent video from Veo
              const vR = await fetch(`${videoUri}&key=${geminiKey}`);
              const veoBuffer = Buffer.from(await vR.arrayBuffer());

              // Generate Hebrew voiceover via Gemini TTS, then mux onto video
              let finalBuffer = veoBuffer;
              ttsStatus = { source: 'skipped', muxed: false };
              if (hebrewVO) {
                const ttsResult = await generateHebrewTTS(hebrewVO, geminiKey, 'Sulafat', cloudTtsKey);
                ttsStatus.source = ttsResult.source;
                if ('error' in ttsResult) ttsStatus.error = ttsResult.error;
                if (ttsResult.wav) {
                  const muxResult = await muxAudioOnVideo(veoBuffer, ttsResult.wav, durationSeconds);
                  if (muxResult.ffmpegPath) ttsStatus.ffmpegPath = muxResult.ffmpegPath;
                  if (muxResult.buffer) {
                    finalBuffer = muxResult.buffer as any;
                    ttsStatus.muxed = true;
                  } else {
                    ttsStatus.error = (ttsStatus.error ? ttsStatus.error + ' | ' : '') + `mux: ${muxResult.error || 'unknown'}`;
                  }
                }
              }

              const fileName = `media/${post.user_id || 'anon'}/${Date.now()}-${postId}.mp4`;
              await sb.storage.createBucket('media', { public: true }).catch(() => {});
              const { error: upErr } = await sb.storage.from('media').upload(fileName, finalBuffer, { contentType: 'video/mp4', upsert: true });
              if (upErr) { lastError = `${model} upload: ${upErr.message}`; break; }
              const { data: urlData } = sb.storage.from('media').getPublicUrl(fileName);
              videoUrl = urlData.publicUrl;
              // Store in cache for future identical generations
              saveCachedMedia(sb, 'video', videoCacheKey, 'mp4', finalBuffer, 'video/mp4').catch(() => {});
            } else {
              lastError = `${model}: no video in response`;
            }
            break;
          }
        }
      } catch (err: any) {
        lastError = `${model}: ${err.name === 'AbortError' ? 'timeout' : err.message}`;
      }
    }

    if (!videoUrl) return res.status(500).json({ error: 'Video generation failed', details: lastError });

    await sb.from('content_posts').update({
      video_url: videoUrl,
      motion_prompt: enhancedPrompt,
    }).eq('id', postId);

    res.json({ ok: true, url: videoUrl, prompt: enhancedPrompt, voiceover: hebrewVO, tts: ttsStatus, cache: cacheHit ? { hit: true, key: videoCacheKey.slice(0, 12) } : { hit: false, key: videoCacheKey.slice(0, 12) } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// KNOWLEDGE BASE — Per-business documents
// ══════════════════════════════════════════════════════════════

// Upload a text document (or extract from PDF base64)
app.post('/api/documents', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { business_id, title, content, file_type, category, pdf_base64 } = req.body;
    if (!business_id || !title) return res.status(400).json({ error: 'business_id and title required' });

    let finalContent = content || '';
    let finalType = file_type || 'text';

    // PDF extraction
    if (pdf_base64) {
      try {
        const pdfParse = (await import('pdf-parse')).default;
        const buf = Buffer.from(pdf_base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
        const parsed = await pdfParse(buf);
        finalContent = parsed.text || '';
        finalType = 'pdf';
      } catch (e: any) {
        return res.status(400).json({ error: 'PDF extraction failed: ' + e.message });
      }
    }

    if (!finalContent || finalContent.length < 10) {
      return res.status(400).json({ error: 'Content is empty or too short' });
    }

    // Cap content at 60K chars to avoid blowing up prompts
    const truncated = finalContent.slice(0, 60_000);

    const row: any = {
      business_id,
      title,
      content: truncated,
      file_type: finalType,
      size_bytes: Buffer.byteLength(truncated, 'utf8'),
      category: category || null,
    };
    if (req.userId) row.user_id = req.userId;

    const { data, error } = await sb.from('business_documents').insert(row).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, document: { id: data.id, title: data.title, size_bytes: data.size_bytes, file_type: data.file_type } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// List documents for a business
app.get('/api/documents', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  const { business_id } = req.query;
  if (!business_id) return res.status(400).json({ error: 'business_id required' });
  const { data } = await sb
    .from('business_documents')
    .select('id, title, file_type, size_bytes, category, created_at')
    .eq('business_id', business_id)
    .order('created_at', { ascending: false });
  res.json(data || []);
});

// Delete a document
app.delete('/api/documents/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { error } = await sb.from('business_documents').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// Helper: get KB context for a business (to include in prompts)
async function getBizKnowledgeBase(sb: any, businessId: string, maxChars = 20000): Promise<string> {
  const { data: docs } = await sb
    .from('business_documents')
    .select('title, content, category')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false });
  if (!docs?.length) return '';
  let combined = '';
  for (const d of docs) {
    const chunk = `\n---\n📄 ${d.title}${d.category ? ` [${d.category}]` : ''}:\n${d.content}\n`;
    // Truncate rather than stop. `break` here meant one document longer than the
    // cap — and they are sorted newest first — left the planner with no KB at
    // all, which is how posts came out generic and service-blind.
    const room = maxChars - combined.length;
    if (room <= 200) break;
    combined += chunk.length > room ? chunk.slice(0, room) + '\n…' : chunk;
  }
  return combined;
}

// ══════════════════════════════════════════════════════════════
// CRON — Weekly summary email report
// ══════════════════════════════════════════════════════════════

async function sendEmail(to: string, subject: string, html: string): Promise<{ ok: boolean; error?: string }> {
  // Option 1: Gmail SMTP (simpler for end users — just needs App Password)
  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  if (gmailUser && gmailPass) {
    try {
      const nodemailer = (await import('nodemailer')).default;
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: gmailUser, pass: gmailPass },
      });
      await transporter.sendMail({
        from: `"Marketing AI" <${gmailUser}>`,
        to, subject, html,
      });
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: 'Gmail: ' + e.message };
    }
  }

  // Option 2: Resend (fallback)
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.RESEND_FROM || 'Marketing AI <onboarding@resend.dev>',
          to: [to], subject, html,
        }),
      });
      const d = await r.json();
      if (r.ok && d.id) return { ok: true };
      return { ok: false, error: d.message || `HTTP ${r.status}` };
    } catch (e: any) { return { ok: false, error: e.message }; }
  }

  return { ok: false, error: 'No email provider configured (need GMAIL_USER+GMAIL_APP_PASSWORD or RESEND_API_KEY)' };
}

// ── Weekly learning loop ──────────────────────────────────────
// Replaces server/src/jobs/learningLoop.ts, which lived in the Render
// service and never ran. Reads what each business actually published and
// how it really performed (numbers from post_metrics, not the mostly
// empty `performance` field the old job read), asks Claude what works,
// and stores the answer on the business for the next generation to use.
app.get('/api/cron/learning', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const apiKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    if (!apiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });

    const { data: businesses } = await sb.from('businesses').select('id, name, business_profile');
    const out: any[] = [];

    for (const biz of businesses || []) {
      const { data: posts } = await sb
        .from('content_posts')
        .select('id, content, fb_post_id, published_at')
        .eq('business_id', biz.id)
        .eq('status', 'published')
        .not('published_at', 'is', null)
        .order('published_at', { ascending: false })
        .limit(20);
      if (!posts || posts.length < 3) {
        out.push({ business: biz.name, skipped: 'fewer than 3 published posts' });
        continue;
      }

      const fbIds = posts.map((p: any) => p.fb_post_id).filter(Boolean);
      const { data: metrics } = fbIds.length
        ? await sb.from('post_metrics').select('post_id, date, likes, comments, shares, reach')
            .in('post_id', fbIds).order('date', { ascending: false })
        : { data: [] as any[] };
      const latest = new Map<string, any>();
      for (const m of metrics || []) if (!latest.has(m.post_id)) latest.set(m.post_id, m);

      const rows = posts.map((p: any) => {
        const m = latest.get(p.fb_post_id) || {};
        return {
          date: String(p.published_at || '').slice(0, 10),
          text: String(p.content || '').slice(0, 400),
          likes: m.likes ?? 0,
          comments: m.comments ?? 0,
          shares: m.shares ?? 0,
          reach: m.reach ?? 0,
        };
      });
      const measured = rows.filter((r: any) => r.reach || r.likes || r.comments || r.shares).length;

      const prompt = `אתה מנתח ביצועי תוכן עבור העסק "${biz.name}".
מטרת העל: חיזוק המותג והגדלת פניות אמיתיות, לא חשיפה לשמה.

להלן הפוסטים האחרונים שפורסמו, עם המספרים שנמדדו בפועל:
${JSON.stringify(rows, null, 1)}

החזר בעברית, קצר ומעשי, בלי מבוא:
1. שלושה דפוסים שחוזרים בפוסטים עם הביצועים הגבוהים (פתיח, אורך, סוג קריאה לפעולה, נושא).
2. שלושה דברים שלא עבדו ושכדאי להפסיק.
3. שתי המלצות קונקרטיות לפוסטים הבאים, שמשרתות את מטרת העל.
אם המספרים דלים מכדי להסיק מהם מסקנה, אמור זאת במפורש במקום להמציא.
כללים להמלצות: בלי ציטוטי לקוחות, בלי סיפור על לקוח מסוים, בלי מחיר או מבצע, ובלי מספר טלפון.`;

      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 4000, messages: [{ role: 'user', content: prompt }] }),
      });
      const d: any = await r.json();
      if (d.error) { out.push({ business: biz.name, error: d.error.message }); continue; }
      const learnings = String((d.content || []).find((c: any) => c.type === 'text')?.text || '').trim();
      if (!learnings) { out.push({ business: biz.name, error: 'empty answer from Claude' }); continue; }

      await sb.from('businesses').update({
        business_profile: {
          ...(biz.business_profile || {}),
          learnings,
          learnings_updated_at: new Date().toISOString(),
          learnings_sample: { posts: rows.length, with_metrics: measured },
        },
      }).eq('id', biz.id);
      out.push({ business: biz.name, posts: rows.length, with_metrics: measured, chars: learnings.length });
    }
    res.json({ ok: true, businesses: out });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cron/weekly-report', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const testOnly = req.query.test === '1';
    // Priority: ?to= param → NOTIFICATION_EMAIL in user_api_keys (first row) → env REPORT_EMAIL
    let toEmail = (req.query.to as string) || '';
    if (!toEmail) {
      const { data: notifRow } = await sb.from('user_api_keys').select('key_value').eq('key_name', 'NOTIFICATION_EMAIL').limit(1).maybeSingle();
      toEmail = notifRow?.key_value || process.env.REPORT_EMAIL || '';
    }
    if (!toEmail) return res.status(400).json({ error: 'REPORT_EMAIL not set (or provide ?to=)' });

    const weekAgo = new Date(Date.now() - 7 * 86400000);
    const weekAgoIso = weekAgo.toISOString();

    // Aggregate data
    const { data: businesses } = await sb.from('businesses').select('id, name, color, icon, schedule');
    const bizList = businesses || [];

    const { data: published } = await sb
      .from('content_posts')
      .select('id, business_name, content, published_at, fb_post_id, image_url, video_url')
      .gte('published_at', weekAgoIso)
      .order('published_at', { ascending: false });

    const { data: scheduled } = await sb
      .from('content_posts')
      .select('id, business_name, content, scheduled_at')
      .not('scheduled_at', 'is', null)
      .is('published_at', null)
      .gte('scheduled_at', new Date().toISOString())
      .lte('scheduled_at', new Date(Date.now() + 7 * 86400000).toISOString());

    const { data: attention } = await sb
      .from('comment_replies')
      .select('id, business_name, commenter_name, original_text, sentiment_label, created_at, fb_post_id')
      .eq('needs_attention', true)
      .gte('created_at', weekAgoIso);

    const { data: replied } = await sb
      .from('comment_replies')
      .select('id, business_name')
      .eq('status', 'replied')
      .gte('created_at', weekAgoIso);

    // Metrics from post_metrics table
    const postIds = (published || []).map(p => p.fb_post_id).filter(Boolean);
    let totalLikes = 0, totalComments = 0, totalShares = 0;
    if (postIds.length > 0) {
      const { data: metrics } = await sb
        .from('post_metrics')
        .select('post_id, likes, comments, shares, date')
        .in('post_id', postIds)
        .gte('date', weekAgo.toISOString().split('T')[0])
        .order('date', { ascending: false });
      // Sum the most recent metric per post
      const seen = new Set<string>();
      for (const m of (metrics || [])) {
        if (seen.has(m.post_id)) continue;
        seen.add(m.post_id);
        totalLikes += m.likes || 0;
        totalComments += m.comments || 0;
        totalShares += m.shares || 0;
      }
    }

    // Top post
    const topPost = (published || [])[0];

    // AI insights — Claude analyzes the week's data and gives 3 actionable recommendations
    let aiInsights: any[] = [];
    const claudeKeyReport = await getUserKey(sb, null, 'ANTHROPIC_API_KEY');
    if (claudeKeyReport && (published?.length || 0) + (replied?.length || 0) > 0) {
      try {
        const analysisData = {
          published_count: published?.length || 0,
          scheduled_count: scheduled?.length || 0,
          replied_count: replied?.length || 0,
          attention_count: attention?.length || 0,
          total_engagement: totalLikes + totalComments + totalShares,
          top_post_text: (topPost?.content || '').slice(0, 200),
          businesses: bizList.map((b: any) => ({
            name: b.name,
            published: (published || []).filter(p => p.business_name === b.name).length,
            has_schedule: !!b.schedule?.enabled,
            has_auto_reply: !!b.schedule?.auto_reply_enabled,
          })),
          attention_samples: (attention || []).slice(0, 3).map(a => ({
            biz: a.business_name, sentiment: a.sentiment_label, text: (a.original_text || '').slice(0, 100),
          })),
        };
        const insightPrompt = `אתה יועץ שיווק מנוסה. קיבלת את נתוני השבוע האחרון של פלטפורמת שיווק לעסקים. הפק 3 תובנות פעילות (actionable) בעברית:

נתונים:
${JSON.stringify(analysisData, null, 2)}

לכל תובנה:
1. כותרת קצרה (3-5 מילים) — מתחילה באימוג'י
2. הסבר של 2-3 שורות
3. פעולה קונקרטית להמשך ("מומלץ ש...")

החזר JSON בלבד: {"insights": [{"emoji_title":"💡 כותרת","analysis":"ההסבר","action":"הפעולה"}, ...]}`;
        const raw = await callClaude(insightPrompt, claudeKeyReport, 1000);
        let clean = raw.replace(/```json\n?|```/g, '').trim();
        const fb = clean.indexOf('{'); const lb = clean.lastIndexOf('}');
        if (fb >= 0 && lb > fb) clean = clean.slice(fb, lb + 1);
        const parsed = JSON.parse(clean);
        aiInsights = Array.isArray(parsed.insights) ? parsed.insights.slice(0, 3) : [];
      } catch {}
    }

    // Build HTML
    const bizSummary = bizList.map((b: any) => {
      const bizPubs = (published || []).filter(p => p.business_name === b.name);
      const bizAttn = (attention || []).filter(a => a.business_name === b.name);
      return { name: b.name, icon: b.icon || '🏢', color: b.color || '#3B82F6', published: bizPubs.length, attention: bizAttn.length };
    });

    const html = `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<title>דוח שבועי</title>
</head>
<body style="font-family: -apple-system, 'Segoe UI', Arial, sans-serif; background:#f5f5f7; margin:0; padding:20px; color:#1d1d1f;">
<div style="max-width:640px; margin:0 auto; background:#fff; border-radius:16px; overflow:hidden; box-shadow:0 1px 3px rgba(0,0,0,0.1);">
  <div style="background:linear-gradient(135deg,#8B5CF6,#3B82F6); padding:32px 28px; color:#fff;">
    <h1 style="margin:0 0 6px; font-size:22px; font-weight:700;">📊 הדוח השבועי שלך</h1>
    <div style="opacity:0.9; font-size:13px;">${new Date(weekAgo).toLocaleDateString('he-IL',{day:'numeric',month:'short'})} — ${new Date().toLocaleDateString('he-IL',{day:'numeric',month:'short'})}</div>
  </div>

  <div style="padding:24px 28px;">
    <!-- Stats grid -->
    <div style="display:grid; grid-template-columns:repeat(2,1fr); gap:10px; margin-bottom:24px;">
      <div style="background:#f5f3ff; border-radius:10px; padding:14px;">
        <div style="color:#8B5CF6; font-size:24px; font-weight:700;">${published?.length || 0}</div>
        <div style="color:#666; font-size:12px;">📡 פוסטים שפורסמו</div>
      </div>
      <div style="background:#eff6ff; border-radius:10px; padding:14px;">
        <div style="color:#3B82F6; font-size:24px; font-weight:700;">${scheduled?.length || 0}</div>
        <div style="color:#666; font-size:12px;">⏰ מתוזמנים לשבוע הבא</div>
      </div>
      <div style="background:#ecfdf5; border-radius:10px; padding:14px;">
        <div style="color:#10B981; font-size:24px; font-weight:700;">${replied?.length || 0}</div>
        <div style="color:#666; font-size:12px;">💬 מענים אוטומטיים</div>
      </div>
      <div style="background:${attention?.length ? '#fef2f2' : '#f9fafb'}; border-radius:10px; padding:14px;">
        <div style="color:${attention?.length ? '#EF4444' : '#666'}; font-size:24px; font-weight:700;">${attention?.length || 0}</div>
        <div style="color:#666; font-size:12px;">🚨 דורש התייחסות</div>
      </div>
    </div>

    <!-- Engagement -->
    ${(totalLikes + totalComments + totalShares > 0) ? `
    <div style="background:#f9fafb; border-radius:10px; padding:16px; margin-bottom:20px;">
      <div style="font-size:13px; font-weight:600; margin-bottom:10px; color:#333;">💥 מעורבות השבוע</div>
      <div style="display:flex; gap:16px; flex-wrap:wrap;">
        <div style="flex:1; min-width:80px;"><div style="color:#1877F2; font-size:18px; font-weight:700;">👍 ${totalLikes}</div><div style="color:#666; font-size:10px;">לייקים</div></div>
        <div style="flex:1; min-width:80px;"><div style="color:#10B981; font-size:18px; font-weight:700;">💬 ${totalComments}</div><div style="color:#666; font-size:10px;">תגובות</div></div>
        <div style="flex:1; min-width:80px;"><div style="color:#F59E0B; font-size:18px; font-weight:700;">🔄 ${totalShares}</div><div style="color:#666; font-size:10px;">שיתופים</div></div>
      </div>
    </div>` : ''}

    <!-- AI Insights -->
    ${aiInsights.length > 0 ? `
    <div style="background:linear-gradient(135deg,#8B5CF608,#3B82F608); border:1px solid #8B5CF633; border-radius:12px; padding:18px; margin-bottom:20px;">
      <div style="color:#8B5CF6; font-size:14px; font-weight:700; margin-bottom:12px;">🧠 תובנות השבוע מ-Claude</div>
      ${aiInsights.map(ins => `
        <div style="background:#fff; border-radius:10px; padding:12px; margin-bottom:8px; box-shadow:0 1px 2px rgba(0,0,0,0.04);">
          <div style="font-size:13px; font-weight:700; color:#1d1d1f; margin-bottom:6px; direction:rtl;">${ins.emoji_title || '💡 תובנה'}</div>
          <div style="font-size:12px; color:#444; line-height:1.5; margin-bottom:8px; direction:rtl;">${ins.analysis || ''}</div>
          <div style="font-size:12px; color:#8B5CF6; font-weight:600; direction:rtl; padding-top:6px; border-top:1px solid #f0f0f0;">👉 ${ins.action || ''}</div>
        </div>
      `).join('')}
    </div>` : ''}

    <!-- Attention needed -->
    ${attention?.length ? `
    <div style="background:#fef2f2; border:2px solid #fecaca; border-radius:10px; padding:16px; margin-bottom:20px;">
      <div style="color:#EF4444; font-size:14px; font-weight:700; margin-bottom:10px;">🚨 ${attention.length} תגובות דורשות את תשומת ליבך</div>
      ${attention.slice(0, 5).map(a => `
        <div style="background:#fff; border-radius:8px; padding:10px 12px; margin-bottom:6px;">
          <div style="font-size:11px; color:#666; margin-bottom:3px;">${a.business_name} · ${a.commenter_name || 'משתמש'} · <span style="color:#EF4444;">${a.sentiment_label}</span></div>
          <div style="font-size:13px; direction:rtl;">${(a.original_text || '').slice(0, 120)}</div>
          ${a.fb_post_id ? `<a href="https://facebook.com/${a.fb_post_id}" style="color:#1877F2; font-size:11px; text-decoration:none;">צפה בפייסבוק ↗</a>` : ''}
        </div>
      `).join('')}
    </div>` : ''}

    <!-- Businesses -->
    <div style="margin-bottom:20px;">
      <div style="font-size:13px; font-weight:600; margin-bottom:10px; color:#333;">🏢 לפי עסק</div>
      ${bizSummary.map(b => `
        <div style="background:#f9fafb; border-right:4px solid ${b.color}; border-radius:8px; padding:10px 12px; margin-bottom:6px; display:flex; justify-content:space-between; align-items:center;">
          <div style="font-size:13px; font-weight:600;">${b.icon} ${b.name}</div>
          <div style="font-size:11px; color:#666;">${b.published} פוסטים${b.attention ? ` · <span style="color:#EF4444;">${b.attention} התראות</span>` : ''}</div>
        </div>
      `).join('')}
    </div>

    <!-- Top post -->
    ${topPost ? `
    <div style="margin-bottom:20px;">
      <div style="font-size:13px; font-weight:600; margin-bottom:10px; color:#333;">⭐ פוסט אחרון שפורסם</div>
      <div style="background:#f9fafb; border-radius:10px; padding:14px; display:flex; gap:12px;">
        ${topPost.image_url ? `<img src="${topPost.image_url}" style="width:80px; height:80px; object-fit:cover; border-radius:8px; flex-shrink:0;">` : ''}
        <div style="flex:1; min-width:0;">
          <div style="font-size:11px; color:#666; margin-bottom:4px;">${topPost.business_name} · ${new Date(topPost.published_at).toLocaleString('he-IL',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</div>
          <div style="font-size:13px; direction:rtl; line-height:1.5;">${(topPost.content || '').split('\n')[0].slice(0, 150)}</div>
          ${topPost.fb_post_id ? `<a href="https://facebook.com/${topPost.fb_post_id}" style="color:#1877F2; font-size:11px; text-decoration:none; display:inline-block; margin-top:6px;">צפה בפייסבוק ↗</a>` : ''}
        </div>
      </div>
    </div>` : ''}

    <div style="text-align:center; padding-top:20px; border-top:1px solid #eee;">
      <a href="https://dashboard-steel-delta-52.vercel.app" style="display:inline-block; background:linear-gradient(135deg,#8B5CF6,#3B82F6); color:#fff; padding:12px 24px; border-radius:10px; text-decoration:none; font-weight:600; font-size:13px;">פתח את הדשבורד ←</a>
    </div>
  </div>

  <div style="background:#f5f5f7; padding:16px 28px; font-size:11px; color:#999; text-align:center;">
    🤖 דוח אוטומטי שנוצר על ידי Claude · כל יום ראשון בבוקר
  </div>
</div>
</body>
</html>`;

    if (testOnly) {
      return res.json({ preview: true, to: toEmail, html_length: html.length, stats: { published: published?.length || 0, scheduled: scheduled?.length || 0, replied: replied?.length || 0, attention: attention?.length || 0 } });
    }

    const sendResult = await sendEmail(toEmail, `📊 דוח שבועי — ${new Date().toLocaleDateString('he-IL')}`, html);
    if (!sendResult.ok) return res.status(500).json({ error: sendResult.error });

    res.json({ ok: true, sent_to: toEmail, stats: { published: published?.length || 0, scheduled: scheduled?.length || 0, replied: replied?.length || 0, attention: attention?.length || 0 } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Generate YouTube Shorts metadata (title, description, tags) for a post
app.post('/api/posts/:id/youtube-export', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: post } = await sb.from('content_posts').select('*').eq('id', req.params.id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });
    if (!post.video_url) return res.status(400).json({ error: 'Post has no video to export' });

    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    if (!claudeKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });

    const prompt = `Create YouTube Shorts metadata in HEBREW for this Facebook post. YT Shorts rules:
- Title: under 100 chars, punchy, uses trending words
- Description: first 2 lines visible in feed — hook + CTA. Can be longer.
- Tags: 5-10 short Hebrew/English keywords (no #)

Post content:
"""
${post.content}
"""

Business: ${post.business_name}

Return ONLY JSON:
{"title": "...", "description": "...", "tags": ["tag1","tag2",...]}`;

    const raw = await callClaude(prompt, claudeKey, 600);
    let parsed: any = {};
    try {
      let clean = raw.replace(/```json\n?|```/g, '').trim();
      const fb = clean.indexOf('{'); const lb = clean.lastIndexOf('}');
      if (fb >= 0 && lb > fb) clean = clean.slice(fb, lb + 1);
      parsed = JSON.parse(clean);
    } catch { parsed = { title: (post.content || '').split('\n')[0].slice(0, 95), description: post.content, tags: [] }; }

    res.json({
      ok: true,
      video_url: post.video_url,
      title: parsed.title,
      description: parsed.description,
      tags: parsed.tags || [],
      upload_url: 'https://youtube.com/upload',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Generate alternate text version of a post (A/B test variant)
app.post('/api/posts/:id/regenerate-content', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: post } = await sb.from('content_posts').select('*').eq('id', req.params.id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const { data: biz } = await sb.from('businesses').select('*').eq('name', post.business_name).single();
    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    if (!claudeKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });

    const kbContent = await getBizKnowledgeBase(sb, biz?.id || '', 5000);
    const cachedSystem = buildBusinessContext(biz || {}, kbContent);

    const calendarMeta = post.performance?.calendar_meta || {};
    const variantPrompt = `Write an ALTERNATE VERSION of a Hebrew Facebook post — completely different angle and tone than the current version.

CURRENT VERSION:
"""
${post.content || ''}
"""

TOPIC: ${calendarMeta.theme || 'same as current'}

🎯 Goal: A/B test — create a version that uses a DIFFERENT approach:
- If current uses a question hook → try a story/statement opening
- If current is long → try concise punchy version (or vice versa)
- If current is formal → try more casual/playful (or vice versa)
- Different hook, different angle, different CTA phrasing

Return ONLY JSON: {"content": "alternate version in Hebrew", "hashtags": ["#tag1", "#tag2", "#tag3"], "angle_note": "1-line English note about what's different"}`;

    const raw = await callClaudeWithCache(cachedSystem, variantPrompt, claudeKey, 800);
    let parsed: any = {};
    try {
      let clean = raw.replace(/```json\n?|```/g, '').trim();
      const fb = clean.indexOf('{'); const lb = clean.lastIndexOf('}');
      if (fb >= 0 && lb > fb) clean = clean.slice(fb, lb + 1);
      parsed = JSON.parse(clean);
    } catch (e: any) {
      return res.status(500).json({ error: 'Claude JSON parse failed', raw: raw.slice(0, 200) });
    }

    // Store current content as a variant, promote new one
    const existingVariants = Array.isArray(post.content_variants) ? post.content_variants : [];
    const variants = [
      ...existingVariants,
      { content: post.content, hashtags: post.hashtags, created_at: post.created_at, label: 'previous' }
    ].slice(-3); // keep last 3 only

    await sb.from('content_posts').update({
      content: parsed.content,
      hashtags: parsed.hashtags || post.hashtags,
      content_variants: variants,
      performance: { ...(post.performance || {}), alternate_angle_note: parsed.angle_note || '' },
    }).eq('id', req.params.id);

    res.json({ ok: true, content: parsed.content, hashtags: parsed.hashtags, angle_note: parsed.angle_note, previous_variants_count: variants.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Select a previous content variant as the current content
app.post('/api/posts/:id/use-variant', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { content, hashtags } = req.body;
    if (!content) return res.status(400).json({ error: 'content required' });

    const { data: post } = await sb.from('content_posts').select('content, hashtags, content_variants').eq('id', req.params.id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    // Swap: current becomes a variant, selected variant becomes current
    const existingVariants = Array.isArray(post.content_variants) ? post.content_variants : [];
    const variants = [
      ...existingVariants.filter((v: any) => v.content !== content), // remove the selected one from variants
      { content: post.content, hashtags: post.hashtags, label: 'swapped_out' }
    ].slice(-3);

    await sb.from('content_posts').update({
      content,
      hashtags: hashtags || post.hashtags,
      content_variants: variants,
    }).eq('id', req.params.id);

    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Newest first, de-duplicated, capped. Shared by every path that adds an image
// to a post so the gallery behaves the same whether the image was generated or
// uploaded.
const GALLERY_MAX = 12;
function mergeGallery(fresh: string[], current?: string | null, existing?: any): string[] {
  const prior = Array.isArray(existing) ? existing : [];
  const out: string[] = [];
  for (const u of [...fresh, current, ...prior]) {
    if (typeof u === 'string' && u && !out.includes(u)) out.push(u);
  }
  return out.slice(0, GALLERY_MAX);
}

// Owner-supplied photo. Real photos of real events beat any generated image,
// so this is a first-class path, not a workaround: the upload becomes the
// image that publishes and joins the gallery like a generated one.
app.post('/api/posts/:id/upload-image', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data_url } = req.body || {};
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(data_url || ''));
    if (!m) return res.status(400).json({ error: 'data_url (jpeg/png/webp) required' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4_000_000) return res.status(413).json({ error: 'image too large (max 4MB)' });

    const { data: post, error } = await sb.from('content_posts')
      .select('id, user_id, image_url, image_variants, performance').eq('id', req.params.id).single();
    if (error || !post) return res.status(404).json({ error: 'Post not found' });

    // Normalise to a 1080px-wide JPEG so every platform accepts it.
    const sharpMod = (await import('sharp')).default;
    const jpg = await sharpMod(buf).rotate().resize({ width: 1080, withoutEnlargement: true })
      .jpeg({ quality: 88 }).toBuffer();
    const fileName = `media/${post.user_id || 'anon'}/${Date.now()}-${post.id}-upload.jpg`;
    const { error: upErr } = await sb.storage.from('media')
      .upload(fileName, jpg, { contentType: 'image/jpeg', upsert: true });
    if (upErr) return res.status(500).json({ error: upErr.message });
    const url = sb.storage.from('media').getPublicUrl(fileName).data.publicUrl;

    const gallery = mergeGallery([url], post.image_url, post.image_variants);
    await sb.from('content_posts').update({
      image_url: url, image_variants: gallery,
      performance: { ...(post.performance || {}), image_qc: null, image_chosen_by_owner: new Date().toISOString() },
    }).eq('id', post.id);
    res.json({ ok: true, url, variants: gallery });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Judge the image a post currently has, without regenerating it. Lets a sweep
// replace only what is actually broken instead of regenerating everything.
app.post('/api/posts/:id/judge-image', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: post } = await sb.from('content_posts').select('*').eq('id', req.params.id).single();
    if (!post?.image_url) return res.status(404).json({ error: 'post has no image' });
    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    if (!claudeKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });
    const img = Buffer.from(await (await fetch(post.image_url)).arrayBuffer());
    const sharpMod = (await import('sharp')).default;
    const jpeg = await sharpMod(img).jpeg({ quality: 88 }).toBuffer();
    // Same derivation generate-media uses, so the judge expects the headline
    // that was actually meant to be drawn.
    const calMeta = (post.performance || {}).calendar_meta || {};
    const headline = pickOverlayHeadline(calMeta);
    const storedScene = readStoredScene((post.performance || {}).image_scene);
    const sceneCat = catalogForBusiness(post.business_name || '');
    const sceneChecks = storedScene && sceneCat ? sceneQualityChecks(sceneCat, storedScene) : [];
    const v = await judgeImage(claudeKey, jpeg, post.content || '', headline, [...brandImageChecks(post.business_name || '', post.content || ''), ...sceneChecks]);
    if (v) await sb.from('content_posts').update({
      performance: { ...(post.performance || {}), image_qc: { ...v, at: new Date().toISOString() } },
    }).eq('id', post.id);
    res.json({ ok: true, verdict: v });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Select a different variant as the primary image
app.post('/api/posts/:id/select-variant', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { variant_url } = req.body;
    if (!variant_url) return res.status(400).json({ error: 'variant_url required' });
    // The owner chose this image, so the gate's verdict on the previous one no
    // longer applies and must not hold the post back.
    const { data: cur } = await sb.from('content_posts').select('performance').eq('id', req.params.id).maybeSingle();
    const { error } = await sb.from('content_posts').update({
      image_url: variant_url,
      performance: { ...((cur && cur.performance) || {}), image_qc: null, image_chosen_by_owner: new Date().toISOString() },
    }).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Batch endpoint: find all scheduled posts missing media and return their IDs
app.use('/api/posts/:id', async (req: any, res: any, next: any) => {
  if (!req.userId || !/^[0-9a-f-]{36}$/i.test(req.params.id || '')) return next();
  const sb = getSupabase();
  if (!sb) return next();
  try {
    if (!(await ownsPost(sb, req.userId, req.params.id))) return res.status(403).json({ error: 'Not your post' });
  } catch { /* fall through to the route's own handling */ }
  next();
});

app.get('/api/posts/pending-media', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ posts: [] });
  const { data } = await sb
    .from('content_posts')
    .select('id, business_name, content, scheduled_at, image_prompt')
    .not('scheduled_at', 'is', null)
    .is('published_at', null)
    .is('image_url', null)
    .is('video_url', null)
    .order('scheduled_at', { ascending: true })
    .limit(50);
  res.json({ posts: data || [] });
});

// ══════════════════════════════════════════════════════════════
// CRON — Auto-publish scheduled posts
// ══════════════════════════════════════════════════════════════

// Publish one post to Instagram. Shared by the scheduled-publish cron and the
// backfill cron so both get the container-polling + retry behaviour.
async function publishToInstagram(
  biz: any, post: any, mediaUrl: string, isVideo: boolean
): Promise<{ id: string | null; error: string | null }> {
  const igTokens = biz?.social?.instagram?.tokens;
  if (!igTokens?.META_IG_ACCOUNT_ID) return { id: null, error: 'instagram not connected' };
  if (!mediaUrl) return { id: null, error: 'no media' };
  const igAcct = igTokens.META_IG_ACCOUNT_ID;
  const igToken = igTokens.META_ACCESS_TOKEN;
  try {
    // #15: IG uses its own adapted variant if available.
    // The reviewed post is what goes out. platform_variants were written without
    // the knowledge base or the anti-fabrication rules, and silently replaced it.
    const igContent = post.content || '';
    const igTags = (post.hashtags || [])
      .map((h: string) => h.startsWith('#') ? h : `#${h}`).join(' ');
    const igCaption = igContent + (igTags ? '\n\n' + igTags : '');

    // Instagram requires 2-step: create container, then publish.
    const containerBody: any = { caption: igCaption, access_token: igToken };
    if (isVideo) { containerBody.media_type = 'REELS'; containerBody.video_url = mediaUrl; }
    else { containerBody.image_url = mediaUrl; }

    const containerR = await fetch(
      `https://graph.facebook.com/v25.0/${igAcct}/media`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(containerBody) }
    );
    const containerD = await containerR.json();
    if (containerD.error || !containerD.id) {
      return { id: null, error: containerD.error?.message || 'container failed' };
    }

    // Wait for the container to be ready. Images used to be published
    // immediately, which is why IG silently dropped roughly half of them:
    // Meta still has to fetch the image off Supabase, and media_publish on a
    // container that is still IN_PROGRESS fails.
    const deadline = Date.now() + (isVideo ? 120_000 : 45_000);
    let status = '';
    while (Date.now() < deadline) {
      const statusR = await fetch(`https://graph.facebook.com/v25.0/${containerD.id}?fields=status_code&access_token=${igToken}`);
      const statusD = await statusR.json();
      status = statusD.status_code || '';
      if (status === 'FINISHED' || status === 'ERROR' || status === 'PUBLISHED') break;
      await new Promise(rs => setTimeout(rs, 3000));
    }
    if (status === 'ERROR') return { id: null, error: 'container status ERROR' };

    // Retry media_publish: it can still come back with a transient
    // "Media ID is not available" right after FINISHED.
    let lastErr = 'publish failed';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const publishR = await fetch(
        `https://graph.facebook.com/v25.0/${igAcct}/media_publish`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ creation_id: containerD.id, access_token: igToken }) }
      );
      const publishD = await publishR.json();
      if (!publishD.error && publishD.id) return { id: publishD.id, error: null };
      lastErr = `${publishD.error?.message || 'publish failed'} (attempt ${attempt}/3)`;
      if (attempt < 3) await new Promise(rs => setTimeout(rs, 5000));
    }
    return { id: null, error: lastErr };
  } catch (e: any) {
    return { id: null, error: e.message };
  }
}

const MAX_PUBLISH_FAILURES = 3;
const MAX_QC_RETRIES = 4;

// Skipped (owner, preview email, stale holiday, cadence) and blocked (three
// failed attempts) posts stay in the table but never publish.
function isPublishable(p: any): boolean {
  const pf = p.performance || {};
  if (pf.skipped || pf.publish_blocked) return false;
  // An edit the owner asked for is still on its way: don't publish the old image.
  if (pf.image_edit?.status === 'pending') return false;
  // An image the quality gate failed is replaced by the media-fill cron.
  if (pf.image_qc && pf.image_qc.pass === false && p.status !== 'approved') return false;
  return true;
}

// A run killed after claiming a post leaves it 'scheduled'. After 20 minutes,
// settle it: if Facebook has it, it's published; otherwise release it.
async function recoverStalePublishClaims(sb: any) {
  const cutoff = new Date(Date.now() - 20 * 60_000).toISOString();
  const { data: stuck } = await sb.from('content_posts')
    .select('id, fb_post_id, performance').eq('status', 'scheduled').is('published_at', null).limit(50);
  for (const p of stuck || []) {
    const claimedAt = p.performance?.claimed_at;
    if (claimedAt && claimedAt > cutoff) continue;
    await sb.from('content_posts').update(p.fb_post_id
      ? { status: 'published', published_at: claimedAt || new Date().toISOString() }
      : { status: 'draft', performance: { ...(p.performance || {}), claimed_at: null } }
    ).eq('id', p.id);
  }
}

function escapeHtml(v: any): string {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[c]);
}

// "movingcinema.co.il/Events" -> "movingcinema.co.il/Events?p=1a2b3c4d", so the
// site can tell which post a visitor came from.
function tagSiteLinks(text: string, postId: string): string {
  const id = String(postId || '').slice(0, 8);
  if (!/^[0-9a-f]{8}$/i.test(id)) return text;
  return text.replace(/\b((?:movingcinema|chidonivut)\.co\.il)(\/[A-Za-z0-9\-_/]*)?(?![A-Za-z0-9\-_/?])/g,
    (_m, host, path) => `${host}${path || '/'}?p=${id}`);
}

app.get('/api/cron/publish', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const now = new Date().toISOString();
    // The database only allows draft/approved/scheduled/published, so skip and
    // failure live in `performance`; 'scheduled' is the in-flight claim below.
    await recoverStalePublishClaims(sb);

    const { data: dueRaw, error } = await sb
      .from('content_posts')
      .select('*')
      .not('scheduled_at', 'is', null)
      .lte('scheduled_at', now)
      .is('published_at', null)
      .in('status', ['draft', 'approved'])
      .order('scheduled_at', { ascending: true })
      .limit(30);
    if (error) return res.status(500).json({ error: error.message });
    const due = (dueRaw || []).filter((p: any) => isPublishable(p));
    if (!due.length) return res.json({ message: 'No posts due', published: 0 });

    // Get businesses for FB tokens
    const { data: businesses } = await sb.from('businesses').select('*');
    const bizByName = Object.fromEntries((businesses || []).map((b: any) => [b.name, b]));

    // Days each business already has a post on: published recently or still queued.
    const dueIds = new Set(due.map((p: any) => p.id));
    const today = israelParts(new Date()).day;
    const { data: around } = await sb.from('content_posts')
      .select('id, business_name, scheduled_at, published_at, performance')
      .or(`published_at.gte.${new Date(Date.now() - 2 * 86400000).toISOString()},and(published_at.is.null,scheduled_at.gt.${now})`)
      .limit(500);
    const takenByBiz: Record<string, Set<string>> = {};
    const takenFor = (name: string) => (takenByBiz[name] ||= new Set<string>());
    for (const p of around || []) {
      if (dueIds.has(p.id) || (!p.published_at && p.performance?.skipped)) continue;
      takenFor(p.business_name).add(israelParts(new Date(p.published_at || p.scheduled_at)).day);
    }
    // Approved posts keep the day when two compete for it.
    due.sort((x: any, y: any) => Number(y.status === 'approved') - Number(x.status === 'approved'));

    const results: any[] = [];
    const started = Date.now();
    for (const post of due) {
      // Stop with room to spare: being killed mid-post is how duplicates happen.
      if (Date.now() - started > 200_000) break;
      const r: any = { id: post.id, business: post.business_name };
      const perf = post.performance || {};
      try {
        // Safety net for the failure that produced Sukkot copy on 8.10: refuse
        // to publish anything that talks about a holiday which already ended.
        const stale = staleHolidayRefs(post.content || '', now.slice(0, 10));
        if (stale.length) {
          await sb.from('content_posts').update({
            performance: { ...perf, skipped: { reason: `חג שעבר: ${stale.join(', ')}`, at: now } },
          }).eq('id', post.id);
          r.skipped = stale.join(', ');
          results.push(r);
          continue;
        }

        const biz = bizByName[post.business_name];
        const fbTokens = biz?.social?.facebook?.tokens;
        if (!fbTokens?.META_PAGE_ID || !fbTokens?.META_ACCESS_TOKEN) {
          r.error = 'no FB tokens';
          results.push(r);
          continue;
        }

        // Shabbat, holidays, memorial days and a second post on the same day:
        // move to the next free slot instead of publishing.
        const taken = takenFor(post.business_name);
        const hold = publishBlockReason(new Date())
          || (taken.has(today) && !perf.owner_date ? 'כבר פורסם היום פוסט לעסק' : null);
        if (hold) {
          const sch = biz.schedule || {};
          const slot = nextPublishSlot(new Date(),
            sch.days?.length ? sch.days : [0, 3], sch.times?.length ? sch.times : ['12:00'], taken);
          if (slot) {
            await sb.from('content_posts').update({
              scheduled_at: slot.toISOString(),
              performance: { ...perf, moved: { from: post.scheduled_at, reason: hold, at: now } },
            }).eq('id', post.id).in('status', ['draft', 'approved']).is('published_at', null);
            taken.add(israelParts(slot).day);
          }
          r.moved = hold;
          results.push(r);
          continue;
        }

        // Claim the post before touching Facebook. Two runs (or a run and the
        // "publish now" button) can no longer both post it.
        const { data: claimed } = await sb.from('content_posts')
          .update({ status: 'scheduled', performance: { ...perf, claimed_at: now } })
          .eq('id', post.id).in('status', ['draft', 'approved']).is('published_at', null)
          .select('id');
        if (!claimed?.length) { r.skipped = 'claimed elsewhere'; results.push(r); continue; }

        const pageId = fbTokens.META_PAGE_ID;
        const accessToken = fbTokens.META_ACCESS_TOKEN;
        const fbTags = (post.hashtags || []).map((h: string) => h.startsWith('#') ? h : `#${h}`).join(' ');
        const message = tagSiteLinks(post.content || '', post.id) + (fbTags ? '\n\n' + fbTags : '');
        const mediaUrl = post.video_url || post.image_url;
        const isVideo = !!post.video_url;

        let endpoint: string;
        let body: any;
        if (mediaUrl) {
          endpoint = isVideo
            ? `https://graph.facebook.com/v25.0/${pageId}/videos`
            : `https://graph.facebook.com/v25.0/${pageId}/photos`;
          body = isVideo
            ? { file_url: mediaUrl, description: message, access_token: accessToken }
            : { url: mediaUrl, message, access_token: accessToken };
        } else {
          endpoint = `https://graph.facebook.com/v25.0/${pageId}/feed`;
          body = { message, access_token: accessToken };
        }

        const fbR = await fetch(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const fbD = await fbR.json();
        if (fbD.error) {
          // Release the claim and count the failure; three strikes stops the
          // retry loop that used to fire a failure email four times a day.
          const failures = (perf.publish_failures || 0) + 1;
          await sb.from('content_posts').update({
            status: 'draft',
            performance: { ...perf, claimed_at: null, publish_failures: failures,
              last_publish_error: fbD.error.message, last_failed_at: now,
              publish_blocked: failures >= MAX_PUBLISH_FAILURES },
          }).eq('id', post.id);
          r.error = fbD.error.message;
          r.blocked = failures >= MAX_PUBLISH_FAILURES;
          results.push(r);
          continue;
        }
        const fbPostId = fbD.post_id || fbD.id;

        // Record Facebook success immediately, before Instagram. If the function
        // dies during the IG wait, the post is already marked and won't repeat.
        await sb.from('content_posts').update({
          status: 'published', fb_post_id: fbPostId, published_at: now,
          performance: { ...perf, claimed_at: null },
        }).eq('id', post.id);
        r.ok = true;
        r.fb_post_id = fbPostId;
        taken.add(today);

        const igTokens = biz?.social?.instagram?.tokens;
        // fb_only: a repost of something already live on Instagram.
        if (igTokens?.META_IG_ACCOUNT_ID && mediaUrl && !perf.fb_only) {
          const ig = await publishToInstagram(biz, post, mediaUrl, isVideo);
          if (ig.error) r.ig_error = ig.error;
          if (ig.id) r.ig_post_id = ig.id;
          await sb.from('content_posts').update({
            performance: { ...perf, claimed_at: null, ig_post_id: ig.id, ig_error: ig.id ? null : ig.error, ig_attempted_at: now },
          }).eq('id', post.id);
        }
      } catch (e: any) {
        r.error = e.message;
        trackError(req, e);
      }
      results.push(r);
    }

    const published = results.filter(x => x.ok).length;
    const igPublished = results.filter(x => x.ig_post_id).length;
    const failed = results.filter(x => !x.ok && x.error);

    // ── EMAIL ALERT on any failure — uses NOTIFICATION_EMAIL from user_api_keys,
    //    same setup that lead notifications use. Silent in success case.
    if (failed.length > 0) {
      try {
        const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
        const km: Record<string, string> = {};
        for (const k of (keys || [])) km[k.key_name] = k.key_value;
        const to = km.NOTIFICATION_EMAIL || process.env.NOTIFICATION_EMAIL;
        const gmailUser = km.GMAIL_USER || process.env.GMAIL_USER;
        const gmailPass = km.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PASSWORD;
        if (to && gmailUser && gmailPass) {
          const nodemailer = (await import('nodemailer')).default;
          const t = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: gmailUser, pass: gmailPass },
          });
          const rows = failed.map((f: any) =>
            `<tr><td style="padding:6px;border-bottom:1px solid #eee">${f.business || '-'}</td>` +
            `<td style="padding:6px;border-bottom:1px solid #eee">${f.id?.slice(0, 8) || '-'}</td>` +
            `<td style="padding:6px;border-bottom:1px solid #eee;color:#dc2626">${(f.error || '').slice(0, 120)}</td></tr>`
          ).join('');
          const html = `<div style="font-family:Arial,sans-serif;direction:rtl;padding:20px;max-width:600px">
            <h2 style="color:#dc2626">⚠️ ${failed.length} פוסטים נכשלו בפרסום</h2>
            <p>ה-cron של ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC הריץ ${due.length} פוסטים. ${published} עברו, ${failed.length} נכשלו.</p>
            <table style="width:100%;border-collapse:collapse;margin-top:12px;font-size:13px">
              <thead><tr style="background:#f3f4f6"><th style="padding:8px;text-align:right">עסק</th><th style="padding:8px;text-align:right">Post ID</th><th style="padding:8px;text-align:right">שגיאה</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
            <p style="color:#6b7280;font-size:12px;margin-top:16px">בדוק טוקני פייסבוק / אינסטגרם, או היכנס לדשבורד לצפייה במפורט.</p>
          </div>`;
          await t.sendMail({
            from: gmailUser,
            to,
            subject: `🚨 ${failed.length}/${due.length} פוסטים נכשלו — Cron Publish`,
            html,
          });
        }
      } catch (mailErr: any) { console.error('[cron/publish] alert email failed:', mailErr.message); }
    }

    res.json({ message: `Published ${published}/${due.length}${igPublished ? ` (${igPublished} also on IG)` : ''}`, published, failed: failed.length, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// CRON — Instagram backfill
// Roughly half of everything published before 2026-10-05 reached Facebook but
// never Instagram, because media_publish used to fire before Meta had finished
// fetching the image. Those posts are still good content, so this drains them
// to Instagram a few per business per day instead of dumping ~76 posts at once.
// Posts whose copy is tied to a date or a holiday are marked and left alone.
// ══════════════════════════════════════════════════════════════

const IG_BACKFILL_DATE_BOUND = /(החודש|השבוע הקרוב|מחר|בשבוע הקרוב|בימים הקרובים|סוף השבוע|ההרשמה נסגרת|נסגרת ב|מסתיים ב|מוגבל בזמן|עד יום|\d{1,2}[./]\d{1,2})/;

app.get('/api/cron/ig-backfill', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const perBusiness = Math.min(5, Math.max(1, parseInt(String(req.query.per || '3'), 10) || 3));
  const started = Date.now();
  try {
    const { data: posts, error } = await sb
      .from('content_posts')
      .select('*')
      .not('published_at', 'is', null)
      .not('image_url', 'is', null)
      .order('published_at', { ascending: false })
      .limit(400);
    if (error) return res.status(500).json({ error: error.message });

    const { data: businesses } = await sb.from('businesses').select('*');
    const bizByName = Object.fromEntries((businesses || []).map((b: any) => [b.name, b]));

    const pending = (posts || []).filter((x: any) => {
      const pf = x.performance || {};
      return !pf.ig_post_id && !pf.ig_backfill_skip;
    });

    const results: any[] = [];
    const counts: Record<string, number> = {};
    let skippedDated = 0;

    for (const post of pending) {
      // Leave headroom inside the 300s function budget — the rest waits for
      // tomorrow's run rather than getting cut off mid-publish.
      if (Date.now() - started > 210_000) break;

      const name = post.business_name;
      const biz = bizByName[name];
      if (!biz?.social?.instagram?.tokens?.META_IG_ACCOUNT_ID) continue;
      if ((counts[name] || 0) >= perBusiness) continue;

      const perf = post.performance || {};
      const todayISO = new Date().toISOString().slice(0, 10);
      if (staleHolidayRefs(post.content || '', todayISO).length ||
          IG_BACKFILL_DATE_BOUND.test(post.content || '')) {
        await sb.from('content_posts')
          .update({ performance: { ...perf, ig_backfill_skip: 'date-dependent' } })
          .eq('id', post.id);
        skippedDated++;
        continue;
      }

      const mediaUrl = post.video_url || post.image_url;
      const ig = await publishToInstagram(biz, post, mediaUrl, !!post.video_url);
      counts[name] = (counts[name] || 0) + 1;
      await sb.from('content_posts').update({
        performance: {
          ...perf,
          ig_post_id: ig.id,
          ig_error: ig.id ? null : ig.error,
          ig_backfilled_at: ig.id ? new Date().toISOString() : null,
        },
      }).eq('id', post.id);
      results.push({ id: post.id, business: name, published_at: post.published_at, ig_post_id: ig.id, error: ig.error });
    }

    const handled = new Set(results.map(x => x.id));
    const remaining = pending.filter((x: any) => !handled.has(x.id)).length - skippedDated;
    res.json({
      ok: true,
      published: results.filter(x => x.ig_post_id).length,
      failed: results.filter(x => !x.ig_post_id).length,
      skipped_date_dependent: skippedDated,
      remaining,
      elapsed_s: Math.round((Date.now() - started) / 1000),
      results,
    });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// PREVIEW SYSTEM (#4) — Daily email at 21:00 IL of TOMORROW's scheduled
// posts with one-click "Skip this post" links. User skims the email,
// kills anything they don't want, the rest publishes on schedule.
// ══════════════════════════════════════════════════════════════

// Mark a post as skipped via GET link (so it works from email).
// Returns a tiny HTML confirmation page (no auth required — token is the post id).
// Skip from the preview email. The GET only shows a confirm button: mail link
// scanners open every GET link, which used to skip posts nobody chose to skip.
// The skip itself is stored in `performance` because the status column's
// check constraint does not allow 'skipped' — the old write failed silently and
// the post published anyway.
const skipPage = (icon: string, title: string, body: string) =>
  `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="font-family:Arial;padding:40px 20px;max-width:500px;margin:auto;text-align:center;background:#f9fafb">
  <div style="font-size:48px">${icon}</div><h2>${title}</h2>${body}</body></html>`;

app.get('/api/posts/:id/skip', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).send('DB not configured');
  try {
    const { data: post } = await sb.from('content_posts').select('id, business_name, content, published_at, performance').eq('id', req.params.id).maybeSingle();
    if (!post) return res.status(404).send('Post not found');
    const preview = `<p style="color:#666">${escapeHtml(post.business_name)}: ${escapeHtml((post.content || '').slice(0, 100))}…</p>`;
    if (post.published_at) return res.send(skipPage('⚠️', 'פוסט זה כבר פורסם', preview));
    if (post.performance?.skipped) return res.send(skipPage('⏭️', 'הפוסט כבר דולג', preview));
    res.send(skipPage('⏭️', 'לדלג על הפוסט הזה?', preview + `
      <form method="POST" action="/api/posts/${post.id}/skip">
        <button style="background:#ef4444;color:#fff;border:0;border-radius:10px;padding:14px 28px;font-size:16px;cursor:pointer">כן, אל תפרסם</button>
      </form>`));
  } catch (e: any) { res.status(500).send(`Error: ${escapeHtml(e.message)}`); }
});

app.post('/api/posts/:id/skip', express.urlencoded({ extended: false }), async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).send('DB not configured');
  try {
    const { data: post } = await sb.from('content_posts').select('id, business_name, content, published_at, performance').eq('id', req.params.id).maybeSingle();
    if (!post) return res.status(404).send('Post not found');
    if (post.published_at) return res.send(skipPage('⚠️', 'פוסט זה כבר פורסם', ''));
    const { error } = await sb.from('content_posts').update({
      performance: { ...(post.performance || {}), skipped: { reason: 'owner', at: new Date().toISOString() } },
    }).eq('id', post.id);
    if (error) return res.status(500).send(skipPage('❌', 'הדילוג נכשל', `<p>${escapeHtml(error.message)}</p>`));
    res.send(skipPage('✅', 'הפוסט דולג', '<p style="color:#666">הוא לא יפורסם. אפשר לשחזר אותו מהדשבורד.</p>'));
  } catch (e: any) { res.status(500).send(`Error: ${escapeHtml(e.message)}`); }
});

// ══════════════════════════════════════════════════════════════
// CRON — Monthly auto-calendar (runs daily on the 25th-31st).
// Ensures every business has next-month content. Processes ONE business
// per invocation to stay inside the serverless timeout; over a few days
// all businesses get filled. Posts inherit the full pipeline: Claude copy,
// KB facts, short-link CTA, business schedule slots. The existing daily
// preview email (18:00) remains the review/cancel gate before publishing.
// ══════════════════════════════════════════════════════════════
const POSTS_PER_MONTH = 9;   // two a week

app.get('/api/cron/monthly-calendar', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const now = new Date();
    // Next month (UTC-based is fine — slot times come from business schedule)
    const nextMonth = now.getUTCMonth() + 2; // getUTCMonth is 0-based → +2 = next month 1-based
    const targetYear = nextMonth > 12 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
    const targetMonth = nextMonth > 12 ? 1 : nextMonth;
    const monthStart = new Date(Date.UTC(targetYear, targetMonth - 1, 1)).toISOString();
    const monthEnd = new Date(Date.UTC(targetYear, targetMonth, 1)).toISOString();

    const { data: businesses } = await sb.from('businesses').select('id, name');
    if (!businesses?.length) return res.json({ message: 'no businesses' });

    // Find first business lacking next-month content
    let target: any = null;
    const counts: Record<string, number> = {};
    for (const b of businesses) {
      const { data: planned } = await sb
        .from('content_posts')
        .select('id, performance')
        .eq('business_name', b.name)
        .is('published_at', null)
        .gte('scheduled_at', monthStart)
        .lt('scheduled_at', monthEnd);
      // A skipped post will never go out, so it doesn't fill the month.
      const count = (planned || []).filter((p: any) => !p.performance?.skipped).length;
      counts[b.name] = count ?? 0;
      // Two posts a week per business (~9 a month): fewer posts, each good
      // enough to be worth paying to promote. Top up only the shortfall.
      if (!target && (count ?? 0) < POSTS_PER_MONTH) target = b;
    }
    if (!target) return res.json({ message: `all businesses have ${targetMonth}/${targetYear} content`, counts });

    // Generate + approve via self-fetch (reuses the full pipeline incl. short links)
    const genR = await fetch(`${PROD_URL}/api/calendars/generate`, {
      method: 'POST', headers: internalHeaders,
      body: JSON.stringify({ business_id: target.id, year: targetYear, month: targetMonth, posts_count: POSTS_PER_MONTH + 3 }),
    });
    const gen = await genR.json() as any;
    if (gen.error) return res.json({ business: target.name, error: gen.error });
    // Exactly the shortfall. Adding a full batch to a business that already had
    // 11 posts used to leave it with ~25.
    const briefs = (gen.posts || []).slice(0, Math.max(0, POSTS_PER_MONTH - (counts[target.name] || 0)));
    const appR = await fetch(`${PROD_URL}/api/calendars/approve`, {
      method: 'POST', headers: internalHeaders,
      body: JSON.stringify({ business_id: target.id, posts: briefs }),
    });
    const app_ = await appR.json() as any;
    const created = (app_.created || []).filter((c: any) => !c.error).length;

    // Summary email — review reminder (actual per-post review continues via daily preview mail)
    try {
      const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
      const km: Record<string, string> = {};
      for (const k of (keys || [])) km[k.key_name] = k.key_value;
      const to = km.NOTIFICATION_EMAIL || process.env.NOTIFICATION_EMAIL;
      const gmailUser = km.GMAIL_USER || process.env.GMAIL_USER;
      const gmailPass = km.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PASSWORD;
      if (to && gmailUser && gmailPass) {
        const nodemailer = (await import('nodemailer')).default;
        const t = nodemailer.createTransport({ service: 'gmail', auth: { user: gmailUser, pass: gmailPass } });
        await t.sendMail({
          from: gmailUser, to,
          subject: `📅 נוצרו ${created} פוסטים ל-${target.name} — חודש ${targetMonth}/${targetYear}`,
          html: `<div style="direction:rtl;font-family:Arial;padding:20px;max-width:600px">
            <h2>לוח תוכן חודשי חדש: ${target.name}</h2>
            <p>${created} פוסטים נוצרו אוטומטית לחודש ${targetMonth}/${targetYear} וקיבלו שיבוץ בלוח.</p>
            <p>תמונות ייווצרו אוטומטית בימים הקרובים. לפני כל פרסום תקבל מייל תצוגה מקדימה עם אפשרות דילוג — כרגיל.</p>
            <a href="${PROD_URL}" style="display:inline-block;background:linear-gradient(135deg,#8B5CF6,#3B82F6);color:#fff;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:600;font-size:13px;">סקור בדשבורד ←</a>
          </div>`,
        });
      }
    } catch {}

    res.json({ business: target.name, created, month: `${targetMonth}/${targetYear}`, counts });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// CRON — Media fill: generates images for up to 4 unpublished posts
// that lack media. Runs daily; drains the backlog created by the
// monthly-calendar cron within a few days, well before publish dates.
// ══════════════════════════════════════════════════════════════
// Edits to an existing image ("remove X, keep the rest"), requested through
// performance.image_edit = { status: 'pending', instruction, source_url? }.
// The original stays in the gallery, and the post waits until the edit is in.
async function processImageEdits(sb: any): Promise<any[]> {
  const { data: rows } = await sb.from('content_posts')
    .select('id, user_id, image_url, image_variants, performance')
    .is('published_at', null).eq('performance->image_edit->>status', 'pending').limit(2);
  const out: any[] = [];
  for (const post of rows || []) {
    const pf = post.performance || {};
    const edit = pf.image_edit;
    const attempts = (edit.attempts || 0) + 1;
    let error = '';
    try {
      const key = await getUserKey(sb, post.user_id, 'GEMINI_API_KEY');
      if (!key) throw new Error('GEMINI_API_KEY not set');
      const src = await fetch(edit.source_url || post.image_url);
      if (!src.ok) throw new Error(`source image ${src.status}`);
      const sharpMod = (await import('sharp')).default;
      const input = await sharpMod(Buffer.from(await src.arrayBuffer())).jpeg({ quality: 92 }).toBuffer();
      const prompt = `Edit this photo. ${edit.instruction}\nChange nothing else: same composition, framing, people, clothing, light and colours. Do not add any object, text, logo or watermark.`;
      let b64 = '';
      for (const model of ['gemini-3-pro-image-preview', 'gemini-2.5-flash-image']) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 90_000);
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ inlineData: { mimeType: 'image/jpeg', data: input.toString('base64') } }, { text: prompt }] }],
              generationConfig: { responseModalities: ['IMAGE'] },
            }),
          });
          const d = await r.json() as any;
          b64 = (d.candidates?.[0]?.content?.parts || []).find((p: any) => p.inlineData?.mimeType?.startsWith('image/'))?.inlineData?.data || '';
          if (b64) break;
          error += `${model}: ${d.error?.message || 'no image'} | `;
        } catch (e: any) { error += `${model}: ${e.name === 'AbortError' ? 'timeout' : 'request failed'} | `; }
        finally { clearTimeout(timer); }
      }
      if (!b64) throw new Error(error || 'no image');
      const jpg = await sharpMod(Buffer.from(b64, 'base64')).resize({ width: 1080, withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
      const fileName = `media/${post.user_id || 'anon'}/${Date.now()}-${post.id}-edit.jpg`;
      const { error: upErr } = await sb.storage.from('media').upload(fileName, jpg, { contentType: 'image/jpeg', upsert: true });
      if (upErr) throw new Error(upErr.message);
      const url = sb.storage.from('media').getPublicUrl(fileName).data.publicUrl;
      await sb.from('content_posts').update({
        image_url: url, image_variants: mergeGallery([url], post.image_url, post.image_variants),
        performance: { ...pf, image_qc: null, image_edit: { ...edit, status: 'done', attempts, at: new Date().toISOString() } },
      }).eq('id', post.id);
      out.push({ id: post.id, ok: true });
    } catch (e: any) {
      const msg = String(e?.message || e).slice(0, 300);
      await sb.from('content_posts').update({
        performance: { ...pf, image_edit: { ...edit, attempts, last_error: msg } },
      }).eq('id', post.id);
      out.push({ id: post.id, ok: false, error: msg });
    }
  }
  return out;
}

// Text corrections to a post that is already live, requested through
// performance.fb_edit = { status: 'pending' }: the Facebook post takes the text
// now stored in content. Instagram captions cannot be edited through the API.
async function processLiveTextEdits(sb: any): Promise<any[]> {
  const { data: rows } = await sb.from('content_posts')
    .select('id, business_name, content, hashtags, fb_post_id, performance')
    .not('published_at', 'is', null).not('fb_post_id', 'is', null)
    .eq('performance->fb_edit->>status', 'pending').limit(3);
  const out: any[] = [];
  for (const post of rows || []) {
    const pf = post.performance || {};
    const attempts = (pf.fb_edit.attempts || 0) + 1;
    let error = '';
    try {
      const { data: biz } = await sb.from('businesses').select('social').eq('name', post.business_name).maybeSingle();
      const tokens = biz?.social?.facebook?.tokens || {};
      const token = tokens.META_PAGE_ACCESS_TOKEN || tokens.META_ACCESS_TOKEN;
      if (!token) throw new Error('no page token');
      const tags = (post.hashtags || []).map((h: string) => h.startsWith('#') ? h : `#${h}`).join(' ');
      const message = tagSiteLinks(post.content || '', post.id) + (tags ? '\n\n' + tags : '');
      const r = await fetch(`https://graph.facebook.com/v25.0/${post.fb_post_id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, access_token: token }), signal: AbortSignal.timeout(20_000),
      });
      const d: any = await r.json();
      if (d.error || !d.success) throw new Error(d.error?.message || 'not accepted');
    } catch (e: any) { error = String(e?.message || e).slice(0, 300); }
    await sb.from('content_posts').update({
      performance: { ...pf, fb_edit: {
        ...pf.fb_edit, attempts, at: new Date().toISOString(),
        status: error ? (attempts >= 3 ? 'failed' : 'pending') : 'done', last_error: error || null,
      } },
    }).eq('id', post.id);
    out.push({ id: post.id, ok: !error, error: error || undefined });
  }
  return out;
}

app.get('/api/cron/media-fill', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    // Requested edits come first and get a run of their own.
    const liveEdits = await processLiveTextEdits(sb);
    const edits = await processImageEdits(sb);
    if (edits.length || liveEdits.length) return res.json({ edits, liveEdits });
    const { data: postsRaw } = await sb
      .from('content_posts')
      .select('id, business_name, scheduled_at, performance')
      .is('published_at', null)
      .is('image_url', null)
      .is('video_url', null)
      .in('status', ['draft', 'approved'])
      .not('scheduled_at', 'is', null)
      .order('scheduled_at', { ascending: true })
      .limit(40);
    // Skipped and blocked posts never publish, so don't spend generation on them.
    // Three per run: each generate-media can now judge and retry, and the cron
    // has 300 seconds.
    const missing = (postsRaw || []).filter(isPublishable).map((p: any) => ({ ...p, retry: false }));

    // Images the quality gate failed are replaced automatically; nothing waits
    // for the owner. After MAX_QC_RETRIES the post moves 4 days ahead and starts
    // over; after two moves it is dropped with a reason.
    const nowIso = new Date(Date.now() - 2 * 86400000).toISOString();
    const in3w = new Date(Date.now() + 21 * 86400000).toISOString();
    const { data: failedRaw } = await sb
      .from('content_posts')
      .select('id, business_name, scheduled_at, status, performance')
      .is('published_at', null)
      .in('status', ['draft'])
      .gte('scheduled_at', nowIso).lte('scheduled_at', in3w)
      .order('scheduled_at', { ascending: true })
      .limit(40);
    const failed = (failedRaw || []).filter((p: any) => {
      const pf = p.performance || {};
      return pf.image_qc && pf.image_qc.pass === false && !pf.skipped && !pf.publish_blocked
        && !pf.image_chosen_by_owner && (pf.qc_retries || 0) < MAX_QC_RETRIES;
    }).map((p: any) => ({ ...p, retry: true }));

    for (const p of (failedRaw || []) as any[]) {
      const pf = p.performance || {};
      if (!(pf.image_qc && pf.image_qc.pass === false) || pf.skipped || pf.publish_blocked) continue;
      if ((pf.qc_retries || 0) < MAX_QC_RETRIES) continue;
      const moves = pf.qc_moves || 0;
      await sb.from('content_posts').update(moves < 2
        ? { scheduled_at: new Date(Math.max(Date.now(), new Date(p.scheduled_at).getTime()) + 4 * 86400000).toISOString(),
            performance: { ...pf, qc_retries: 0, qc_moves: moves + 1 } }
        : { performance: { ...pf, skipped: { reason: 'לא נוצרה תמונה מתאימה', at: new Date().toISOString() } } }
      ).eq('id', p.id).is('published_at', null);
    }

    // Earliest publish date first: with missing images always ahead of rejected
    // ones, a post due this week could wait behind posts due next month.
    const posts = [...missing, ...failed]
      .sort((a: any, b: any) => String(a.scheduled_at).localeCompare(String(b.scheduled_at)))
      .slice(0, failed.length ? 2 : 3);
    if (!posts.length) return res.json({ message: 'no posts need media' });

    const results: any[] = [];
    for (const p of posts) {
      try {
        if (p.retry) {
          await sb.from('content_posts').update({
            performance: { ...(p.performance || {}), qc_retries: (p.performance?.qc_retries || 0) + 1 },
          }).eq('id', p.id);
        }
        // A failed image is regenerated by the variety picker, which reads the
        // scene stored on this post and chooses a different one.
        const retryBody = '{}';
        const r = await fetch(`${PROD_URL}/api/posts/${p.id}/generate-media?variants=${p.retry ? 2 : 1}${p.retry ? '&force=1' : ''}`, {
          method: 'POST', headers: internalHeaders, body: retryBody,
        });
        const d = await r.json() as any;
        results.push({ id: p.id, business: p.business_name, ok: !!d.ok, error: d.error || null });
      } catch (e: any) {
        results.push({ id: p.id, business: p.business_name, ok: false, error: e.message });
      }
    }
    res.json({ filled: results.filter(r => r.ok).length, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Cron: send daily preview email of tomorrow's scheduled posts.
// Runs at 18:00 UTC = 21:00 IL (summer) / 20:00 IL (winter) — evening review time.
app.get('/api/cron/preview', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const now = Date.now();
    const tomorrowStart = new Date(now);
    const tomorrowEnd = new Date(now + 24 * 3600 * 1000);

    const { data: postsAll } = await sb
      .from('content_posts')
      .select('*')
      .not('scheduled_at', 'is', null)
      .is('published_at', null)
      .in('status', ['draft', 'approved'])
      .gte('scheduled_at', tomorrowStart.toISOString())
      .lte('scheduled_at', tomorrowEnd.toISOString())
      .order('scheduled_at', { ascending: true });

    const posts = (postsAll || []).filter(isPublishable);
    if (!posts.length) return res.json({ message: 'No posts scheduled for next 24h' });

    const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
    const km: Record<string, string> = {};
    for (const k of (keys || [])) km[k.key_name] = k.key_value;
    const to = km.NOTIFICATION_EMAIL || process.env.NOTIFICATION_EMAIL;
    const gmailUser = km.GMAIL_USER || process.env.GMAIL_USER;
    const gmailPass = km.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PASSWORD;
    if (!to || !gmailUser || !gmailPass) return res.json({ skipped: 'mail not configured' });

    const PROD = 'https://dashboard-steel-delta-52.vercel.app';
    const cards = posts.map((p: any) => {
      const time = new Date(p.scheduled_at).toLocaleString('he-IL', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jerusalem' });
      const media = p.image_url || p.video_url;
      const mediaTag = media
        ? `<div style="margin:10px 0"><img src="${media}" style="max-width:100%;border-radius:8px;max-height:280px"/></div>`
        : '<div style="background:#fee;padding:10px;border-radius:8px;color:#dc2626;font-size:13px">⚠️ אין מדיה</div>';
      return `<div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:18px;margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <div style="font-weight:700;color:#1f2937">${p.business_name}</div>
          <div style="color:#6b7280;font-size:12px">${time}</div>
        </div>
        ${mediaTag}
        <div style="color:#374151;font-size:14px;line-height:1.5;margin:10px 0;white-space:pre-wrap">${(p.content || '').slice(0, 400)}</div>
        <div style="text-align:left;margin-top:14px">
          <a href="${PROD}/api/posts/${p.id}/skip" style="display:inline-block;background:#fef2f2;color:#dc2626;border:1px solid #fecaca;border-radius:8px;padding:8px 16px;text-decoration:none;font-size:13px;font-weight:600">⏭️ דלג על הפוסט הזה</a>
          <a href="${PROD}/#posts" style="display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;border-radius:8px;padding:8px 16px;text-decoration:none;font-size:13px;font-weight:600;margin-right:6px">✏️ ערוך בדשבורד</a>
        </div>
      </div>`;
    }).join('');

    const nodemailer = (await import('nodemailer')).default;
    const t = nodemailer.createTransport({ service: 'gmail', auth: { user: gmailUser, pass: gmailPass } });
    await t.sendMail({
      from: gmailUser, to,
      subject: `📋 ${posts.length} פוסטים יפורסמו ב-24 השעות הקרובות`,
      html: `<div style="font-family:Arial;direction:rtl;background:#f9fafb;padding:24px">
        <div style="max-width:600px;margin:auto">
          <h1 style="color:#1f2937;font-size:24px;margin-bottom:6px">📋 תצוגה מקדימה לפרסום</h1>
          <p style="color:#6b7280;margin-top:0">${posts.length} פוסטים בתור. עבור על כל אחד ותדלג על מה שלא רוצה.</p>
          ${cards}
          <p style="color:#9ca3af;font-size:11px;text-align:center;margin-top:20px">פוסטים שלא תדלג עליהם יפורסמו אוטומטית בזמן שתוזמן.</p>
        </div>
      </div>`,
    });
    res.json({ message: `Preview sent with ${posts.length} posts` });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// ANALYTICS (#6) — Real insights from collected metrics
// ══════════════════════════════════════════════════════════════

app.get('/api/analytics/summary', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ skipped: 'no db' });
  try {
    const businessId = req.query.business_id as string | undefined;
    const days = Math.min(Math.max(Number(req.query.days) || 30, 7), 90);
    const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

    let postsQ = sb.from('content_posts').select('*').gte('published_at', since).not('published_at', 'is', null);
    if (businessId) postsQ = postsQ.eq('business_id', businessId);
    const { data: posts } = await postsQ;

    let metricsQ = sb.from('post_metrics').select('*').gte('date', since.slice(0, 10));
    const { data: metrics } = await metricsQ;

    // Latest metric per post
    const byPostLatest: Record<string, any> = {};
    for (const m of (metrics || [])) {
      const cur = byPostLatest[m.post_id];
      if (!cur || m.date > cur.date) byPostLatest[m.post_id] = m;
    }

    // Aggregate
    const totals = { posts: posts?.length || 0, likes: 0, comments: 0, shares: 0, ig: 0, fb: 0 };
    const byBiz: Record<string, any> = {};
    const byHour: Record<number, { count: number; engagement: number }> = {};
    const byDay: Record<number, { count: number; engagement: number }> = {};
    const topPosts: any[] = [];

    for (const p of (posts || [])) {
      // post_metrics is keyed by the Facebook post id, not our row id — looking
      // it up by p.id is why every engagement total on the dashboard read 0.
      const m = (p.fb_post_id && byPostLatest[p.fb_post_id]) || {};
      const eng = (m.likes || 0) + (m.comments || 0) + (m.shares || 0);
      totals.likes += m.likes || 0;
      totals.comments += m.comments || 0;
      totals.shares += m.shares || 0;
      if (p.performance?.ig_post_id) totals.ig++;
      if (p.fb_post_id) totals.fb++;

      const bn = p.business_name || '?';
      byBiz[bn] = byBiz[bn] || { count: 0, engagement: 0 };
      byBiz[bn].count++;
      byBiz[bn].engagement += eng;

      const pubAt = new Date(p.published_at);
      const hour = pubAt.getUTCHours();
      const day = pubAt.getUTCDay();
      byHour[hour] = byHour[hour] || { count: 0, engagement: 0 };
      byHour[hour].count++;
      byHour[hour].engagement += eng;
      byDay[day] = byDay[day] || { count: 0, engagement: 0 };
      byDay[day].count++;
      byDay[day].engagement += eng;

      topPosts.push({
        id: p.id,
        business_name: p.business_name,
        content: (p.content || '').slice(0, 120),
        published_at: p.published_at,
        image_url: p.image_url,
        likes: m.likes || 0,
        comments: m.comments || 0,
        shares: m.shares || 0,
        engagement: eng,
      });
    }

    topPosts.sort((a, b) => b.engagement - a.engagement);
    const bestHour = Object.entries(byHour).map(([h, v]) => ({ hour: Number(h), avgEng: v.count ? v.engagement / v.count : 0, count: v.count })).sort((a, b) => b.avgEng - a.avgEng);
    const bestDay = Object.entries(byDay).map(([d, v]) => ({ day: Number(d), avgEng: v.count ? v.engagement / v.count : 0, count: v.count })).sort((a, b) => b.avgEng - a.avgEng);

    res.json({
      days,
      totals,
      byBiz,
      bestHours: bestHour.slice(0, 5),
      bestDays: bestDay,
      topPosts: topPosts.slice(0, 10),
    });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// CRON — Refresh Meta Page tokens (run weekly).
// Long-lived Page tokens last 60 days. Refreshing via fb_exchange_token
// resets the 60-day window. Without this, tokens silently expire and
// every publish fails at 60+ days.
// ══════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════
// Direct Meta Marketing API interface for the Grok bots (no browser login).
// Uses the never-expiring system-user token (user_api_keys.META_SYSTEM_TOKEN) so
// the bots never sign in to the owner's personal Facebook account again.
// Auth: header `x-ads-key` (owner reads it at GET /api/owner/ads-key) or a signed-in user.
// ══════════════════════════════════════════════════════════════
const ADS_KEY = createHash('sha256').update('ads:' + (process.env.SUPABASE_SERVICE_KEY || '')).digest('hex');
const META_BUSINESS_ID = '549436962670981';
function adsAuth(req: any, res: any, next: any) {
  if (req.userId || (process.env.SUPABASE_SERVICE_KEY && req.headers['x-ads-key'] === ADS_KEY)) return next();
  res.status(401).json({ error: 'x-ads-key required' });
}
async function metaGraph(sb: any, path: string, method: 'GET' | 'POST', params: Record<string, any> = {}) {
  const token = await getUserKey(sb, null, 'META_SYSTEM_TOKEN');
  if (!token) throw new Error('META_SYSTEM_TOKEN not set (save it in the dashboard admin keys)');
  const url = new URL(`https://graph.facebook.com/v25.0/${path.replace(/^\/+/, '')}`);
  const body = new URLSearchParams({ access_token: token });
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    if (method === 'GET') url.searchParams.set(k, s); else body.set(k, s);
  }
  if (method === 'GET') url.searchParams.set('access_token', token);
  const r = await fetch(url.toString(), method === 'POST' ? { method, body } : undefined);
  const j: any = await r.json();
  if (j.error) throw new Error(`${j.error.message}${j.error.error_user_msg ? ' — ' + j.error.error_user_msg : ''}`);
  return j;
}
app.get('/api/owner/ads-key', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'sign in required' });
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  res.json({ header: 'x-ads-key', key: ADS_KEY, base: '/api/meta-ads' });
});
// Owner screens: is the system token saved and what can it reach; save a new token (validated, never echoed).
app.get('/api/owner/ads-status', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'sign in required' });
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  try {
    const sb = getSupabase();
    if (!(await getUserKey(sb, req.userId, 'META_SYSTEM_TOKEN'))) return res.json({ set: false, key: ADS_KEY });
    const out: Record<string, any> = {};
    let error = '';
    for (const p of ['me/adaccounts', `${META_BUSINESS_ID}/owned_ad_accounts`, `${META_BUSINESS_ID}/client_ad_accounts`]) {
      try { for (const a of (await metaGraph(sb, p, 'GET', { fields: 'name,account_id,account_status', limit: 100 })).data || []) out[a.account_id] = { name: a.name, id: 'act_' + a.account_id, status: a.account_status }; } catch (e: any) { error = e.message; }
    }
    res.json({ set: true, key: ADS_KEY, accounts: Object.values(out), error: Object.keys(out).length ? '' : error });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.post('/api/owner/ads-token', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'sign in required' });
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const token = String(req.body?.token || '').trim();
    if (token.length < 40) return res.status(400).json({ error: 'token looks too short' });
    const d: any = await (await fetch(`https://graph.facebook.com/v25.0/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`)).json();
    const dd = d?.data;
    if (!dd?.is_valid) return res.status(400).json({ error: d?.error?.message || 'token is not valid' });
    const scopes: string[] = dd.scopes || [];
    if (!scopes.includes('ads_management') && !scopes.includes('ads_read')) return res.status(400).json({ error: 'token has no ads_management / ads_read permission', scopes });
    await sb.from('user_api_keys').upsert({ user_id: req.userId, key_name: 'META_SYSTEM_TOKEN', key_value: token, updated_at: new Date().toISOString() }, { onConflict: 'user_id,key_name' });
    res.json({ ok: true, expires_at: dd.expires_at, scopes });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Google Ads API developer token (manager account 824-183-6062). Saved once by the admin, never echoed back.
app.get('/api/owner/ads-google-status', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'sign in required' });
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  try {
    const sb = getSupabase();
    res.json({ developerToken: !!(await getUserKey(sb, req.userId, 'GOOGLE_ADS_DEVELOPER_TOKEN')), managerId: '824-183-6062', linked: ['168-919-6445'] });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.post('/api/owner/ads-google-token', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'sign in required' });
  if (!(await isAdminUser(req.userId))) return res.status(403).json({ error: 'Admin only' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const token = String(req.body?.token || '').trim();
    if (!/^[A-Za-z0-9_-]{18,40}$/.test(token)) return res.status(400).json({ error: 'הטוקן לא נראה תקין (22 תווים, אותיות ומספרים)' });
    await sb.from('user_api_keys').upsert({ user_id: req.userId, key_name: 'GOOGLE_ADS_DEVELOPER_TOKEN', key_value: token, updated_at: new Date().toISOString() }, { onConflict: 'user_id,key_name' });
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.use('/api/meta-ads', adsAuth);
// Every ad account the system user can reach: directly, owned by the business, or client accounts.
app.get('/api/meta-ads/accounts', async (_req: any, res) => {
  try {
    const sb = getSupabase();
    const f = 'name,account_id,account_status,currency,amount_spent,balance,disable_reason';
    const out: Record<string, any> = {};
    for (const p of ['me/adaccounts', `${META_BUSINESS_ID}/owned_ad_accounts`, `${META_BUSINESS_ID}/client_ad_accounts`]) {
      try { for (const a of (await metaGraph(sb, p, 'GET', { fields: f, limit: 100 })).data || []) out[a.id || 'act_' + a.account_id] = a; } catch (e: any) { out['_error_' + p] = e.message; }
    }
    res.json({ accounts: out });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Campaigns with the last days of performance. ?account=act_123&date_preset=last_7d
app.get('/api/meta-ads/campaigns', async (req: any, res) => {
  try {
    const account = String(req.query.account || '');
    if (!/^act_\d+$/.test(account)) return res.status(400).json({ error: 'account=act_<id> required' });
    const preset = String(req.query.date_preset || 'last_7d').replace(/[^a-z0-9_]/gi, '');
    const j = await metaGraph(getSupabase(), `${account}/campaigns`, 'GET', {
      fields: `name,status,effective_status,objective,daily_budget,lifetime_budget,insights.date_preset(${preset}){spend,impressions,clicks,cpc,ctr,actions}`, limit: 100,
    });
    res.json(j);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Ad sets / ads of a campaign or account: ?parent=<campaign id or act_id>&level=adsets|ads
app.get('/api/meta-ads/children', async (req: any, res) => {
  try {
    const parent = String(req.query.parent || ''); const level = req.query.level === 'ads' ? 'ads' : 'adsets';
    if (!/^(act_)?\d+$/.test(parent)) return res.status(400).json({ error: 'parent id required' });
    res.json(await metaGraph(getSupabase(), `${parent}/${level}`, 'GET', { fields: 'name,status,effective_status,daily_budget,targeting,insights.date_preset(last_7d){spend,clicks,actions}', limit: 100 }));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Pause / resume a campaign, ad set or ad.  body: { id, status: "ACTIVE" | "PAUSED" }
app.post('/api/meta-ads/status', async (req: any, res) => {
  try {
    const { id, status } = req.body || {};
    if (!/^\d+$/.test(String(id)) || !['ACTIVE', 'PAUSED'].includes(status)) return res.status(400).json({ error: 'id and status ACTIVE|PAUSED required' });
    console.log('[meta-ads] status', id, status);
    res.json(await metaGraph(getSupabase(), String(id), 'POST', { status }));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Daily budget in shekels (converted to agorot).  body: { id, daily_budget }
app.post('/api/meta-ads/budget', async (req: any, res) => {
  try {
    const { id, daily_budget } = req.body || {};
    const n = Number(daily_budget);
    if (!/^\d+$/.test(String(id)) || !(n > 0)) return res.status(400).json({ error: 'id and daily_budget (>0, in ILS) required' });
    console.log('[meta-ads] budget', id, n);
    res.json(await metaGraph(getSupabase(), String(id), 'POST', { daily_budget: Math.round(n * 100) }));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Full access: any Marketing API call (GET/POST) on an ad account or a child object.
// body: { path: "act_123/campaigns", method: "POST", params: {...} }  — create campaigns, ad sets, creatives, ads.
app.post('/api/meta-ads/graph', async (req: any, res) => {
  try {
    const { path, method = 'GET', params = {} } = req.body || {};
    if (!/^(act_\d+|\d+)(\/[a-z_]+)*$/i.test(String(path))) return res.status(400).json({ error: 'path must be act_<id>/... or <object id>/...' });
    if (!['GET', 'POST'].includes(method)) return res.status(400).json({ error: 'GET or POST only (no DELETE: pause instead)' });
    if (method === 'POST') console.log('[meta-ads] graph POST', path, JSON.stringify(params).slice(0, 300));
    res.json(await metaGraph(getSupabase(), String(path), method, params));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get('/api/cron/refresh-tokens', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
    const km: Record<string, string> = {};
    for (const k of (keys || [])) km[k.key_name] = k.key_value;
    const fbAppId = (km.FB_APP_ID || process.env.FB_APP_ID || '').trim();
    const fbAppSecret = (km.FB_APP_SECRET || process.env.FB_APP_SECRET || '').trim();
    if (!fbAppId || !fbAppSecret) return res.status(503).json({ error: 'FB_APP_ID/SECRET missing' });

    const { data: businesses } = await sb.from('businesses').select('id, name, social');
    const results: any[] = [];
    for (const b of (businesses || [])) {
      const fb = b.social?.facebook;
      const oldToken = fb?.tokens?.META_ACCESS_TOKEN;
      if (!oldToken) { results.push({ name: b.name, skipped: 'no token' }); continue; }
      try {
        // System-user page tokens never expire (expires_at === 0) — exchanging them fails, so skip.
        try {
          // The token may belong to a different app (system-user app) than FB_APP_ID, so the
          // app-token debug can fail. Debug with the token itself as a second try.
          let dd: any = await (await fetch(`https://graph.facebook.com/v25.0/debug_token?input_token=${oldToken}&access_token=${fbAppId}|${fbAppSecret}`)).json();
          if (!dd?.data?.is_valid) dd = await (await fetch(`https://graph.facebook.com/v25.0/debug_token?input_token=${oldToken}&access_token=${oldToken}`)).json();
          if (dd?.data?.is_valid && dd.data.expires_at === 0) { results.push({ name: b.name, skipped: 'never expires' }); continue; }
        } catch { /* fall through to exchange */ }
        const r = await fetch(
          `https://graph.facebook.com/v25.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${fbAppId}&client_secret=${fbAppSecret}&fb_exchange_token=${oldToken}`
        );
        const d: any = await r.json();
        // A token issued by another app (system user) cannot be exchanged with this app's
        // secret; that is not a failure worth an alert email.
        if (d.error && /does not belong to application/i.test(String(d.error.message))) { results.push({ name: b.name, skipped: 'other app token' }); continue; }
        if (d.error) { results.push({ name: b.name, error: d.error.message }); continue; }
        const newToken = d.access_token;
        if (!newToken) { results.push({ name: b.name, error: 'no token in response' }); continue; }
        // Save refreshed token
        const social = b.social || {};
        social.facebook = { ...(social.facebook || {}), tokens: { ...(social.facebook?.tokens || {}), META_ACCESS_TOKEN: newToken } };
        // IG uses the same token
        if (social.instagram?.connected) {
          social.instagram = { ...social.instagram, tokens: { ...(social.instagram.tokens || {}), META_ACCESS_TOKEN: newToken } };
        }
        await sb.from('businesses').update({ social }).eq('id', b.id);
        results.push({ name: b.name, ok: true });
      } catch (e: any) { results.push({ name: b.name, error: e.message }); }
    }

    const failed = results.filter(r => r.error);
    if (failed.length > 0) {
      try {
        const to = km.NOTIFICATION_EMAIL || process.env.NOTIFICATION_EMAIL;
        const gmailUser = km.GMAIL_USER || process.env.GMAIL_USER;
        const gmailPass = km.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PASSWORD;
        if (to && gmailUser && gmailPass) {
          const nodemailer = (await import('nodemailer')).default;
          const t = nodemailer.createTransport({ service: 'gmail', auth: { user: gmailUser, pass: gmailPass } });
          const list = failed.map((f: any) => `<li>${f.name}: ${f.error}</li>`).join('');
          await t.sendMail({
            from: gmailUser,
            to,
            subject: `⚠️ ${failed.length} טוקני Meta לא רוענו`,
            html: `<div style="direction:rtl;font-family:Arial">
              <h2>${failed.length} טוקנים נכשלו בריענון</h2>
              <ul>${list}</ul>
              <p>טוקנים אלו עלולים לפוג תוך ימים. כנס לדשבורד → עסקים → לחץ "חבר פייסבוק + אינסטגרם" כדי לחדש.</p>
            </div>`,
          });
        }
      } catch {}
    }

    res.json({ message: `Refreshed ${results.filter(r => r.ok).length}/${(businesses||[]).length}`, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════
// AI MESSENGER AGENT (#13) — Auto-reply to Facebook Messenger DMs in
// the business's voice. Polls /conversations every cron tick, picks up
// new messages from customers, generates a reply with Claude/Gemini
// using the business's KB + visual_identity, and sends it via Graph API.
// User toggles `auto_dm_reply_enabled` per business to opt in.
// ══════════════════════════════════════════════════════════════

app.get('/api/cron/dm-replies', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ skipped: 'no db' });
  try {
    const { data: businesses } = await sb.from('businesses').select('*');
    const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
    const km: Record<string, string> = {};
    for (const k of (keys || [])) km[k.key_name] = k.key_value;
    const claudeKey = km.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || null;
    const geminiKey = km.GEMINI_API_KEY || process.env.GEMINI_API_KEY || null;

    const results: any[] = [];
    for (const biz of (businesses || [])) {
      // Opt-in flag is stored in business_profile JSONB (no migration needed)
      const dmEnabled = biz.auto_dm_reply_enabled || biz.business_profile?.auto_dm_reply_enabled;
      if (!dmEnabled) continue;
      const tokens = biz.social?.facebook?.tokens;
      const pageId = tokens?.META_PAGE_ID;
      const pageToken = tokens?.META_ACCESS_TOKEN;
      if (!pageId || !pageToken) { results.push({ biz: biz.name, skipped: 'no FB' }); continue; }

      try {
        // Get last 10 conversations with last message
        const convsR = await fetch(
          `https://graph.facebook.com/v25.0/${pageId}/conversations?fields=participants,updated_time,messages.limit(2){message,from,created_time}&limit=10&access_token=${pageToken}`
        );
        const convsD: any = await convsR.json();
        if (convsD.error) { results.push({ biz: biz.name, error: convsD.error.message }); continue; }

        // KB context for replies
        const kbContent = await getBizKnowledgeBase(sb, biz.id, 4000);

        let replied = 0;
        for (const conv of (convsD.data || [])) {
          const lastMessage = conv.messages?.data?.[0];
          if (!lastMessage) continue;
          // Only reply if last message is from a user (not from our page)
          if (lastMessage.from?.id === pageId) continue;

          const userMsg = lastMessage.message || '';
          if (!userMsg) continue;

          // De-dup: skip if we already replied recently (track in DB)
          const replyKey = `dm:${conv.id}:${lastMessage.id}`;
          const { data: existed } = await sb.from('dm_replies').select('id').eq('key', replyKey).maybeSingle();
          if (existed) continue;

          // Generate reply
          const replyPrompt = `אתה הצוות של "${biz.name}" — ${biz.description || ''}. עונה ב-WhatsApp/Messenger ללקוחות פוטנציאליים בעברית.
טון: ${biz.tone || 'ידידותי, מקצועי, ישיר'}.

ידע על העסק (השתמש לתשובה מדויקת):
${kbContent || '(אין מידע נוסף)'}

הלקוח כתב:
"${userMsg}"

כתוב תשובה קצרה (1-3 משפטים), חמה, ענייני. אם ביקש מחיר/הזמנה — בקש פרטים (טלפון/מייל/תאריך). אל תמציא מידע שלא קיים בידע. אם השאלה דורשת ייעוץ אנושי — אמור "אשמח לחבר אותך לנציג שלנו תוך זמן קצר".

החזר רק את הטקסט של התשובה, ללא הקדמות.`;

          let replyText = '';
          try {
            replyText = (await callText(replyPrompt, claudeKey, geminiKey, 250)).trim();
          } catch { continue; }

          if (!replyText) continue;

          // Send reply via Messenger Send API
          const sendR = await fetch(`https://graph.facebook.com/v25.0/${pageId}/messages?access_token=${pageToken}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recipient: { id: conv.participants?.data?.find((p: any) => p.id !== pageId)?.id },
              message: { text: replyText },
              messaging_type: 'RESPONSE',
            }),
          });
          const sendD: any = await sendR.json();
          if (sendD.error) { results.push({ biz: biz.name, conv_id: conv.id, error: sendD.error.message }); continue; }

          // Log so we don't reply twice
          // postgrest builders have no .catch(): the old call threw, so the log never
          // saved and the outer catch stopped the run after one reply.
          { const { error: logErr } = await sb.from('dm_replies').insert({ key: replyKey, biz_id: biz.id, conversation_id: conv.id, user_message: userMsg, reply: replyText }); if (logErr) console.error('[dm-replies] log insert', logErr.message); }
          replied++;
        }
        results.push({ biz: biz.name, replied });
      } catch (e: any) {
        results.push({ biz: biz.name, error: e.message });
      }
    }
    res.json({ message: `Processed ${results.length} businesses`, results });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// MULTI-PLATFORM ADAPT (#15) — Take 1 post brief, generate 4
// platform-optimized versions: FB (long+hashtags), IG (short+hashtags
// inside comment), TikTok (hook+trends), LinkedIn (professional).
// ══════════════════════════════════════════════════════════════

app.post('/api/posts/:id/adapt-platforms', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    const geminiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
    const { data: post } = await sb.from('content_posts').select('*').eq('id', req.params.id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const prompt = `ה-post המקורי של "${post.business_name}":
"""
${post.content}
"""

צור גרסה מותאמת לכל פלטפורמה. כל גרסה בעברית, מותאמת לאופי וקצב של הפלטפורמה:

החזר JSON בלבד:
{
  "facebook": {"content": "טקסט מלא ארוך - 4-8 שורות, אמוציונלי, כולל סיפור או שאלה. hashtag-ים בסוף (2-4)", "hashtags": ["#tag1", "#tag2"]},
  "instagram": {"content": "טקסט קצר ומקצועי - 2-3 שורות, מתחיל בהוק חזק, מסתיים בקריאה לפעולה. ללא hashtag-ים בגוף", "hashtags": ["#tag1", "#tag2", "#tag3", "#tag4", "#tag5", "#tag6", "#tag7", "#tag8"]},
  "tiktok": {"content": "הוק של 1-2 שניות - שורה אחת בלבד, סקרני. עברית מדוברת. בלי hashtag-ים בגוף", "hashtags": ["#tag1", "#tag2", "#fyp"]},
  "linkedin": {"content": "מקצועי - 5-10 שורות, נקודות, תובנה עסקית, ערך מקצועי", "hashtags": ["#tag1", "#tag2", "#tag3"]}
}`;

    // Use schema-validated JSON for reliability
    const schema = {
      type: 'object',
      properties: {
        facebook: { type: 'object', properties: { content: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } } }, required: ['content'] },
        instagram: { type: 'object', properties: { content: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } } }, required: ['content'] },
        tiktok: { type: 'object', properties: { content: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } } }, required: ['content'] },
        linkedin: { type: 'object', properties: { content: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } } }, required: ['content'] },
      },
      required: ['facebook', 'instagram', 'tiktok', 'linkedin'],
    };
    let variants: any;
    try {
      variants = await callTextForJson(prompt, schema, claudeKey, geminiKey, 3000);
    } catch (jsonErr: any) {
      const raw = await callText(prompt, claudeKey, geminiKey, 3000);
      let clean = (raw || '').replace(/```json\n?|```/g, '').trim();
      const fb = clean.indexOf('{');
      let lb = clean.lastIndexOf('}');
      if (fb < 0) throw new Error(`No JSON in response (${raw.slice(0, 300)}…)`);
      if (lb < fb) clean = clean.slice(fb) + '"}}';
      else clean = clean.slice(fb, lb + 1);
      try { variants = JSON.parse(clean); }
      catch { throw new Error(`JSON parse failed: ${clean.slice(0, 300)}…`); }
    }

    await sb.from('content_posts').update({
      performance: { ...(post.performance || {}), platform_variants: variants, adapted_at: new Date().toISOString() }
    }).eq('id', post.id);
    res.json({ ok: true, variants });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// A/B TESTING (#5) — Generate copy variants + auto-evaluate winners
// ══════════════════════════════════════════════════════════════

// Generate an alternate copy variant for a post (different angle/hook/CTA, same business).
// Stored in content_variants JSONB array — the publish cron uses content as-is.
// User can manually swap variants in dashboard; the cron evaluator marks the winner.
app.post('/api/posts/:id/ab-variant', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    const geminiKey = await getUserKey(sb, req.userId, 'GEMINI_API_KEY');
    const { data: post } = await sb.from('content_posts').select('*').eq('id', req.params.id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const variantPrompt = `Write an ALTERNATE Hebrew version of this Facebook post — completely different angle, hook, and tone. Stay on the same TOPIC but pitch it from a fresh perspective.

Original:
"""
${post.content}
"""

REQUIREMENTS:
- Hebrew. First person plural ("אנחנו").
- 3-6 lines. Different hook than original. Different CTA phrasing.
- Same length range as original (±30%).

Return ONLY JSON: {"content": "alternate Hebrew text", "hashtags": ["#tag1", "#tag2", "#tag3"], "angle_note": "1-sentence English note about what's different"}`;

    const schema = {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Alternate Hebrew post text' },
        hashtags: { type: 'array', items: { type: 'string' } },
        angle_note: { type: 'string', description: '1-sentence English note about what is different' },
      },
      required: ['content'],
    };
    let parsed: any;
    try {
      parsed = await callTextForJson(variantPrompt, schema, claudeKey, geminiKey, 2000);
    } catch (jsonErr: any) {
      // Fallback: free-form text. Be generous with tokens so JSON doesn't get cut mid-stream.
      const raw = await callText(variantPrompt, claudeKey, geminiKey, 2000);
      let clean = (raw || '').replace(/```json\n?|```/g, '').trim();
      const fb2 = clean.indexOf('{');
      let lb2 = clean.lastIndexOf('}');
      if (fb2 < 0) throw new Error(`No JSON in response (${raw.slice(0, 300)}…)`);
      // Try to repair truncated JSON: if no closing brace, append one
      if (lb2 < fb2) clean = clean.slice(fb2) + '"}';
      else clean = clean.slice(fb2, lb2 + 1);
      try { parsed = JSON.parse(clean); }
      catch { throw new Error(`JSON parse failed: ${clean.slice(0, 300)}…`); }
    }

    const existing = post.content_variants || [];
    const variant = {
      content: parsed.content,
      hashtags: parsed.hashtags || [],
      angle_note: parsed.angle_note || '',
      created_at: new Date().toISOString(),
    };
    await sb.from('content_posts').update({ content_variants: [...existing, variant] }).eq('id', post.id);
    res.json({ ok: true, variant, total_variants: existing.length + 1 });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// CRON: evaluate which variant won — runs daily, looks at posts published 48h ago
// that have variants and metrics. Marks the highest-engagement version as winner.
app.get('/api/cron/ab-evaluate', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json({ skipped: 'no db' });
  try {
    const dayAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const dayLater = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    // Find posts published 24-48h ago that have content_variants AND have not been marked yet
    const { data: posts } = await sb
      .from('content_posts')
      .select('id, business_name, content, content_variants, fb_post_id, performance')
      .gte('published_at', dayAgo)
      .lte('published_at', dayLater)
      .not('content_variants', 'is', null);

    const evaluated: any[] = [];
    for (const p of (posts || [])) {
      if (!p.content_variants?.length) continue;
      if (p.performance?.ab_winner) continue;
      // Latest metrics
      const { data: m } = await sb.from('post_metrics').select('*').eq('post_id', p.fb_post_id || '').order('date', { ascending: false }).limit(1).maybeSingle();
      const eng = (m?.likes || 0) + (m?.comments || 0) + (m?.shares || 0);
      // We only have engagement for the version that was actually published (the `content` field).
      // Real A/B would need separate publish + measure rounds. For now we just log baseline.
      const updated = { ...(p.performance || {}), ab_winner: 'original', ab_engagement: eng, ab_evaluated_at: new Date().toISOString() };
      await sb.from('content_posts').update({ performance: updated }).eq('id', p.id);
      evaluated.push({ id: p.id, business: p.business_name, engagement: eng, variants_count: p.content_variants.length });
    }
    res.json({ message: `Evaluated ${evaluated.length}`, evaluated });
  } catch (err: any) {
    trackError(req, err);
    res.status(500).json({ error: err.message });
  }
});

// CRON — Auto-reply to comments on published posts
// ══════════════════════════════════════════════════════════════

app.get('/api/cron/replies', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    // Get Claude key
    const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
    const keyMap: Record<string, string> = {};
    for (const k of (keys || [])) keyMap[k.key_name] = k.key_value;
    const claudeKey = keyMap.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    if (!claudeKey) return res.json({ error: 'Missing ANTHROPIC key' });

    // Get businesses with auto_reply enabled
    const { data: businesses } = await sb.from('businesses').select('*');
    const eligibleBiz = (businesses || []).filter((b: any) =>
      b.schedule?.auto_reply_enabled &&
      b.social?.facebook?.tokens?.META_PAGE_ID &&
      b.social?.facebook?.tokens?.META_ACCESS_TOKEN
    );
    if (!eligibleBiz.length) return res.json({ message: 'No businesses with auto_reply enabled', replied: 0 });

    const results: any[] = [];
    let totalReplied = 0;
    const MAX_PER_RUN = 10; // safety limit

    for (const biz of eligibleBiz) {
      if (totalReplied >= MAX_PER_RUN) break;
      const r: any = { business: biz.name, replied: 0, checked: 0, errors: [] };
      const pageId = biz.social.facebook.tokens.META_PAGE_ID;
      const accessToken = biz.social.facebook.tokens.META_ACCESS_TOKEN;

      try {
        // 1. Get posts from last 7 days
        const sevenDaysAgo = Math.floor((Date.now() - 7 * 86400000) / 1000);
        const postsR = await fetch(
          `https://graph.facebook.com/v25.0/${pageId}/published_posts?fields=id,message,created_time&since=${sevenDaysAgo}&limit=30&access_token=${accessToken}`
        );
        const postsD = await postsR.json();
        if (postsD.error) { r.errors.push('posts: ' + postsD.error.message); results.push(r); continue; }
        const recentPosts = postsD.data || [];

        // 2. For each post, get comments
        for (const post of recentPosts) {
          if (totalReplied >= MAX_PER_RUN) break;
          const commentsR = await fetch(
            `https://graph.facebook.com/v25.0/${post.id}/comments?fields=id,message,from,created_time&filter=stream&order=reverse_chronological&limit=20&access_token=${accessToken}`
          );
          const commentsD = await commentsR.json();
          if (commentsD.error) { r.errors.push(`comments on ${post.id}: ${commentsD.error.message}`); continue; }

          for (const comment of (commentsD.data || [])) {
            if (totalReplied >= MAX_PER_RUN) break;
            r.checked++;

            // Skip: own comments, empty, very short
            if (!comment.message || comment.message.length < 3) continue;
            if (comment.from?.id === pageId) continue;

            // Skip: already replied (check DB)
            const { data: existing } = await sb
              .from('comment_replies')
              .select('id')
              .eq('fb_comment_id', comment.id)
              .limit(1)
              .maybeSingle();
            if (existing) continue;

            // 2.5. Sentiment + intent classification (one Claude call, cheap)
            let sentiment: any = { score: 0, label: 'neutral', needs_human: false, reason: '' };
            try {
              const sentPrompt = `סווג את התגובה הבאה. החזר JSON בלבד, ללא טקסט נוסף:
{"score": (-1 עד 1), "label": "positive"|"neutral"|"negative"|"complaint"|"question", "needs_human": true/false, "reason": "הסבר קצר"}

needs_human = true אם: תלונה, דרישת ריפאנד, שאלה קריטית על מחיר/זמינות, איום משפטי, תגובה שלילית חריפה, שאלה שחייבת מענה אנושי ולא אוטומטי.

תגובה: "${comment.message}"

JSON:`;
              const sentRaw = await callClaude(sentPrompt, claudeKey, 200);
              let clean = sentRaw.replace(/```json\n?|```/g, '').trim();
              const fb = clean.indexOf('{'); const lb = clean.lastIndexOf('}');
              if (fb >= 0 && lb > fb) clean = clean.slice(fb, lb + 1);
              sentiment = JSON.parse(clean);
            } catch {}

            // Skip auto-reply if sentiment analysis flags it for human
            if (sentiment.needs_human || sentiment.score < -0.3 || sentiment.label === 'complaint') {
              await sb.from('comment_replies').insert({
                fb_comment_id: comment.id,
                fb_post_id: post.id,
                business_name: biz.name,
                commenter_name: comment.from?.name || null,
                commenter_id: comment.from?.id || null,
                original_text: comment.message,
                reply_text: null,
                status: 'pending_review',
                skip_reason: sentiment.reason || 'needs human attention',
                sentiment_score: sentiment.score,
                sentiment_label: sentiment.label,
                needs_attention: true,
              });
              r.checked++;
              continue;
            }

            // 3. Generate reply with Claude
            const bizContext = [
              biz.name ? `שם העסק: ${biz.name}` : '',
              biz.description ? `תיאור: ${biz.description}` : '',
              biz.tone ? `טון: ${biz.tone}` : '',
              biz.schedule?.auto_reply_personality ? `הנחיות מיוחדות למענה: ${biz.schedule.auto_reply_personality}` : '',
            ].filter(Boolean).join('\n');

            // KB context — for accurate answers on prices, services, etc.
            const kbForReply = await getBizKnowledgeBase(sb, biz.id, 8_000);
            const kbReplyContext = kbForReply ? `\n\n📚 מידע אמיתי על העסק (השתמש בנתונים מדויקים מכאן, אל תמציא!):${kbForReply}` : '';

            // WhatsApp CTA — for commerce/sales inquiries
            const waNumber = (biz.whatsapp_number || '').replace(/\D/g, '');
            const waContext = waNumber
              ? `\n\n💬 מספר וואטסאפ של העסק: ${waNumber}. אם השאלה כוללת בירור על מחיר/זמינות/הזמנה — כלול בסוף המענה לינק קצר לוואטסאפ בפורמט: wa.me/${waNumber} (מומלץ בטקסט "מוזמן/מוזמנת לכתוב לנו ב-wa.me/${waNumber}").`
              : '';

            const prompt = `אתה מנהל קהילה בעמוד העסק הזה. ענה לתגובה בעברית, בצורה חמה, אישית ותמציתית (עד 2 משפטים). אם השאלה כוללת בירור לגבי מחיר/זמינות — השתמש במידע מהמסמכים למטה אם יש, אחרת הצע ליצור קשר. אל תשתמש באימוג'ים מוגזמים (מקסימום 1). דבר בצורה טבעית — לא יותר מדי רשמית. אל תכלול האשטגים.

${bizContext}${kbReplyContext}${waContext}

תוכן הפוסט המקורי: "${(post.message || '').slice(0, 200)}"

התגובה של ${comment.from?.name || 'משתמש'}: "${comment.message}"

החזר רק את טקסט המענה, בלי שום טקסט נוסף:`;

            let replyText = '';
            try {
              replyText = await callClaude(prompt, claudeKey, 300);
              replyText = replyText.trim().replace(/^["']|["']$/g, '');
            } catch (e: any) {
              r.errors.push(`claude ${comment.id}: ${e.message}`);
              continue;
            }

            if (!replyText || replyText.length < 2) continue;

            // 4. Post reply to FB
            try {
              const postR = await fetch(
                `https://graph.facebook.com/v25.0/${comment.id}/comments`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ message: replyText, access_token: accessToken }),
                }
              );
              const postD = await postR.json();
              if (postD.error) {
                // Save as failed so we don't retry
                await sb.from('comment_replies').insert({
                  fb_comment_id: comment.id,
                  fb_post_id: post.id,
                  business_name: biz.name,
                  commenter_name: comment.from?.name || null,
                  commenter_id: comment.from?.id || null,
                  original_text: comment.message,
                  reply_text: replyText,
                  status: 'failed',
                  skip_reason: postD.error.message,
                });
                r.errors.push(`reply ${comment.id}: ${postD.error.message}`);
                continue;
              }

              // 5. Save success
              await sb.from('comment_replies').insert({
                fb_comment_id: comment.id,
                fb_post_id: post.id,
                business_name: biz.name,
                commenter_name: comment.from?.name || null,
                commenter_id: comment.from?.id || null,
                original_text: comment.message,
                reply_text: replyText,
                reply_fb_id: postD.id,
                status: 'replied',
                sentiment_score: sentiment.score,
                sentiment_label: sentiment.label,
                needs_attention: false,
              });
              r.replied++;
              totalReplied++;
            } catch (e: any) {
              r.errors.push(`post ${comment.id}: ${e.message}`);
            }
          }
        }
      } catch (e: any) { r.errors.push('fatal: ' + e.message); }
      if (r.errors.length === 0) delete r.errors;
      results.push(r);
    }

    res.json({ message: `Replied to ${totalReplied} comments`, replied: totalReplied, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Query recent replies for dashboard display
app.get('/api/replies', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  let q = sb.from('comment_replies').select('*').order('created_at', { ascending: false }).limit(100);
  if (req.query.business) q = q.eq('business_name', req.query.business);
  if (req.query.days) q = q.gte('created_at', new Date(Date.now() - Number(req.query.days) * 86400000).toISOString());
  const { data } = await q;
  res.json(data || []);
});

// Mark a flagged comment as handled (so it stops appearing in alerts)
app.post('/api/replies/:id/handle', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { error } = await sb.from('comment_replies').update({ needs_attention: false, status: 'handled' }).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// Delete/retract a reply (removes from FB + marks as deleted in DB)
app.delete('/api/replies/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { data: reply } = await sb.from('comment_replies').select('*').eq('id', req.params.id).single();
  if (!reply) return res.status(404).json({ error: 'Not found' });
  // Try to delete from FB (optional)
  if (reply.reply_fb_id) {
    const { data: businesses } = await sb.from('businesses').select('*').eq('name', reply.business_name).single();
    const accessToken = businesses?.social?.facebook?.tokens?.META_ACCESS_TOKEN;
    if (accessToken) {
      try {
        await fetch(`https://graph.facebook.com/v25.0/${reply.reply_fb_id}?access_token=${accessToken}`, { method: 'DELETE' });
      } catch {}
    }
  }
  await sb.from('comment_replies').update({ status: 'deleted' }).eq('id', req.params.id);
  res.json({ ok: true });
});

// GET metrics history for a post or business
app.get('/api/metrics', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  let q = sb.from('post_metrics').select('*').order('date', { ascending: false });
  if (req.query.post_id) q = q.eq('post_id', req.query.post_id);
  if (req.query.business) q = q.eq('business_name', req.query.business);
  if (req.query.days) q = q.gte('date', new Date(Date.now() - Number(req.query.days) * 86400000).toISOString().split('T')[0]);
  q = q.limit(500);
  const { data } = await q;
  res.json(data || []);
});

// ══════════════════════════════════════════════════════════════
// CRON — Daily business + competitor rescan
// ══════════════════════════════════════════════════════════════

// Helper: run Apify actor and wait for results
async function runApify(actorId: string, input: any, apifyToken: string): Promise<any[]> {
  const runR = await fetch(`https://api.apify.com/v2/acts/${actorId}/runs?token=${apifyToken}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const run = await runR.json();
  if (run.error || !run.data?.id) return [];
  const runId = run.data.id;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 3000));
    const sr = await fetch(`https://api.apify.com/v2/actor-runs/${runId}?token=${apifyToken}`);
    const sd = await sr.json();
    if (sd.data?.status === 'SUCCEEDED') {
      const dr = await fetch(`https://api.apify.com/v2/datasets/${run.data.defaultDatasetId}/items?token=${apifyToken}&limit=30`);
      return await dr.json();
    }
    if (sd.data?.status !== 'RUNNING' && sd.data?.status !== 'READY') return [];
  }
  return [];
}

// Helper: call Claude — throws on API error so callers get a meaningful message
// Tries newest model first, falls back to older ones if any API error
async function callClaude(prompt: string, apiKey: string, maxTokens = 1200): Promise<string> {
  const MODELS = ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-5-6'];
  let lastErr = '';
  for (const model of MODELS) {
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
      });
      const d = await r.json() as any;
      if (d.error) { lastErr = `${model}: ${d.error.message || JSON.stringify(d.error)}`; continue; }
      if (!r.ok) { lastErr = `${model}: HTTP ${r.status}`; continue; }
      const text = d.content?.[0]?.text || '';
      if (text) return text;
      lastErr = `${model}: empty response`;
    } catch (e: any) { lastErr = `${model}: ${e.message}`; }
  }
  throw new Error(`Claude API failed — ${lastErr}`);
}

// Gemini text-generation helper — same API surface as callClaude, half the cost.
// Used as fallback when Anthropic key isn't set, or as primary when PREFER_GEMINI=1.
async function callGemini(prompt: string, apiKey: string, maxTokens = 1200): Promise<string> {
  const MODELS = ['gemini-2.5-pro', 'gemini-2.5-flash'];
  let lastErr = '';
  for (const model of MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 },
        }),
      });
      const d = await r.json() as any;
      if (d.error) { lastErr = `${model}: ${d.error.message || JSON.stringify(d.error)}`; continue; }
      const text = d.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (text) return text;
      lastErr = `${model}: empty response`;
    } catch (e: any) { lastErr = `${model}: ${e.message}`; }
  }
  throw new Error(`Gemini text gen failed — ${lastErr}`);
}

// Smart text generator — tries Gemini first (cheap), falls back to Claude (high quality).
// Set PREFER_CLAUDE=1 in env to flip the order for quality-critical calls.
async function callText(prompt: string, claudeKey: string | null, geminiKey: string | null, maxTokens = 1200): Promise<string> {
  const preferClaude = process.env.PREFER_CLAUDE === '1';
  const order = preferClaude
    ? [{ name: 'claude', key: claudeKey, fn: callClaude }, { name: 'gemini', key: geminiKey, fn: callGemini }]
    : [{ name: 'gemini', key: geminiKey, fn: callGemini }, { name: 'claude', key: claudeKey, fn: callClaude }];
  const errs: string[] = [];
  for (const { name, key, fn } of order) {
    if (!key) { errs.push(`${name}: no key`); continue; }
    try { return await fn(prompt, key, maxTokens); }
    catch (e: any) { errs.push(`${name}: ${e.message}`); }
  }
  throw new Error(`All text providers failed — ${errs.join(' | ')}`);
}

// Gemini structured JSON helper — uses responseMimeType:application/json
async function callGeminiForJson(prompt: string, schema: any, apiKey: string, maxTokens = 8000): Promise<any> {
  const MODELS = ['gemini-2.5-pro', 'gemini-2.5-flash'];
  let lastErr = '';
  for (const model of MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: maxTokens,
            temperature: 0.7,
            responseMimeType: 'application/json',
            responseSchema: schema,
          },
        }),
      });
      const d = await r.json() as any;
      if (d.error) { lastErr = `${model}: ${d.error.message || JSON.stringify(d.error)}`; continue; }
      const text = d.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!text) { lastErr = `${model}: empty response`; continue; }
      try { return JSON.parse(text); } catch (e: any) { lastErr = `${model}: parse failed — ${e.message}`; }
    } catch (e: any) { lastErr = `${model}: ${e.message}`; }
  }
  throw new Error(`Gemini structured JSON failed — ${lastErr}`);
}

// Smart structured JSON generator — Gemini first (cheap), Claude fallback.
async function callTextForJson(prompt: string, schema: any, claudeKey: string | null, geminiKey: string | null, maxTokens = 8000): Promise<any> {
  const preferClaude = process.env.PREFER_CLAUDE === '1';
  const order = preferClaude
    ? [{ name: 'claude', key: claudeKey, fn: callClaudeForJson }, { name: 'gemini', key: geminiKey, fn: callGeminiForJson }]
    : [{ name: 'gemini', key: geminiKey, fn: callGeminiForJson }, { name: 'claude', key: claudeKey, fn: callClaudeForJson }];
  const errs: string[] = [];
  for (const { name, key, fn } of order) {
    if (!key) { errs.push(`${name}: no key`); continue; }
    try { return await fn(prompt, schema, key, maxTokens); }
    catch (e: any) { errs.push(`${name}: ${e.message}`); }
  }
  throw new Error(`All JSON providers failed — ${errs.join(' | ')}`);
}

// Helper: call Claude and force structured JSON output via tool_use
// Guaranteed to return an object matching the schema — no prompt-based JSON coaxing needed.
async function callClaudeForJson(
  prompt: string,
  schema: any,
  apiKey: string,
  maxTokens = 8000
): Promise<any> {
  const MODELS = ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-5-6'];
  let lastErr = '';
  for (const model of MODELS) {
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          tools: [{ name: 'return_structured_data', description: 'Return the structured data the user requested', input_schema: schema }],
          tool_choice: { type: 'tool', name: 'return_structured_data' },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const d = await r.json() as any;
      if (d.error) { lastErr = `${model}: ${d.error.message || JSON.stringify(d.error)}`; continue; }
      if (!r.ok) { lastErr = `${model}: HTTP ${r.status}`; continue; }
      // Find tool_use block
      const toolUse = (d.content || []).find((c: any) => c.type === 'tool_use');
      if (toolUse?.input) return toolUse.input;
      lastErr = `${model}: no tool_use in response (stop_reason=${d.stop_reason})`;
    } catch (e: any) { lastErr = `${model}: ${e.message}`; }
  }
  throw new Error(`Claude structured JSON failed — ${lastErr}`);
}

// Claude call with system prompt caching (for expensive contexts like KB + visual_identity)
// Usage: cached "system" content (≥1024 tokens) is charged at 10% on subsequent calls within 5min
async function callClaudeWithCache(
  cachedSystem: string,
  userPrompt: string,
  apiKey: string,
  maxTokens = 1200
): Promise<string> {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: maxTokens,
      system: [
        { type: 'text', text: cachedSystem, cache_control: { type: 'ephemeral' } }
      ],
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });
  const d = await r.json();
  // An API error (credit, rate limit, bad model) used to come back as '' and
  // the caller quietly published a one-line fallback post.
  if (d.error) throw new Error(`Claude: ${d.error.message || d.error.type}`);
  return d.content?.[0]?.text || '';
}

// Build a cacheable "business context" string — shared across many Claude calls per business
function buildBusinessContext(biz: any, kbContent: string = '', _fbSamples: string[] = []): string {
  return `BUSINESS PROFILE — cached context for ${biz.name}

Business name: ${biz.name}
Description: ${biz.description || 'N/A'}
URL: ${biz.url || 'N/A'}
Tone: ${biz.tone || 'warm, professional'}
Target audience: ${biz.target_audience || 'N/A'}

VISUAL IDENTITY (brand look):
"""
${biz.visual_identity || 'Professional, clean, modern brand.'}
"""

${biz.scan_result && Object.keys(biz.scan_result).length > 0 ? `BRAND INSIGHTS:\n${JSON.stringify(biz.scan_result)}\n\n` : ''}${kbContent ? `KNOWLEDGE BASE DOCUMENTS:\n${kbContent}\n\n` : ''}GUIDELINES:
- Always speak in first person plural ("אנחנו"), never singular ("אני")
- Reference real facts from the knowledge base — never invent prices/services
- Match the brand tone and visual identity
- Keep content specific and concrete, never generic`;
}

// Helper: fetch website content — try direct first, fallback to Apify for SPAs
async function fetchWebsiteContent(url: string, apifyToken?: string): Promise<string> {
  // Try direct fetch first (fast)
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MarketingBot/1.0)' },
    });
    const html = await r.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > 100) return text.slice(0, 4000);
  } catch {} finally { clearTimeout(timer); }

  // Direct fetch got too little content (SPA) — use Apify headless browser
  if (apifyToken) {
    try {
      const items = await runApify('apify~website-content-crawler', {
        startUrls: [{ url }], maxCrawlPages: 3, maxCrawlDepth: 1,
        crawlerType: 'playwright:firefox',
      }, apifyToken);
      const text = items.map((i: any) => i.text || i.body || '').filter(Boolean).join('\n\n').trim();
      if (text.length > 50) return text.slice(0, 4000);
    } catch {}
  }
  return '';
}

// Helper: fetch FB posts via Meta Graph API (fast, no Apify needed)
async function fetchFBPosts(pageId: string, accessToken: string): Promise<any[]> {
  try {
    const r = await fetch(`https://graph.facebook.com/v25.0/${pageId}/posts?fields=message,created_time,shares&limit=15&access_token=${accessToken}`);
    const d = await r.json();
    if (!d.data) return [];
    return d.data.filter((p: any) => p.message).map((p: any) => ({
      text: p.message || '',
      likes: 0,
      comments: 0,
      shares: p.shares?.count || 0,
      date: p.created_time,
    }));
  } catch { return []; }
}

app.get('/api/cron/scan', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    // Pick one business: by ?name= param, or the one least recently scanned
    const bizName = req.query.name;
    let businesses: any[];
    if (bizName) {
      const { data } = await sb.from('businesses').select('*').eq('name', bizName).limit(1);
      businesses = data || [];
    } else {
      // Get all, sort by scan date (oldest first), pick first
      const { data } = await sb.from('businesses').select('*').order('visual_extracted_at', { ascending: true, nullsFirst: true }).limit(1);
      businesses = data || [];
    }
    if (!businesses.length) return res.json({ message: 'No businesses to scan', scanned: 0 });

    const biz = businesses[0];

    // Get API keys
    const { data: keys } = await sb.from('user_api_keys').select('key_name, key_value').limit(20);
    const keyMap: Record<string, string> = {};
    for (const k of (keys || [])) keyMap[k.key_name] = k.key_value;
    const claudeKey = keyMap.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    const apifyToken = keyMap.APIFY_API_TOKEN || process.env.APIFY_TOKEN || process.env.APIFY_API_TOKEN || '';
    if (!claudeKey) return res.json({ error: 'Missing ANTHROPIC key', scanned: 0 });

    const steps: string[] = [];
    let websiteContent = '';
    let fbPosts: any[] = [];

    // 1. Fetch website (direct first, Apify fallback for SPAs)
    if (biz.url) {
      try {
        websiteContent = await fetchWebsiteContent(biz.url.trim(), apifyToken);
        steps.push('website: ' + websiteContent.length + ' chars');
      } catch (e: any) { steps.push('website: error ' + e.message); }
    }

    // 2. Fetch FB posts via Meta Graph API (no Apify)
    const pageAccessToken = biz.social?.facebook?.tokens?.META_PAGE_ACCESS_TOKEN;
    const pageId = biz.social?.facebook?.tokens?.META_PAGE_ID;
    if (pageId && pageAccessToken) {
      try {
        fbPosts = await fetchFBPosts(pageId, pageAccessToken);
        steps.push('fb: ' + fbPosts.length + ' posts');
      } catch (e: any) { steps.push('fb: error ' + e.message); }
    } else {
      steps.push('fb: no tokens');
    }

    // 3. Claude analysis
    const websiteInfo = websiteContent ? `\nתוכן מהאתר:\n${websiteContent.slice(0, 1500)}` : '';
    const ownPostsInfo = fbPosts.length > 0 ? `\nפוסטים אחרונים:\n${fbPosts.slice(0, 5).map(p => `- "${p.text.slice(0, 80)}..."`).join('\n')}` : '';

    const raw = await callClaude(`אתה מנתח שיווקי. נתח את העסק "${biz.name}" (${biz.description || ''}).${websiteInfo}${ownPostsInfo}

החזר JSON קצר ותמציתי בלבד (ללא טקסט נוסף). כל ערך מחרוזת — עד 30 מילים. כל מערך — עד 3 פריטים.
{"tone":"טון","audience":"קהל","strengths":["1","2"],"contentIdeas":["1","2","3"],"topThemes":["1","2"],"bestHooks":["1","2"],"gaps":["1"],"recommendation":"המלצה"}`, claudeKey, 2000);
    let analysis: any = {};
    try {
      // Strip markdown fences and try parsing
      let clean = raw.replace(/```json\n?|```/g, '').trim();
      // Find first { and last } for extraction
      const firstBrace = clean.indexOf('{');
      const lastBrace = clean.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        clean = clean.slice(firstBrace, lastBrace + 1);
      }
      analysis = JSON.parse(clean);
      steps.push('analysis: ' + Object.keys(analysis).join(','));
    } catch (e: any) {
      steps.push('json parse error: ' + e.message);
      steps.push('raw len: ' + raw.length + ', start: ' + raw.slice(0, 120).replace(/\n/g, '\\n'));
    }

    const updateData: any = {
      scan_result: analysis,
      full_scan_data: { websiteContent: websiteContent.slice(0, 2000), fbPosts: fbPosts.slice(0, 10), analysis },
      visual_extracted_at: new Date().toISOString(),
    };

    // 4. Auto-generate visual_identity if empty
    if (!biz.visual_identity && websiteContent) {
      try {
        const viRaw = await callClaude(`You are a brand visual consultant. Write a concise VISUAL IDENTITY description in English for AI image/video generation. Include: what the product/service physically LOOKS LIKE, signature visual elements, color palette, photographic style, mood, and 3-5 specific visual motifs. Output ONLY a single paragraph of 80-150 words.

Business: ${biz.name}
Website: ${biz.url || 'N/A'}
Description: ${biz.description || 'N/A'}
Website content: ${websiteContent.slice(0, 500)}`, claudeKey, 500);
        if (viRaw.trim()) updateData.visual_identity = viRaw.trim();
        steps.push('visual_identity: generated');
      } catch (e: any) { steps.push('visual_identity: error ' + e.message); }
    }

    await sb.from('businesses').update(updateData).eq('id', biz.id);
    steps.push('saved');

    res.json({ message: 'Scan complete', business: biz.name, steps });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// FACEBOOK OAUTH — connect pages via official flow
// ══════════════════════════════════════════════════════════════

// Env vars sometimes have trailing whitespace/newlines — trim defensively
const FB_APP_ID = (process.env.FB_APP_ID || '').trim();
const FB_APP_SECRET = (process.env.FB_APP_SECRET || '').trim();
const PROD_URL = 'https://dashboard-steel-delta-52.vercel.app';

// This app is still in development mode in Meta: posts published through it are visible
// only to the app's own admins (happened Apr-Dec 2026). Block connecting through it.
// Setting FB_APP_ID to a live app lifts the block by itself.
const FB_DEV_MODE_APP_IDS = ['1258492312537006'];
const fbLoginBlocked = () => FB_DEV_MODE_APP_IDS.includes(FB_APP_ID);
const FB_BLOCKED_PAGE = `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>החיבור לפייסבוק חסום</title>
<body style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:12vh auto;padding:0 20px;line-height:1.7;color:#1f2937">
<h1 style="font-size:24px">החיבור מחדש לפייסבוק חסום בכוונה</h1>
<p>הפרסום לפייסבוק ולאינסטגרם מחובר דרך אפליקציה אחרת, ואין צורך להתחבר שוב.</p>
<p>הכפתור הזה מתחבר דרך אפליקציה שנמצאת במצב פיתוח. פוסטים שעולים דרכה לא נראים לציבור.</p>
<p>אם הפרסום הפסיק לעבוד, צריך קודם להעביר את הדשבורד לאפליקציה הפעילה.</p>
<p><a href="/">חזרה לדשבורד</a></p></body></html>`;

// Step 1: Redirect user to Facebook login dialog
// Accepts user_id via query (?u=...) or auth header so we can attribute pages
// even when the browser navigates here directly (no Bearer header).
app.get('/api/auth/facebook', (req: any, res) => {
  if (!FB_APP_ID) return res.status(503).json({ error: 'FB_APP_ID not configured' });
  if (fbLoginBlocked()) return res.status(409).type('html').send(FB_BLOCKED_PAGE);
  const redirectUri = `${PROD_URL}/api/auth/facebook/callback`;
  // Verified scope names (Meta UI shows "instagram_content_publishing" but actual OAuth scope is "instagram_content_publish")
  // Note: pages_messaging + pages_manage_metadata require adding "Messenger Platform"
  // and "Page Management" use cases in Meta Developer Console. Skipped for now —
  // the DM auto-reply (#13) needs them, but adding them blocks OAuth for everything else.
  // To enable: developers.facebook.com → app → Use cases → "Add use cases" → Messenger.
  const scopes = 'pages_manage_posts,pages_read_engagement,pages_show_list,business_management,instagram_basic,instagram_content_publish';
  const state = (req.query.u as string) || req.userId || 'anon';
  const fbUrl = `https://www.facebook.com/v25.0/dialog/oauth?client_id=${FB_APP_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${scopes}&state=${state}&response_type=code`;
  res.redirect(fbUrl);
});

// Step 2: Handle callback from Facebook
app.get('/api/auth/facebook/callback', async (req, res) => {
  if (fbLoginBlocked()) return res.status(409).type('html').send(FB_BLOCKED_PAGE);
  const { code, error: fbError, state } = req.query;
  if (fbError || !code) {
    return res.redirect(`${PROD_URL}/#fb-error=${encodeURIComponent(fbError as string || 'no_code')}`);
  }
  if (!FB_APP_ID || !FB_APP_SECRET) {
    return res.redirect(`${PROD_URL}/#fb-error=app_not_configured`);
  }

  try {
    const redirectUri = `${PROD_URL}/api/auth/facebook/callback`;

    // Exchange code for user access token
    const tokenResp = await fetch(
      `https://graph.facebook.com/v25.0/oauth/access_token?client_id=${FB_APP_ID}&client_secret=${FB_APP_SECRET}&redirect_uri=${encodeURIComponent(redirectUri)}&code=${code}`
    );
    const tokenData: any = await tokenResp.json();
    if (tokenData.error) throw new Error(tokenData.error.message);
    const userToken = tokenData.access_token;

    // Exchange for long-lived token (60 days)
    const longResp = await fetch(
      `https://graph.facebook.com/v25.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${FB_APP_ID}&client_secret=${FB_APP_SECRET}&fb_exchange_token=${userToken}`
    );
    const longData: any = await longResp.json();
    const longToken = longData.access_token || userToken;

    // Get user's pages with page access tokens + linked Instagram account
    const pagesResp = await fetch(
      `https://graph.facebook.com/v25.0/me/accounts?fields=id,name,access_token,category,instagram_business_account{id,username}&access_token=${longToken}`
    );
    const pagesData: any = await pagesResp.json();
    if (pagesData.error) throw new Error(pagesData.error.message);
    const pages = (pagesData.data || []).map((p: any) => ({
      id: p.id,
      name: p.name,
      token: p.access_token,
      category: p.category,
      instagram_id: p.instagram_business_account?.id || null,
      instagram_username: p.instagram_business_account?.username || null,
    }));

    // Store pages in Supabase for this user
    const userId = state as string;
    const sb = getSupabase();
    if (sb && userId && userId !== 'anon') {
      // Save FB pages to a new table or update businesses
      // For now, store in a fb_pages helper table or directly match to businesses
      for (const page of pages) {
        // Check if there's a business matching this page name
        const { data: biz } = await sb.from('businesses')
          .select('id, social')
          .eq('user_id', userId)
          .ilike('name', `%${page.name}%`)
          .maybeSingle();

        if (biz) {
          // Auto-match: update business with FB page token + Instagram
          const social = biz.social || {};
          social.facebook = {
            ...(social.facebook || {}),
            connected: true,
            pageId: page.id,
            pageName: page.name,
            tokens: {
              ...(social.facebook?.tokens || {}),
              META_ACCESS_TOKEN: page.token,
              META_PAGE_ID: page.id,
            }
          };
          if (page.instagram_id) {
            social.instagram = {
              connected: true,
              accountId: page.instagram_id,
              username: page.instagram_username,
              tokens: {
                META_ACCESS_TOKEN: page.token, // same page token works for IG
                META_IG_ACCOUNT_ID: page.instagram_id,
              }
            };
          }
          await sb.from('businesses').update({ social }).eq('id', biz.id);
        }
      }
    }

    // Redirect back to app with pages data in hash.
    // Use Buffer.from for UTF-8 safety — btoa() throws on non-Latin1 chars (Hebrew page names).
    const pagesB64 = Buffer.from(JSON.stringify({ type: 'fb-oauth', pages }), 'utf-8').toString('base64');
    res.redirect(`${PROD_URL}/#fb-pages=${pagesB64}`);
  } catch (err: any) {
    res.redirect(`${PROD_URL}/#fb-error=${encodeURIComponent(err.message)}`);
  }
});

// Step 3: Manual page-to-business assignment
app.post('/api/auth/facebook/assign', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { businessId, pageId, pageName, pageToken, instagramId, instagramUsername } = req.body;
  if (!businessId || !pageToken) return res.status(400).json({ error: 'Missing businessId or pageToken' });

  // Verify business belongs to user
  const { data: biz } = await sb.from('businesses')
    .select('id, social')
    .eq('id', businessId)
    .eq('user_id', req.userId)
    .maybeSingle();
  if (!biz) return res.status(404).json({ error: 'Business not found' });

  const social = biz.social || {};
  social.facebook = {
    ...(social.facebook || {}),
    connected: true,
    pageId,
    pageName,
    tokens: {
      ...(social.facebook?.tokens || {}),
      META_ACCESS_TOKEN: pageToken,
      META_PAGE_ID: pageId,
    }
  };
  if (instagramId) {
    social.instagram = {
      connected: true,
      accountId: instagramId,
      username: instagramUsername,
      tokens: {
        META_ACCESS_TOKEN: pageToken,
        META_IG_ACCOUNT_ID: instagramId,
      }
    };
  }
  const { error } = await sb.from('businesses').update({ social }).eq('id', biz.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, social });
});

// Get connected FB pages for current user (from last OAuth)
app.get('/api/auth/facebook/pages', async (req: any, res) => {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });

  // Return businesses that have FB connected
  const { data } = await sb.from('businesses')
    .select('id, name, social')
    .eq('user_id', req.userId);

  const connected = (data || [])
    .filter((b: any) => b.social?.facebook?.connected)
    .map((b: any) => ({
      businessId: b.id,
      businessName: b.name,
      pageId: b.social.facebook.pageId,
      pageName: b.social.facebook.pageName,
    }));
  res.json({ connected });
});

// ══════════════════════════════════════════════════════════════
// SUPER ADMIN — platform management (admin only)
// ══════════════════════════════════════════════════════════════

async function requireAdmin(req: any, res: any, next: any) {
  if (!req.userId) return res.status(401).json({ error: 'Not authenticated' });
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { data } = await sb.from('user_profiles').select('is_admin').eq('id', req.userId).maybeSingle();
  if (!data?.is_admin) return res.status(403).json({ error: 'Admin only' });
  next();
}

// Check if current user is admin
app.get('/api/superadmin/me', async (req: any, res) => {
  if (!req.userId) return res.json({ isAdmin: false });
  const sb = getSupabase();
  if (!sb) return res.json({ isAdmin: false });
  const { data } = await sb.from('user_profiles').select('is_admin').eq('id', req.userId).maybeSingle();
  res.json({ isAdmin: !!data?.is_admin });
});

// Get all users with stats
// Merge keys into a user's app_metadata (server-side only; users cannot edit it).
async function setUserMeta(sb: any, userId: string, patch: Record<string, any>) {
  const { data } = await sb.auth.admin.getUserById(userId);
  const merged = { ...(data?.user?.app_metadata || {}), ...patch };
  const { error } = await sb.auth.admin.updateUserById(userId, { app_metadata: merged });
  if (error) throw new Error(error.message);
}
async function onlyRealBusinessIds(sb: any, ids: any): Promise<string[]> {
  const want = (Array.isArray(ids) ? ids : []).filter((x: any) => typeof x === 'string');
  if (!want.length) return [];
  const { data } = await sb.from('businesses').select('id').in('id', want);
  return (data || []).map((b: any) => b.id);
}

// Invite a user: the only way in. Creates the Supabase account, marks it approved
// (server-side app_metadata) and makes sure it has a profile row.
app.post('/api/superadmin/users/invite', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'כתובת אימייל לא תקינה' });
  try {
    // No invitation email: access is Google-only, so the person just signs in with
    // Google using this address. The account is created already confirmed.
    const { data, error } = await sb.auth.admin.createUser({ email, email_confirm: true });
    let userId = data?.user?.id;
    if (error) {
      // Already registered: find the account and just approve it.
      const { data: list } = await sb.auth.admin.listUsers({ page: 1, perPage: 1000 });
      const existing = (list?.users || []).find((u: any) => (u.email || '').toLowerCase() === email);
      if (!existing) return res.status(400).json({ error: error.message });
      userId = existing.id;
    }
    const businessIds = await onlyRealBusinessIds(sb, req.body?.businessIds);
    await setUserMeta(sb, userId!, { approved: true, business_ids: businessIds });
    const { data: prof } = await sb.from('user_profiles').select('id').eq('id', userId).maybeSingle();
    if (!prof) await sb.from('user_profiles').insert({ id: userId, email, plan: 'free', is_admin: false });
    res.json({ ok: true, email, invited: !error });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Public "get information" form on the landing page. Emails the platform owner.
// Best-effort per-IP limit plus a honeypot field; every value is length-capped and escaped.
const _inquiryHits = new Map<string, number[]>();
app.post('/api/inquiry', async (req: any, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot: bots fill this, people never see it
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const now = Date.now();
  const hits = (_inquiryHits.get(ip) || []).filter(t => now - t < 3_600_000);
  if (hits.length >= 5) return res.status(429).json({ error: 'נשלחו יותר מדי פניות. נסו שוב מאוחר יותר.' });
  hits.push(now); _inquiryHits.set(ip, hits);

  const name = String(b.name || '').trim().slice(0, 80);
  const phone = String(b.phone || '').trim().slice(0, 30);
  const email = String(b.email || '').trim().slice(0, 120);
  const message = String(b.message || '').trim().slice(0, 1000);
  if (name.length < 2) return res.status(400).json({ error: 'נא למלא שם' });
  if (!phone && !email) return res.status(400).json({ error: 'נא להשאיר טלפון או אימייל' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'כתובת אימייל לא תקינה' });

  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: admin } = await sb.from('user_profiles').select('id, email').eq('is_admin', true).limit(1).maybeSingle();
    const to = (admin?.id && await getUserKey(sb, admin.id, 'NOTIFICATION_EMAIL')) || admin?.email || process.env.REPORT_EMAIL;
    if (!to) return res.status(503).json({ error: 'לא ניתן לשלוח כרגע' });
    const html = `<div style="direction:rtl;font-family:Arial;padding:20px;max-width:520px">
      <h2>פנייה חדשה מדף הבית — בקשת מידע</h2>
      <p><b>שם:</b> ${escapeHtml(name)}</p>
      ${phone ? `<p><b>טלפון:</b> ${escapeHtml(phone)}</p>` : ''}
      ${email ? `<p><b>אימייל:</b> ${escapeHtml(email)}</p>` : ''}
      ${message ? `<p><b>הודעה:</b><br>${escapeHtml(message).replace(/\n/g, '<br>')}</p>` : ''}
    </div>`;
    const r = await sendEmail(to, `📩 בקשת מידע חדשה: ${name}`, html);
    if (!r.ok) return res.status(500).json({ error: 'השליחה נכשלה, נסו שוב' });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: 'השליחה נכשלה, נסו שוב' });
  }
});

// Businesses an admin can hand out.
app.get('/api/superadmin/businesses', requireAdmin, async (_req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { data } = await sb.from('businesses').select('id, name, color').order('name');
  res.json(data || []);
});

// Create a business (owned by the admin) and optionally give members access to it.
app.post('/api/superadmin/businesses', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'חסר שם עסק' });
    const row: Record<string, any> = { name, user_id: req.userId };
    if (b.url) row.url = String(b.url).trim().slice(0, 300);
    if (b.industry) row.industry = String(b.industry).trim().slice(0, 120);
    if (b.description) row.description = String(b.description).trim().slice(0, 2000);
    if (/^#[0-9a-fA-F]{6}$/.test(b.color || '')) row.color = b.color;
    const { data, error } = await sb.from('businesses').insert(row).select('id, name, color').single();
    if (error) return res.status(500).json({ error: error.message });
    const userIds = (Array.isArray(b.userIds) ? b.userIds : []).filter((x: any) => typeof x === 'string');
    for (const uid of userIds) {
      const { data: au } = await sb.auth.admin.getUserById(uid);
      const cur = au?.user?.app_metadata?.business_ids;
      if (!Array.isArray(cur)) continue; // admins and non-members already see/own what they need
      await setUserMeta(sb, uid, { business_ids: [...new Set([...cur, data.id])] });
    }
    res.json({ ok: true, business: data });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Set which businesses a member may use.
app.put('/api/superadmin/users/:id/businesses', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: prof } = await sb.from('user_profiles').select('is_admin').eq('id', req.params.id).maybeSingle();
    if (prof?.is_admin) return res.status(400).json({ error: 'לאדמין יש גישה לכל העסקים שלו' });
    const businessIds = await onlyRealBusinessIds(sb, req.body?.businessIds);
    await setUserMeta(sb, req.params.id, { business_ids: businessIds });
    res.json({ ok: true, businessIds });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Remove a user completely (account + profile). Never an admin, never yourself.
app.delete('/api/superadmin/users/:id', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    if (req.params.id === req.userId) return res.status(400).json({ error: 'אי אפשר למחוק את עצמך' });
    const { data: prof } = await sb.from('user_profiles').select('is_admin').eq('id', req.params.id).maybeSingle();
    if (prof?.is_admin) return res.status(400).json({ error: 'אי אפשר למחוק אדמין' });
    // Their businesses stay with the owner; only access is removed.
    const { error } = await sb.auth.admin.deleteUser(req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    await sb.from('user_profiles').delete().eq('id', req.params.id);
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Cut off or restore a user's access. Admins cannot be cut off from here.
app.put('/api/superadmin/users/:id/access', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { data: prof } = await sb.from('user_profiles').select('is_admin').eq('id', req.params.id).maybeSingle();
    if (prof?.is_admin) return res.status(400).json({ error: 'אי אפשר לחסום אדמין' });
    const approve = req.body?.approved !== false;
    await setUserMeta(sb, req.params.id, approve ? { approved: true, business_ids: (await sb.auth.admin.getUserById(req.params.id)).data?.user?.app_metadata?.business_ids ?? [] } : { approved: false });
    if (approve && !prof) {
      const { data: au } = await sb.auth.admin.getUserById(req.params.id);
      await sb.from('user_profiles').insert({ id: req.params.id, email: au?.user?.email || null, plan: 'free', is_admin: false });
    }
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get('/api/superadmin/users', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });

  // Get all user profiles
  const { data: profiles } = await sb.from('user_profiles').select('*').order('created_at', { ascending: false });

  // Get business counts per user
  const { data: bizCounts } = await sb.from('businesses').select('user_id');
  const bizMap: Record<string, number> = {};
  for (const b of (bizCounts || [])) {
    if (b.user_id) bizMap[b.user_id] = (bizMap[b.user_id] || 0) + 1;
  }

  // Get post counts per user
  const { data: postCounts } = await sb.from('content_posts').select('user_id');
  const postMap: Record<string, number> = {};
  for (const p of (postCounts || [])) {
    if (p.user_id) postMap[p.user_id] = (postMap[p.user_id] || 0) + 1;
  }

  // Get last login from auth.users
  const { data: authUsers } = await sb.auth.admin.listUsers();
  const loginMap: Record<string, string> = {};
  const metaMap: Record<string, any> = {};
  for (const u of (authUsers?.users || [])) {
    loginMap[u.id] = u.last_sign_in_at || '';
    metaMap[u.id] = u.app_metadata || {};
  }

  const users = (profiles || []).map((p: any) => ({
    id: p.id,
    email: p.email,
    plan: p.plan,
    isAdmin: p.is_admin,
    createdAt: p.created_at,
    businesses: bizMap[p.id] || 0,
    posts: postMap[p.id] || 0,
    lastLogin: loginMap[p.id] || null,
    businessIds: Array.isArray(metaMap[p.id]?.business_ids) ? metaMap[p.id].business_ids : null,
    blocked: metaMap[p.id]?.approved === false,
    pending: false,
  }));

  // Accounts that exist in Supabase Auth but were never approved (someone signed in
  // with Google, or registered, without being added). They have no access until approved.
  const known = new Set((profiles || []).map((p: any) => p.id));
  for (const u of (authUsers?.users || [])) {
    if (known.has(u.id)) continue;
    users.push({
      id: u.id, email: u.email, plan: 'free', isAdmin: false, createdAt: u.created_at,
      businesses: 0, posts: 0, lastLogin: u.last_sign_in_at || null,
      businessIds: null, blocked: false, pending: true,
    } as any);
  }

  res.json(users);
});

// Update user plan
app.put('/api/superadmin/users/:id/plan', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { plan } = req.body;
  if (!['free', 'pro'].includes(plan)) return res.status(400).json({ error: 'Invalid plan' });
  const { error } = await sb.from('user_profiles').update({ plan, updated_at: new Date().toISOString() }).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// Get platform config
app.get('/api/superadmin/config', requireAdmin, async (_req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { data, error } = await sb.from('platform_config').select('*').eq('id', 'default').maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Update platform config
app.put('/api/superadmin/config', requireAdmin, async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const allowed = ['free_max_businesses', 'free_max_posts_month', 'free_features', 'pro_price_ils', 'pro_features', 'pro_max_businesses', 'pro_max_posts_month'];
  const updates: Record<string, any> = { updated_at: new Date().toISOString() };
  for (const k of allowed) if (req.body[k] !== undefined) updates[k] = req.body[k];
  const { data, error } = await sb.from('platform_config').update(updates).eq('id', 'default').select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ══════════════════════════════════════════════════════════════
// LANDING PAGES + LEAD CAPTURE
// ══════════════════════════════════════════════════════════════

// ── L2: Public: get landing page config by custom domain hostname ──
app.get('/api/landing/domain/:hostname', async (req, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const hostname = decodeURIComponent(req.params.hostname).toLowerCase().trim();
  const { data: all } = await sb.from('businesses').select('id,name,icon,color,description,landing_page');
  const biz = (all || []).find((b: any) => {
    const cd = (b.landing_page?.custom_domain || '').toLowerCase().trim();
    return cd && (cd === hostname || cd === `www.${hostname}` || `www.${cd}` === hostname);
  });
  if (!biz || !biz.landing_page?.enabled) return res.status(404).json({ error: 'No landing page found for this domain' });
  res.json({ id: biz.id, name: biz.name, icon: biz.icon || '🏢', color: biz.color || '#6C5CE7', description: biz.description || '', landing: biz.landing_page });
});

// Public: get landing page config by slug
app.get('/api/landing/:slug', async (req, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const slug = req.params.slug.toLowerCase().replace(/[^a-z0-9-]/g, '');
  // Find business whose landing_page.slug matches
  const { data: all } = await sb.from('businesses').select('id,name,icon,color,description,landing_page');
  const biz = (all || []).find((b: any) => b.landing_page?.slug === slug);
  if (!biz || !biz.landing_page?.enabled) return res.status(404).json({ error: 'Landing page not found' });
  res.json({ id: biz.id, name: biz.name, icon: biz.icon || '🏢', color: biz.color || '#6C5CE7', description: biz.description || '', landing: biz.landing_page });
});

// Public: anonymous counter for our own sites. One visit per browser session, plus
// contact clicks, each with where the visitor came from. No names, no IP, no cookies.
const SITE_BY_HOST: Record<string, string> = { 'movingcinema.co.il': 'cinema', 'chidonivut.co.il': 'quiz' };
app.post('/api/t', express.text({ type: '*/*', limit: '2kb' }), async (req: any, res) => {
  // The row is written before answering: Vercel may freeze the function afterwards.
  try {
    const host = new URL(String(req.headers.origin || '')).hostname.replace(/^www\./, '');
    const business = SITE_BY_HOST[host];
    const sb = getSupabase();
    if (!business || !sb) return res.status(204).end();
    if (/bot|crawl|spider|headless|lighthouse|preview/i.test(String(req.headers['user-agent'] || ''))) return res.status(204).end();
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const event = ['visit', 'whatsapp', 'phone', 'email', 'form'].includes(b.e) ? b.e : null;
    if (!event) return res.status(204).end();
    await sb.from('site_events').insert({
      business, event,
      source: String(b.s || 'direct').toLowerCase().replace(/[^a-z0-9.\-]/g, '').slice(0, 40) || 'direct',
      page: String(b.u || '/').replace(/[^\w\-/%.]/g, '').slice(0, 120),
      post: /^[0-9a-f]{8}$/i.test(String(b.p || '')) ? String(b.p).toLowerCase() : null,
    });
  } catch { /* a lost count is fine */ }
  if (!res.headersSent) res.status(204).end();
});

// Public: capture a lead (+ fire owner notification email)
app.post('/api/leads', async (req, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { business_id, business_name, name, phone, email, message, source, utm_source, utm_medium } = req.body;
  if (!business_id || !name) return res.status(400).json({ error: 'business_id and name required' });
  const { data, error } = await sb.from('leads').insert({
    business_id, business_name: business_name || null,
    name, phone: phone || null, email: email || null,
    message: message || null, source: source || 'landing_page',
    utm_source: utm_source || null, utm_medium: utm_medium || null,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });

  // Fire-and-forget notification email to business owner
  (async () => {
    try {
      const { data: bizRow } = await sb.from('businesses').select('user_id, name, icon, color').eq('id', business_id).maybeSingle();
      if (!bizRow?.user_id) return;
      // Priority: user's NOTIFICATION_EMAIL key → profile email → env fallback
      const notifEmail = await getUserKey(sb, bizRow.user_id, 'NOTIFICATION_EMAIL');
      const { data: profile } = await sb.from('user_profiles').select('email').eq('id', bizRow.user_id).maybeSingle();
      const ownerEmail = notifEmail || profile?.email || process.env.REPORT_EMAIL;
      if (!ownerEmail) return;
      const html = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>ליד חדש</title></head>
<body style="font-family:-apple-system,'Segoe UI',Arial,sans-serif;background:#f5f6fa;margin:0;padding:20px;color:#1a1a2e;">
<div style="max-width:500px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
  <div style="background:linear-gradient(135deg,${bizRow.color||'#8B5CF6'},${bizRow.color||'#3B82F6'}cc);padding:24px;color:#fff;text-align:center;">
    <div style="font-size:36px;margin-bottom:8px;">${bizRow.icon||'🏢'}</div>
    <h1 style="margin:0;font-size:18px;font-weight:700;">🔔 ליד חדש!</h1>
    <div style="opacity:0.9;font-size:13px;margin-top:4px;">${bizRow.name}</div>
  </div>
  <div style="padding:24px;">
    <div style="background:#f9fafb;border-radius:12px;padding:16px;margin-bottom:16px;">
      <div style="font-size:20px;font-weight:700;color:#1a1a2e;margin-bottom:10px;">${name}</div>
      ${phone ? `<div style="margin-bottom:6px;"><a href="tel:${phone}" style="color:#25D366;font-size:14px;text-decoration:none;font-weight:600;">📱 ${phone}</a></div>` : ''}
      ${email ? `<div style="margin-bottom:6px;"><a href="mailto:${email}" style="color:#3B82F6;font-size:14px;text-decoration:none;font-weight:600;">📧 ${email}</a></div>` : ''}
      ${message ? `<div style="background:#fff;border-radius:8px;padding:10px;border:1px solid #e0e0e0;font-size:13px;color:#444;margin-top:8px;direction:rtl;line-height:1.6;">${message}</div>` : ''}
    </div>
    ${utm_source ? `<div style="color:#888;font-size:11px;margin-bottom:12px;">מקור: ${utm_source}${utm_medium?` / ${utm_medium}`:''}</div>` : ''}
    <div style="text-align:center;">
      <a href="https://dashboard-steel-delta-52.vercel.app" style="display:inline-block;background:linear-gradient(135deg,#8B5CF6,#3B82F6);color:#fff;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:600;font-size:13px;">פתח הדשבורד ←</a>
    </div>
  </div>
  <div style="background:#f5f5f7;padding:12px;text-align:center;font-size:10px;color:#999;">
    🤖 Marketing AI Platform · ${new Date().toLocaleString('he-IL')}
  </div>
</div></body></html>`;
      await sendEmail(ownerEmail, `🔔 ליד חדש: ${name} — ${bizRow.name}`, html);

      // ── Lead alert (#14) — fire-and-forget. Two delivery channels:
      // 1. Telegram (recommended) — user creates a bot via @BotFather and saves
      //    TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID in admin keys.
      // 2. CallMeBot WhatsApp (legacy) — user registers phone at callmebot.com
      //    and saves CALLMEBOT_API_KEY in admin keys.
      const lines = [
        `🔔 ליד חדש — ${bizRow.name}`,
        `👤 ${name}`,
        phone ? `📱 ${phone}` : '',
        email ? `📧 ${email}` : '',
        message ? `💬 ${message.slice(0, 200)}` : '',
      ].filter(Boolean).join('\n');

      // Telegram
      const tgToken = await getUserKey(sb, bizRow.user_id, 'TELEGRAM_BOT_TOKEN');
      const tgChatId = await getUserKey(sb, bizRow.user_id, 'TELEGRAM_CHAT_ID');
      if (tgToken && tgChatId) {
        fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: tgChatId, text: lines, parse_mode: 'HTML' }),
        }).catch(() => {});
      }

      // CallMeBot WhatsApp (legacy fallback)
      const callmebotKey = await getUserKey(sb, bizRow.user_id, 'CALLMEBOT_API_KEY');
      const notifPhone = await getUserKey(sb, bizRow.user_id, 'NOTIFICATION_PHONE');
      if (callmebotKey && notifPhone) {
        const cleanPhone = notifPhone.replace(/[^0-9]/g, '');
        const waUrl = `https://api.callmebot.com/whatsapp.php?phone=${cleanPhone}&text=${encodeURIComponent(lines)}&apikey=${callmebotKey}`;
        fetch(waUrl).catch(() => {});
      }
    } catch {}
  })();

  res.json({ ok: true, id: data.id });
});

// Auth: list leads for a business
app.get('/api/leads', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.json([]);
  const { business_id } = req.query;
  if (!business_id) return res.status(400).json({ error: 'business_id required' });
  // Verify user owns this business
  let bizQ = sb.from('businesses').select('id').eq('id', business_id as string);
  if (req.userId) bizQ = bizQ.eq('user_id', req.userId);
  const { data: biz } = await bizQ.maybeSingle();
  if (!biz) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await sb.from('leads').select('*').eq('business_id', business_id as string).order('created_at', { ascending: false }).limit(500);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data ?? []);
});

// Auth: update lead status/notes
app.put('/api/leads/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { status, notes } = req.body;
  const updates: any = {};
  if (status !== undefined) updates.status = status;
  if (notes !== undefined) updates.notes = notes;
  const { data, error } = await sb.from('leads').update(updates).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ══════════════════════════════════════════════════════════════
// L4: CONTENT TEMPLATES
// ══════════════════════════════════════════════════════════════

app.get('/api/templates', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.json([]);
  const { data, error } = await sb.from('content_templates').select('*').eq('user_id', req.userId).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data ?? []);
});

app.post('/api/templates', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Unauthorized' });
  const { name, description, prompt, platforms, tone, content_types, business_id, example_post } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const { data, error } = await sb.from('content_templates').insert({
    user_id: req.userId, name, description: description || null,
    prompt: prompt || null, platforms: platforms || [],
    tone: tone || null, content_types: content_types || [],
    business_id: business_id || null, example_post: example_post || null,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, template: data });
});

app.delete('/api/templates/:id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Unauthorized' });
  const { error } = await sb.from('content_templates').delete().eq('id', req.params.id).eq('user_id', req.userId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════════
// L1: POST PERFORMANCE CHECK (A/B tracking — fetch FB metrics for a specific post)
// ══════════════════════════════════════════════════════════════

app.post('/api/posts/:id/performance-check', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { fb_post_id, access_token } = req.body;
  if (!fb_post_id || !access_token) return res.status(400).json({ error: 'fb_post_id and access_token required' });

  try {
    // Fetch post metrics from Facebook
    const r = await fetch(`https://graph.facebook.com/v25.0/${fb_post_id}?fields=insights.metric(post_engaged_users,post_reactions_by_type_total,post_impressions)&access_token=${access_token}`);
    const d = await r.json() as any;

    // Also try simple reactions/comments/shares
    const r2 = await fetch(`https://graph.facebook.com/v25.0/${fb_post_id}?fields=likes.summary(true),comments.summary(true),shares&access_token=${access_token}`);
    const d2 = await r2.json() as any;

    const metrics: Record<string, number> = {
      likes: d2?.likes?.summary?.total_count || 0,
      comments: d2?.comments?.summary?.total_count || 0,
      shares: d2?.shares?.count || 0,
      engaged_users: d?.data?.find((x: any) => x.name === 'post_engaged_users')?.values?.[0]?.value || 0,
      impressions: d?.data?.find((x: any) => x.name === 'post_impressions')?.values?.[0]?.value || 0,
    };
    metrics['total_engagement'] = metrics.likes + metrics.comments + metrics.shares;

    // Get average across other published posts of same business to compute grade
    let { data: bizPosts } = await sb.from('content_posts')
      .select('performance')
      .eq('status', 'published')
      .neq('id', req.params.id)
      .limit(50);
    const avgEngagements = (bizPosts || []).map((p: any) => (p.performance?.likes || 0) + (p.performance?.comments || 0) + (p.performance?.shares || 0)).filter((n: number) => n > 0);
    const avg = avgEngagements.length ? Math.round(avgEngagements.reduce((a: number, b: number) => a + b, 0) / avgEngagements.length) : 0;
    const ratio = avg > 0 ? metrics.total_engagement / avg : 1;
    const grade = ratio >= 1.5 ? 'A' : ratio >= 1.0 ? 'B' : ratio >= 0.6 ? 'C' : 'D';
    const gradeLabel = { A: 'מצוין 🏆', B: 'מעל הממוצע 📈', C: 'ממוצע 📊', D: 'מתחת לממוצע 📉' }[grade];

    // Save to post performance
    await sb.from('content_posts').update({
      performance: { ...(req.body.existing_performance || {}), ...metrics, avg_peers: avg, grade, checked_at: new Date().toISOString() }
    }).eq('id', req.params.id);

    res.json({ ok: true, metrics, grade, gradeLabel, avg, ratio: Math.round(ratio * 100) / 100 });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// SEO MINI-REPORT
// ══════════════════════════════════════════════════════════════

app.post('/api/seo-report/:business_id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  try {
    let bizQ = sb.from('businesses').select('*').eq('id', req.params.business_id);
    if (req.userId) bizQ = bizQ.eq('user_id', req.userId);
    const { data: biz } = await bizQ.single();
    if (!biz) return res.status(404).json({ error: 'Business not found' });

    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    if (!claudeKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not set' });

    const kbContent = await getBizKnowledgeBase(sb, biz.id, 2000);
    const scanData = biz.scan_result || {};
    const competitorData = biz.competitor_analysis || '';

    const prompt = `You are a senior Israeli SEO consultant. Produce a practical Hebrew SEO mini-report for the following business.

Business: ${biz.name}
URL: ${biz.url || 'N/A'}
Industry: ${biz.industry || 'N/A'}
Description: ${biz.description || ''}
Scan summary: ${JSON.stringify(scanData).slice(0, 600)}
Knowledge base: ${kbContent.slice(0, 800)}
Competitor intel: ${typeof competitorData === 'string' ? competitorData.slice(0, 400) : JSON.stringify(competitorData).slice(0, 400)}

Return ONLY valid JSON (no markdown):
{
  "score": 65,
  "score_label": "בינוני",
  "score_color": "#F59E0B",
  "keywords": {
    "primary": ["מילה ראשית 1","מילה ראשית 2","מילה ראשית 3"],
    "long_tail": ["ביטוי ארוך 1","ביטוי ארוך 2","ביטוי ארוך 3"],
    "missing": ["הזדמנות 1","הזדמנות 2"]
  },
  "on_page": [
    {"issue":"תיאור בעיה","priority":"גבוה","fix":"מה לעשות"}
  ],
  "content_gaps": [
    {"topic":"נושא חסר","why":"למה חשוב","idea":"רעיון תוכן קונקרטי"}
  ],
  "quick_wins": ["פעולה מהירה 1","פעולה מהירה 2","פעולה מהירה 3"],
  "competitor_insight": "תובנה על המתחרים",
  "local_seo": "המלצה ספציפית ל-Local SEO"
}`;

    const raw = await callClaude(prompt, claudeKey, 1500);
    let clean = raw.replace(/```json\n?|```/g, '').trim();
    const fb = clean.indexOf('{'); const lb = clean.lastIndexOf('}');
    if (fb >= 0 && lb > fb) clean = clean.slice(fb, lb + 1);
    const report = JSON.parse(clean);

    // Cache on business
    await sb.from('businesses').update({
      scan_result: { ...(biz.scan_result || {}), seo_report: report, seo_report_at: new Date().toISOString() }
    }).eq('id', biz.id);

    res.json({ ok: true, report });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// TIKTOK PUBLISHING
// ══════════════════════════════════════════════════════════════

app.post('/api/publish/tiktok', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { post_id, access_token, privacy_level = 'FOLLOWER_OF_CREATOR' } = req.body;
  if (!post_id || !access_token) return res.status(400).json({ error: 'post_id and access_token required' });

  try {
    const { data: post } = await sb.from('content_posts').select('*').eq('id', post_id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const videoUrl = post.video_url;
    const imageUrl = post.image_url;
    const caption = [post.content, ...(post.hashtags || []).map((h: string) => h.startsWith('#') ? h : `#${h}`)].join('\n').slice(0, 2200);
    const postInfo = { title: caption, privacy_level, disable_comment: false, disable_duet: false, disable_stitch: false };

    let apiUrl: string;
    let body: any;

    if (videoUrl) {
      apiUrl = 'https://open.tiktokapis.com/v2/post/publish/video/init/';
      body = { post_info: postInfo, source_info: { source: 'PULL_FROM_URL', video_url: videoUrl } };
    } else if (imageUrl) {
      apiUrl = 'https://open.tiktokapis.com/v2/post/publish/content/init/';
      body = {
        post_info: postInfo,
        source_info: { source: 'PULL_FROM_URL', photo_images: [imageUrl], photo_cover_index: 0 },
        post_mode: 'DIRECT_POST',
        media_type: 'PHOTO',
      };
    } else {
      return res.status(400).json({ error: 'TikTok requires a video or image — generate media first' });
    }

    const r = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${access_token}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(body),
    });
    const d = await r.json() as any;

    if (d.error?.code && d.error.code !== 'ok') {
      return res.status(400).json({ error: d.error.message || d.error.code });
    }

    const publishId = d.data?.publish_id;

    // Save to DB
    await sb.from('content_posts').update({
      published_at: new Date().toISOString(),
      status: 'published',
      performance: { ...(post.performance || {}), tiktok_publish_id: publishId, tiktok_published_at: new Date().toISOString() },
    }).eq('id', post_id);

    res.json({ ok: true, publish_id: publishId });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// LINKEDIN PUBLISHING
// ══════════════════════════════════════════════════════════════

app.post('/api/publish/linkedin', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb) return res.status(503).json({ error: 'DB not configured' });
  const { post_id, access_token, author_urn } = req.body;
  if (!post_id || !access_token || !author_urn) {
    return res.status(400).json({ error: 'post_id, access_token and author_urn required' });
  }

  try {
    const { data: post } = await sb.from('content_posts').select('*').eq('id', post_id).single();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const text = [post.content, ...(post.hashtags || []).map((h: string) => h.startsWith('#') ? h : `#${h}`)].join('\n').slice(0, 3000);
    const imageUrl: string | null = post.image_url || post.pipeline?.imageUrl || null;

    // Build share content
    const shareContent: any = {
      shareCommentary: { text },
      shareMediaCategory: imageUrl ? 'IMAGE' : 'NONE',
    };

    // If there's an image, register it with LinkedIn first
    if (imageUrl) {
      // Register upload
      const regRes = await fetch('https://api.linkedin.com/v2/assets?action=registerUpload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json', 'X-Restli-Protocol-Version': '2.0.0' },
        body: JSON.stringify({
          registerUploadRequest: {
            recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
            owner: author_urn,
            serviceRelationships: [{ relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }],
          },
        }),
      });
      const regData = await regRes.json() as any;
      const uploadUrl: string = regData?.value?.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest']?.uploadUrl;
      const assetUrn: string = regData?.value?.asset;

      if (uploadUrl && assetUrn) {
        // Fetch the image and upload to LinkedIn
        const imgRes = await fetch(imageUrl);
        const imgBuf = await imgRes.arrayBuffer();
        await fetch(uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${access_token}` }, body: imgBuf });

        shareContent.media = [{ status: 'READY', media: assetUrn }];
      } else {
        shareContent.shareMediaCategory = 'NONE'; // Fallback to text-only
      }
    }

    // Create UGC post
    const ugcBody = {
      author: author_urn,
      lifecycleState: 'PUBLISHED',
      specificContent: { 'com.linkedin.ugc.ShareContent': shareContent },
      visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
    };

    const postRes = await fetch('https://api.linkedin.com/v2/ugcPosts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json', 'X-Restli-Protocol-Version': '2.0.0' },
      body: JSON.stringify(ugcBody),
    });
    const postData = await postRes.json() as any;

    if (!postRes.ok) {
      return res.status(400).json({ error: postData?.message || `LinkedIn HTTP ${postRes.status}` });
    }

    const linkedinPostId: string = postData.id || postData['com.linkedin.ugc.UGCPostUrn'];

    // Mark as published in DB
    await sb.from('content_posts').update({
      published_at: new Date().toISOString(),
      status: 'published',
      performance: { ...(post.performance || {}), linkedin_post_id: linkedinPostId, linkedin_published_at: new Date().toISOString() },
    }).eq('id', post_id);

    res.json({ ok: true, id: linkedinPostId });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// GOOGLE BUSINESS PROFILE — OAuth + Publishing
// ══════════════════════════════════════════════════════════════

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GBP_REDIRECT = `${PROD_URL}/api/auth/google/callback`;

// Step 1: Start Google OAuth
app.get('/api/auth/google', (req: any, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'GOOGLE_CLIENT_ID not configured' });
  const state = Buffer.from(JSON.stringify({ userId: req.userId || 'anon', bizId: req.query.business_id || '' })).toString('base64');
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GBP_REDIRECT,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/business.manage email profile',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

// Step 2: Handle OAuth callback
app.get('/api/auth/google/callback', async (req, res) => {
  const { code, error: gErr, state } = req.query as any;
  if (gErr || !code) return res.redirect(`${PROD_URL}/#google-error=${encodeURIComponent(gErr || 'no_code')}`);
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.redirect(`${PROD_URL}/#google-error=not_configured`);

  let stateObj: any = {};
  try { stateObj = JSON.parse(Buffer.from(state as string, 'base64').toString()); } catch {}

  const sb = getSupabase();
  if (!sb) return res.redirect(`${PROD_URL}/#google-error=db_error`);
  try {
    // Exchange code for tokens
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GBP_REDIRECT, grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json() as any;
    if (tokens.error) return res.redirect(`${PROD_URL}/#google-error=${encodeURIComponent(tokens.error)}`);

    const { access_token, refresh_token, expires_in } = tokens;
    const expires_at = new Date(Date.now() + (expires_in || 3600) * 1000).toISOString();

    const userId = stateObj.userId !== 'anon' ? stateObj.userId : null;
    if (userId) {
      await Promise.all([
        sb.from('user_api_keys').upsert({ user_id: userId, key_name: 'GOOGLE_ACCESS_TOKEN', key_value: access_token }, { onConflict: 'user_id,key_name' }),
        sb.from('user_api_keys').upsert({ user_id: userId, key_name: 'GOOGLE_TOKEN_EXPIRES_AT', key_value: expires_at }, { onConflict: 'user_id,key_name' }),
        ...(refresh_token ? [sb.from('user_api_keys').upsert({ user_id: userId, key_name: 'GOOGLE_REFRESH_TOKEN', key_value: refresh_token }, { onConflict: 'user_id,key_name' })] : []),
      ]);
    }

    // Get user profile
    const profRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${access_token}` } });
    const profile = await profRes.json() as any;

    // List GBP accounts
    const accRes = await fetch('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', { headers: { Authorization: `Bearer ${access_token}` } });
    const accData = await accRes.json() as any;
    const accounts = accData.accounts || [];

    // If bizId in state, store Google email on business social
    if (stateObj.bizId && userId) {
      const { data: biz } = await sb.from('businesses').select('social').eq('id', stateObj.bizId).maybeSingle();
      if (biz) {
        await sb.from('businesses').update({
          social: { ...(biz.social || {}), gbp: { connected: true, google_email: profile.email, account_count: accounts.length } }
        }).eq('id', stateObj.bizId);
      }
    }

    res.redirect(`${PROD_URL}/#google-connected=true&email=${encodeURIComponent(profile.email || '')}&accounts=${accounts.length}&bizId=${stateObj.bizId || ''}`);
  } catch (err: any) {
    res.redirect(`${PROD_URL}/#google-error=${encodeURIComponent(err.message)}`);
  }
});

// Helper: get valid Google access token (auto-refresh)
async function getGoogleToken(sb: any, userId: string): Promise<string | null> {
  try {
    const [{ data: atRow }, { data: rtRow }, { data: expRow }] = await Promise.all([
      sb.from('user_api_keys').select('key_value').eq('user_id', userId).eq('key_name', 'GOOGLE_ACCESS_TOKEN').maybeSingle(),
      sb.from('user_api_keys').select('key_value').eq('user_id', userId).eq('key_name', 'GOOGLE_REFRESH_TOKEN').maybeSingle(),
      sb.from('user_api_keys').select('key_value').eq('user_id', userId).eq('key_name', 'GOOGLE_TOKEN_EXPIRES_AT').maybeSingle(),
    ]);
    const accessToken = atRow?.key_value;
    const refreshToken = rtRow?.key_value;
    const expiresAt = expRow?.key_value;
    if (!accessToken) return null;
    // Valid if not expiring within 5 min
    if (expiresAt && new Date(expiresAt).getTime() > Date.now() + 300_000) return accessToken;
    if (!refreshToken || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return accessToken;
    // Refresh
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ refresh_token: refreshToken, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, grant_type: 'refresh_token' }),
    });
    const t = await r.json() as any;
    if (t.access_token) {
      const newExp = new Date(Date.now() + (t.expires_in || 3600) * 1000).toISOString();
      await Promise.all([
        sb.from('user_api_keys').upsert({ user_id: userId, key_name: 'GOOGLE_ACCESS_TOKEN', key_value: t.access_token }, { onConflict: 'user_id,key_name' }),
        sb.from('user_api_keys').upsert({ user_id: userId, key_name: 'GOOGLE_TOKEN_EXPIRES_AT', key_value: newExp }, { onConflict: 'user_id,key_name' }),
      ]);
      return t.access_token;
    }
    return accessToken;
  } catch { return null; }
}

// Get GBP accounts + locations
app.get('/api/gbp/accounts', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Auth required' });
  const token = await getGoogleToken(sb, req.userId);
  if (!token) return res.status(400).json({ error: 'Google account not connected. Visit /api/auth/google to connect.' });
  try {
    const r = await fetch('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
    const data = await r.json() as any;
    if (data.error) return res.status(400).json({ error: data.error.message });
    const accounts = data.accounts || [];
    // Fetch locations for each account
    const enriched = await Promise.all(accounts.map(async (acc: any) => {
      try {
        const lr = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${acc.name}/locations?readMask=name,title,websiteUri`, { headers: { Authorization: `Bearer ${token}` } });
        const ld = await lr.json() as any;
        return { ...acc, locations: ld.locations || [] };
      } catch { return { ...acc, locations: [] }; }
    }));
    res.json({ accounts: enriched });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Assign GBP location to a business
app.post('/api/gbp/assign', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Auth required' });
  const { business_id, location_name } = req.body;
  if (!business_id || !location_name) return res.status(400).json({ error: 'business_id and location_name required' });
  const { data: biz } = await sb.from('businesses').select('social').eq('id', business_id).eq('user_id', req.userId).single();
  if (!biz) return res.status(404).json({ error: 'Business not found' });
  await sb.from('businesses').update({
    social: { ...(biz.social || {}), gbp: { ...(biz.social?.gbp || {}), location_name, connected: true } }
  }).eq('id', business_id);
  res.json({ ok: true });
});

// Get GBP reviews for a business
app.get('/api/gbp/reviews/:business_id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Auth required' });
  const { data: biz } = await sb.from('businesses').select('social').eq('id', req.params.business_id).eq('user_id', req.userId).single();
  if (!biz) return res.status(404).json({ error: 'Business not found' });
  const locationName = biz.social?.gbp?.location_name;
  if (!locationName) return res.status(400).json({ error: 'GBP location not assigned to this business' });
  const token = await getGoogleToken(sb, req.userId);
  if (!token) return res.status(400).json({ error: 'Google account not connected' });
  try {
    const r = await fetch(`https://mybusiness.googleapis.com/v4/${locationName}/reviews?orderBy=updateTime%20desc&pageSize=20`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await r.json() as any;
    if (data.error) return res.status(400).json({ error: data.error.message });
    res.json({ reviews: data.reviews || [], averageRating: data.averageRating });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Reply to a GBP review (or generate AI reply)
app.post('/api/gbp/reviews/reply', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Auth required' });
  const { review_name, reply_text, generate_ai } = req.body;
  if (!review_name) return res.status(400).json({ error: 'review_name required' });
  const token = await getGoogleToken(sb, req.userId);
  if (!token) return res.status(400).json({ error: 'Google account not connected' });

  let finalReply = reply_text;
  if (generate_ai && !finalReply) {
    const claudeKey = await getUserKey(sb, req.userId, 'ANTHROPIC_API_KEY');
    if (claudeKey) {
      const { review_text, star_rating, business_name } = req.body;
      const p = `Write a SHORT professional Hebrew reply (2-3 sentences max) to this Google Business Profile review.
Business: ${business_name || ''}. Rating: ${star_rating || '?'}/5. Review: "${review_text || ''}"
Rules: warm, professional, in Hebrew, no generic phrases, address the specific content, sign off naturally.
Return ONLY the reply text.`;
      finalReply = await callClaude(p, claudeKey, 200);
    }
  }
  if (!finalReply) return res.status(400).json({ error: 'reply_text required or generate_ai must be true' });

  try {
    const r = await fetch(`https://mybusiness.googleapis.com/v4/${review_name}/reply`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment: finalReply.trim() }),
    });
    const data = await r.json() as any;
    if (data.error) return res.status(400).json({ error: data.error.message });
    res.json({ ok: true, reply: finalReply });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Post to GBP local posts
app.post('/api/gbp/post/:business_id', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.status(401).json({ error: 'Auth required' });
  const { data: biz } = await sb.from('businesses').select('social,url').eq('id', req.params.business_id).eq('user_id', req.userId).single();
  if (!biz) return res.status(404).json({ error: 'Business not found' });
  const locationName = biz.social?.gbp?.location_name;
  if (!locationName) return res.status(400).json({ error: 'GBP location not assigned' });
  const token = await getGoogleToken(sb, req.userId);
  if (!token) return res.status(400).json({ error: 'Google account not connected' });
  const { content, post_id, cta_type = 'LEARN_MORE', cta_url, image_url } = req.body;
  if (!content) return res.status(400).json({ error: 'content required' });
  try {
    const postBody: any = { languageCode: 'he', summary: content.slice(0, 1500) };
    if (cta_url || biz.url) postBody.callToAction = { actionType: cta_type, url: cta_url || biz.url };
    if (image_url) postBody.media = [{ mediaFormat: 'PHOTO', sourceUrl: image_url }];
    const r = await fetch(`https://mybusiness.googleapis.com/v4/${locationName}/localPosts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(postBody),
    });
    const data = await r.json() as any;
    if (data.error) return res.status(400).json({ error: data.error.message });
    // Mark content post as GBP-posted
    if (post_id) {
      const { data: cp } = await sb.from('content_posts').select('performance').eq('id', post_id).single();
      await sb.from('content_posts').update({ performance: { ...(cp?.performance || {}), gbp_post_name: data.name, gbp_posted_at: new Date().toISOString() } }).eq('id', post_id);
    }
    res.json({ ok: true, gbp_post_name: data.name });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Check Google connection status for logged-in user
app.get('/api/gbp/status', async (req: any, res) => {
  const sb = getSupabase();
  if (!sb || !req.userId) return res.json({ connected: false });
  const { data } = await sb.from('user_api_keys').select('key_value').eq('user_id', req.userId).eq('key_name', 'GOOGLE_ACCESS_TOKEN').maybeSingle();
  res.json({ connected: !!data?.key_value });
});

// ── Catch-all for unknown API routes ──
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Global error handler — catches anything that escaped per-endpoint try/catch
// and records it in the error ring buffer used by /api/cron/error-summary.
app.use((err: any, req: any, res: any, _next: any) => {
  trackError(req, err);
  if (!res.headersSent) {
    res.status(500).json({ error: err?.message || 'Internal error' });
  }
});

export default app;
