// Supplier registration and product submission forms on gulffast.co post here.
// Each valid submission is emailed to the sales desk. Nothing is stored and no
// files are accepted: suppliers email documents and photos to sales@ instead.
//
// Spam protection, in order of how much it actually protects:
//   1. honeypot field (hp_fax) — bots fill it; we pretend success and send nothing
//   2. timing check — a form submitted < 4 s after the page loaded is rejected
//   3. rate limit — 5 per IP per 10 minutes, counted separately from /api/enquiry
//   4. link ban in free-text fields
// The Origin check is a FILTER ONLY. It stops other websites' pages from posting
// through a visitor's browser, but any script can send a fake Origin header, so it
// must never be relied on as protection by itself.
//
// Environment variables (Vercel, never committed):
//   RESEND_API_KEY, RESEND_FROM_EMAIL  — shared with /api/enquiry
//   SUPPLIER_FORMS_TO                  — optional, defaults to sales@gulffast.co

import { NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';
import { isRateLimited } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const ALLOWED_ORIGINS = new Set(['https://gulffast.co', 'https://www.gulffast.co']);
const DEFAULT_TO = 'sales@gulffast.co';
const MIN_ELAPSED_MS = 4000;
const SEND_FAILURE =
  'We could not send your form right now. Please email sales@gulffast.co or call +966 56 867 6710.';

const COMPANY_TYPES = ['Manufacturer', 'Distributor', 'Wholesaler', 'Authorised dealer', 'Other'];
const AVAILABILITY = ['In stock', 'Made to order', 'Lead time on request'];
const CURRENCIES = ['SAR', 'USD', 'EUR', 'AED', 'CNY', 'INR'];
const PRICE_TERMS = ['EXW', 'FOB', 'CIF', 'DAP'];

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

function oneOf(value: unknown, allowed: string[]): string | null {
  return typeof value === 'string' && allowed.includes(value) ? value : null;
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

function isTrue(value: unknown): boolean {
  return value === true || value === 'true' || value === 'on';
}

/** Anything placed in an email subject: no line breaks or control characters. */
function subjectSafe(v: string): string {
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

const line = (label: string, value: string | undefined) => `${label}: ${value ?? '-'}`;

// ---------- validation ----------

interface Registration {
  formType: 'registration';
  companyName: string;
  companyType: string;
  country: string;
  registrationNumber: string;
  taxNumber?: string;
  website?: string;
  address: string;
  about: string;
  contactName: string;
  designation: string;
  email: string;
  phone: string;
  whatsapp?: string;
}

interface Product {
  formType: 'product';
  companyName: string;
  email: string;
  productName: string;
  category: string;
  subcategory?: string;
  brand?: string;
  model?: string;
  description: string;
  specifications?: string;
  countryOfOrigin: string;
  availability: string;
  leadTime?: string;
  price?: string;
  currency?: string;
  priceTerms?: string;
  moq?: string;
}

type Submission = Registration | Product;

function validateRegistration(b: Record<string, unknown>): Registration | null {
  const r = {
    companyName: req(b.companyName, 200),
    companyType: oneOf(b.companyType, COMPANY_TYPES),
    country: req(b.country, 100),
    registrationNumber: req(b.registrationNumber, 100),
    taxNumber: opt(b.taxNumber, 100),
    website: opt(b.website, 300),
    address: req(b.address, 1000),
    about: req(b.about, 3000),
    contactName: req(b.contactName, 200),
    designation: req(b.designation, 200),
    email: req(b.email, 254),
    phone: req(b.phone, 30),
    whatsapp: opt(b.whatsapp, 30)
  };
  if (Object.values(r).some((v) => v === null)) return null;
  if (!isEmail(r.email!) || !isPhone(r.phone!)) return null;
  if (r.whatsapp && !isPhone(r.whatsapp)) return null;
  if (hasLink(r.address ?? undefined) || hasLink(r.about ?? undefined)) return null;
  if (!isTrue(b.declaration) || !isTrue(b.privacy)) return null;
  return { formType: 'registration', ...(r as Omit<Registration, 'formType'>) };
}

function validateProduct(b: Record<string, unknown>): Product | null {
  const p = {
    companyName: req(b.companyName, 200),
    email: req(b.email, 254),
    productName: req(b.productName, 200),
    category: req(b.category, 200),
    subcategory: opt(b.subcategory, 200),
    brand: opt(b.brand, 100),
    model: opt(b.model, 100),
    description: req(b.description, 3000),
    specifications: opt(b.specifications, 3000),
    countryOfOrigin: req(b.countryOfOrigin, 100),
    availability: oneOf(b.availability, AVAILABILITY),
    leadTime: opt(b.leadTime, 100),
    price: opt(b.price, 50),
    currency: b.currency ? oneOf(b.currency, CURRENCIES) : undefined,
    priceTerms: b.priceTerms ? oneOf(b.priceTerms, PRICE_TERMS) : undefined,
    moq: opt(b.moq, 100)
  };
  if (Object.values(p).some((v) => v === null)) return null;
  if (!isEmail(p.email!)) return null;
  if (hasLink(p.description ?? undefined) || hasLink(p.specifications ?? undefined)) return null;
  if (!isTrue(b.rights) || !isTrue(b.accuracy)) return null;
  return { formType: 'product', ...(p as Omit<Product, 'formType'>) };
}

// ---------- email ----------

function buildEmail(s: Submission): { subject: string; text: string } {
  if (s.formType === 'registration') {
    return {
      subject: subjectSafe(`New Supplier Registration — ${s.companyName} — ${s.country}`),
      text: [
        'COMPANY',
        line('Company name', s.companyName),
        line('Company type', s.companyType),
        line('Country', s.country),
        line('Business registration number', s.registrationNumber),
        line('Tax / VAT number', s.taxNumber),
        line('Website', s.website),
        line('Address', s.address),
        line('About the company', s.about),
        '',
        'CONTACT PERSON',
        line('Full name', s.contactName),
        line('Designation', s.designation),
        line('Email', s.email),
        line('Phone', s.phone),
        line('WhatsApp', s.whatsapp ?? 'same as phone'),
        '',
        'Declaration and privacy consent: both ticked.',
        'Documents and logo: supplier was asked to email them to sales@gulffast.co.'
      ].join('\n')
    };
  }
  return {
    subject: subjectSafe(`New Product Submission — ${s.productName} — ${s.companyName}`),
    text: [
      'SUPPLIER',
      line('Company name', s.companyName),
      line('Email used at registration', s.email),
      '',
      'PRODUCT',
      line('Product name', s.productName),
      line('Category', s.category),
      line('Subcategory', s.subcategory),
      line('Brand', s.brand),
      line('Model / part number', s.model),
      line('Description', s.description),
      line('Specifications', s.specifications),
      line('Country of origin', s.countryOfOrigin),
      line('Availability', s.availability),
      line('Lead time', s.leadTime),
      '',
      'COMMERCIAL — CONFIDENTIAL, NEVER PUBLISH',
      line('Price', s.price),
      line('Currency', s.currency),
      line('Price terms', s.priceTerms),
      line('Minimum order quantity', s.moq),
      '',
      'Rights and accuracy confirmations: both ticked.',
      'Photos, datasheets, certificates: supplier was asked to email them to sales@gulffast.co.'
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

  if (isRateLimited(`supplier:${clientIp(request)}`)) {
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

  const submission: Submission | null =
    body.formType === 'registration'
      ? validateRegistration(body)
      : body.formType === 'product'
        ? validateProduct(body)
        : null;

  if (!submission) {
    return reply(
      origin,
      { ok: false, error: 'Please fill in all required fields correctly. Web links are only accepted in the Website field.' },
      400
    );
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not configured.');
    return reply(origin, { ok: false, error: SEND_FAILURE }, 500);
  }

  const { subject, text } = buildEmail(submission);
  try {
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL || 'GulfFast Website <onboarding@resend.dev>',
      to: process.env.SUPPLIER_FORMS_TO || DEFAULT_TO,
      subject,
      text,
      replyTo: submission.email
    });
    if (error) {
      console.error('Resend send error (supplier-portal):', error);
      return reply(origin, { ok: false, error: SEND_FAILURE }, 502);
    }
  } catch (error) {
    console.error('Failed to send supplier-portal email:', error);
    return reply(origin, { ok: false, error: SEND_FAILURE }, 502);
  }

  return reply(origin, { ok: true });
}
