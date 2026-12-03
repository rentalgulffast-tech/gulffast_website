// The AASPEE ads landing page on gulffast.co (/aaspee-pipeline-equipment/) posts its
// enquiry form here. Each valid enquiry is emailed to the sales desk with the ad
// tracking fields (gclid, utm_*, page URL) so we can see which ad and keyword produced
// it. Nothing is stored and no files are accepted.
//
// Spam protection, in order of how much it actually protects:
//   1. honeypot field (hp_fax) — bots fill it; we pretend success and send nothing
//   2. timing check — a form submitted < 4 s after the page loaded is rejected
//   3. rate limit — 5 per IP per 10 minutes, counted separately from the other forms
//   4. link ban in free-text fields
// The Origin check is a FILTER ONLY. It stops other websites' pages from posting
// through a visitor's browser, but any script can send a fake Origin header, so it
// must never be relied on as protection by itself.
//
// Environment variables (Vercel, never committed):
//   RESEND_API_KEY, RESEND_FROM_EMAIL  — shared with /api/enquiry and /api/supplier-portal
//   LANDING_FORM_TO                    — optional, defaults to sales@gulffast.co
//
// Error messages carry no phone numbers: the page adds them after the message.

import { NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';
import { isRateLimited } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const ALLOWED_ORIGINS = new Set(['https://gulffast.co', 'https://www.gulffast.co']);
const DEFAULT_TO = 'sales@gulffast.co';
const MIN_ELAPSED_MS = 4000;
const SEND_FAILURE = 'We could not send your enquiry right now. Please try again in a few minutes.';

const PRODUCTS = ['External line-up clamps', 'Internal line-up clamps', 'Pipe roller cradles'];
const COMPANY_TYPES = [
  'Pipeline contractor / EPC',
  'Oil & gas operator or project owner',
  'Industrial construction',
  'Trader or reseller',
  'Other'
];

// ---------- helpers ----------

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function reply(origin: string | null, body: object, status = 200) {
  return NextResponse.json(body, { status, headers: corsHeaders(origin) });
}

function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return request.headers.get('x-real-ip') ?? 'unknown';
}

/** Required string, trimmed, within length. */
function req(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v.length > 0 && v.length <= max ? v : null;
}

/** Optional string: undefined if blank, null if invalid. */
function opt(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (v.length === 0) return undefined;
  return v.length <= max ? v : null;
}

/** Tracking field: never a reason to reject an enquiry. Blank, wrong type or too long is dropped. */
function track(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return v.length > 0 ? v.slice(0, max) : undefined;
}

function isEmail(v: string): boolean {
  return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

function isPhone(v: string): boolean {
  return /^[+\d][\d\s()-]{6,24}$/.test(v);
}

function hasLink(v: string | undefined): boolean {
  return !!v && /(https?:\/\/|www\.|<a\s)/i.test(v);
}

/** Anything placed in an email subject: no line breaks or control characters. */
function subjectSafe(v: string): string {
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
}

const line = (label: string, value: string | undefined) => `${label}: ${value ?? '-'}`;

// ---------- validation ----------

interface Enquiry {
  fullName: string;
  company: string;
  phone: string;
  email: string;
  products: string[];
  diameters: string;
  companyType?: string;
  quantity?: string;
  location?: string;
  dateNeeded?: string;
  message?: string;
  gclid?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  pageUrl?: string;
}

function validate(b: Record<string, unknown>): Enquiry | null {
  const e = {
    fullName: req(b.fullName, 200),
    company: req(b.company, 200),
    phone: req(b.phone, 30),
    email: req(b.email, 254),
    diameters: req(b.diameters, 300),
    quantity: opt(b.quantity, 200),
    location: opt(b.location, 200),
    dateNeeded: opt(b.dateNeeded, 10),
    message: opt(b.message, 3000)
  };
  if (Object.values(e).some((v) => v === null)) return null;
  if (!isEmail(e.email!) || !isPhone(e.phone!)) return null;
  if (e.dateNeeded && !/^\d{4}-\d{2}-\d{2}$/.test(e.dateNeeded)) return null;
  if ([e.diameters, e.quantity, e.location, e.message].some((v) => hasLink(v ?? undefined))) return null;

  if (!Array.isArray(b.products) || b.products.length === 0) return null;
  const products = PRODUCTS.filter((p) => (b.products as unknown[]).includes(p));
  if (products.length !== new Set(b.products).size) return null;

  let companyType: string | undefined;
  if (b.companyType !== undefined && b.companyType !== '') {
    if (typeof b.companyType !== 'string' || !COMPANY_TYPES.includes(b.companyType)) return null;
    companyType = b.companyType;
  }

  return {
    ...(e as Omit<Enquiry, 'products' | 'companyType'>),
    products,
    companyType,
    gclid: track(b.gclid, 300),
    utm_source: track(b.utm_source, 300),
    utm_medium: track(b.utm_medium, 300),
    utm_campaign: track(b.utm_campaign, 300),
    utm_term: track(b.utm_term, 300),
    pageUrl: track(b.pageUrl, 1000)
  };
}

// ---------- email ----------

function buildEmail(s: Enquiry): { subject: string; text: string } {
  return {
    subject: subjectSafe(`AASPEE enquiry — ${s.products.join(', ')} — ${s.company}`),
    text: [
      'ENQUIRY FROM THE AASPEE ADS LANDING PAGE',
      '',
      'CONTACT',
      line('Full name', s.fullName),
      line('Company', s.company),
      line('Company type', s.companyType),
      line('Phone', s.phone),
      line('Email', s.email),
      '',
      'REQUIREMENT',
      line('Product(s)', s.products.join(', ')),
      line('Pipe diameter(s)', s.diameters),
      line('Quantity', s.quantity),
      line('Project or site location', s.location),
      line('Date needed', s.dateNeeded),
      line('Message', s.message),
      '',
      'WHERE THE LEAD CAME FROM',
      line('gclid', s.gclid),
      line('utm_source', s.utm_source),
      line('utm_medium', s.utm_medium),
      line('utm_campaign', s.utm_campaign),
      line('utm_term (keyword)', s.utm_term),
      line('Page URL', s.pageUrl),
      '',
      'Reply to this email to answer the enquirer directly.'
    ].join('\n')
  };
}

// ---------- handlers ----------

export async function OPTIONS(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return new NextResponse(null, { status: 403 });
  return new NextResponse(null, { status: 204, headers: corsHeaders(origin) });
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');

  // Filter only — see note at the top of this file.
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    return NextResponse.json({ ok: false, error: 'Forbidden.' }, { status: 403 });
  }

  if (isRateLimited(`landing:${clientIp(request)}`)) {
    return reply(origin, { ok: false, error: 'Too many submissions. Please wait a few minutes and try again.' }, 429);
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return reply(origin, { ok: false, error: 'Invalid request.' }, 400);
  }
  if (typeof raw !== 'object' || raw === null) {
    return reply(origin, { ok: false, error: 'Invalid request.' }, 400);
  }
  const body = raw as Record<string, unknown>;

  // Honeypot: pretend success so the bot learns nothing.
  if (typeof body.hp_fax === 'string' && body.hp_fax.trim() !== '') {
    return reply(origin, { ok: true });
  }

  // Timing: elapsed time measured in the visitor's browser since the page loaded.
  const elapsed = Number(body.elapsedMs);
  if (!Number.isFinite(elapsed) || elapsed < MIN_ELAPSED_MS) {
    return reply(origin, { ok: false, error: 'Please take a moment to check your details, then submit again.' }, 400);
  }

  const enquiry = validate(body);
  if (!enquiry) {
    return reply(
      origin,
      { ok: false, error: 'Please fill in all required fields correctly. Web links are not accepted in the form.' },
      400
    );
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not configured.');
    return reply(origin, { ok: false, error: SEND_FAILURE }, 500);
  }

  const { subject, text } = buildEmail(enquiry);
  try {
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL || 'GulfFast Website <onboarding@resend.dev>',
      to: process.env.LANDING_FORM_TO || DEFAULT_TO,
      subject,
      text,
      replyTo: enquiry.email
    });
    if (error) {
      console.error('Resend send error (landing-enquiry):', error);
      return reply(origin, { ok: false, error: SEND_FAILURE }, 502);
    }
  } catch (error) {
    console.error('Failed to send landing-enquiry email:', error);
    return reply(origin, { ok: false, error: SEND_FAILURE }, 502);
  }

  return reply(origin, { ok: true });
}
