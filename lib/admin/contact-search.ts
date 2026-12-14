import { normalizeContactPhoneNumber } from '@/lib/auth/contact-profile';

// Keep contact searches out of request URLs, including on subsequent pages.
const fields = {
  users: ['query', 'userId'],
  listings: ['query', 'seller'],
  commissions: ['query', 'sellerId'],
  moderation: ['query', 'reporterId', 'targetUserId'],
  'audit-log': ['query', 'admin'],
} as const;

export type SearchSection = keyof typeof fields;
type Field = (typeof fields)[SearchSection][number];

function header(field: Field) {
  return 'X-Admin-Contact-Search' + (field === 'query' ? '' : '-' + field);
}

function emailHeader(field: Field) {
  return 'X-Admin-Email-Search' + (field === 'query' ? '' : '-' + field);
}

export function contactSearchHeaders(section: SearchSection, params: URLSearchParams) {
  const headers: Record<string, string> = {};
  for (const field of fields[section]) {
    const text = params.get(field);
    // Also cover partial addresses and mixed Arabic text. Header values must be ASCII.
    if (text?.includes('@')) {
      headers[emailHeader(field)] = encodeURIComponent(text);
      params.delete(field);
      continue;
    }
    const value = normalizeContactPhoneNumber(text);
    if (value.ok && value.phoneNumber) {
      headers[header(field)] = value.phoneNumber;
      params.delete(field);
    }
  }
  return headers;
}

export function readContactSearch(section: SearchSection, request: Request, params: URLSearchParams) {
  const phones: Partial<Record<Field, string>> = {};
  const fromParams = contactSearchHeaders(section, params);
  for (const field of fields[section]) {
    const name = header(field);
    const raw = request.headers.get(name) ?? fromParams[name];
    const emailKey = emailHeader(field);
    const encoded = request.headers.get(emailKey) ?? fromParams[emailKey];
    if (encoded !== undefined) {
      if (raw !== undefined || params.has(field) || encoded.length > 3072 || encoded.includes(',') ||
          (fromParams[emailKey] && fromParams[emailKey] !== encoded)) return null;
      let text: string;
      try { text = decodeURIComponent(encoded); } catch { return null; }
      if (!text.includes('@') || text.length > 256 || /[\r\n\0]/.test(text)) return null;
      // Existing text filters own matching and access control. Never treat an email as a phone.
      params.set(field, text);
      continue;
    }
    if (raw === undefined) continue;
    const value = normalizeContactPhoneNumber(raw);
    if (!value.ok || !value.phoneNumber || (fromParams[name] && fromParams[name] !== value.phoneNumber)) {
      return null;
    }
    phones[field] = value.phoneNumber;
  }
  return phones;
}
