// POST /log-qr-scan  { qr_slug, action: "SCAN" | "STORE" | "CLAIM" }
// Public (verify_jwt = false): QR scans can happen before login.
// Resolves an active collection point by slug and logs the scan to
// audit_logs with the service role (spec §27.4). A scan only changes where
// the user lands — never what they are allowed to do.

import { HttpError, ok, serve } from '../_shared/http.ts'
import { adminClient, audit } from '../_shared/supabase.ts'

const ACTIONS = new Set(['SCAN', 'STORE', 'CLAIM'])

// Per-isolate rate limit + audit deduplication to prevent unauthenticated
// flooding of audit_logs (max 15 requests/min per IP; duplicate scan logs for
// the same IP+slug+action are suppressed for 60s).
const WINDOW_MS = 60_000
const MAX_REQUESTS_PER_WINDOW = 15
const MAX_TRACKED_KEYS = 2_000
const ipHits = new Map<string, number[]>()
const recentAudit = new Map<string, number>()

function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || 'unknown'
}

function pruneOld(map: Map<string, number>, now: number): void {
  if (map.size <= MAX_TRACKED_KEYS) return
  for (const [k, ts] of map) {
    if (now - ts > WINDOW_MS) map.delete(k)
  }
}

function enforceRateLimit(ip: string, now: number): void {
  if (ipHits.size > MAX_TRACKED_KEYS) {
    for (const [k, stamps] of ipHits) {
      const fresh = stamps.filter((t) => now - t <= WINDOW_MS)
      if (fresh.length === 0) ipHits.delete(k)
      else ipHits.set(k, fresh)
    }
  }
  const recent = (ipHits.get(ip) ?? []).filter((t) => now - t <= WINDOW_MS)
  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    throw new HttpError(429, 'Too many QR requests. Please wait a minute and try again.', 'RATE_LIMITED')
  }
  recent.push(now)
  ipHits.set(ip, recent)
}

function shouldWriteAudit(ip: string, slug: string, action: string, now: number): boolean {
  pruneOld(recentAudit, now)
  const key = `${ip}:${slug}:${action}`
  const last = recentAudit.get(key)
  if (last && now - last < WINDOW_MS) return false
  recentAudit.set(key, now)
  return true
}

async function optionalUserId(req: Request): Promise<string | null> {
  const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return null
  const { data } = await adminClient().auth.getUser(token)
  return data.user?.id ?? null
}

serve(async (req, body) => {
  const now = Date.now()
  const ip = clientIp(req)
  enforceRateLimit(ip, now)

  const slug = typeof body.qr_slug === 'string' ? body.qr_slug.trim().toLowerCase() : ''
  const action = typeof body.action === 'string' ? body.action.toUpperCase() : 'SCAN'
  if (!/^[a-z0-9_-]{6,32}$/.test(slug)) throw new HttpError(404, 'This QR code is not recognised.', 'QR_NOT_FOUND')
  if (!ACTIONS.has(action)) throw new HttpError(400, 'action must be SCAN, STORE or CLAIM')

  const { data: point } = await adminClient()
    .from('collection_points')
    .select('id, name, address, description, contact, location_id, location:locations(name)')
    .eq('qr_slug', slug)
    .eq('qr_active', true)
    .eq('status', 'ACTIVE')
    .maybeSingle()

  if (!point) throw new HttpError(404, 'This QR code is no longer active.', 'QR_INACTIVE')

  if (shouldWriteAudit(ip, slug, action, now)) {
    await audit(`QR_SCAN_${action}`, { type: 'collection_point', id: point.id }, await optionalUserId(req), {
      qr_slug: slug,
    })
  }

  return ok({
    collection_point_id: point.id,
    name: point.name,
    address: point.address,
    description: point.description,
    contact: point.contact,
    location_id: point.location_id,
    // deno-lint-ignore no-explicit-any
    location_name: (point as any).location?.name ?? null,
  })
})
