// Shared HTTP helpers for every FoundIT Edge Function.
// Convention: every function responds with `{ data, error }`.

function parseAllowedOrigins(): string[] {
  const configured = Deno.env.get('ALLOWED_ORIGIN')
  if (configured) {
    return configured
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter((o) => o.length > 0 && o !== '*')
  }
  const appUrl = Deno.env.get('APP_URL')
  if (appUrl) {
    try {
      return [new URL(appUrl).origin]
    } catch {
      // Fall through to local dev origin if APP_URL is malformed.
    }
  }
  return ['http://localhost:5173']
}

const allowedOrigins = parseAllowedOrigins()

export function corsHeadersFor(req?: Request): Record<string, string> {
  const requestOrigin = req?.headers.get('Origin')?.replace(/\/+$/, '')
  const origin =
    requestOrigin && allowedOrigins.includes(requestOrigin)
      ? requestOrigin
      : allowedOrigins[0] ?? 'http://localhost:5173'

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    Vary: 'Origin',
  }
}

export const corsHeaders: Record<string, string> = corsHeadersFor()

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message)
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = corsHeaders): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

export function ok<T>(data: T, status = 200): Response {
  return json({ data, error: null }, status)
}

export function fail(status: number, message: string, code?: string): Response {
  return json({ data: null, error: { message, code } }, status)
}

function withCors(res: Response, req: Request): Response {
  const headers = new Headers(res.headers)
  for (const [key, value] of Object.entries(corsHeadersFor(req))) {
    headers.set(key, value)
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * Wrap a handler with CORS preflight handling, JSON body parsing and
 * uniform error responses. Unexpected errors never leak internals.
 */
export function serve(handler: (req: Request, body: Record<string, unknown>) => Promise<Response>) {
  Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeadersFor(req) })
    if (req.method !== 'POST') return withCors(fail(405, 'Method not allowed'), req)

    let body: Record<string, unknown> = {}
    try {
      const text = await req.text()
      body = text ? JSON.parse(text) : {}
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error()
    } catch {
      return withCors(fail(400, 'Request body must be a JSON object'), req)
    }

    try {
      return withCors(await handler(req, body), req)
    } catch (err) {
      if (err instanceof HttpError) return withCors(fail(err.status, err.message, err.code), req)
      console.error('Unhandled error:', err instanceof Error ? err.message : err)
      return withCors(fail(500, 'The server could not complete the request. Please try again.'), req)
    }
  })
}
