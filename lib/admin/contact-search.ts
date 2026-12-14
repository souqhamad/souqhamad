import { normalizeContactPhoneNumber } from '@/lib/auth/contact-profile';

// Send a complete number separately from the URL, including on subsequent pages.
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

export function contactSearchHeaders(section: SearchSection, params: URLSearchParams) {
  const headers: Record<string, string> = {};
  for (const field of fields[section]) {
    const value = normalizeContactPhoneNumber(params.get(field));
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
    if (raw === undefined) continue;
    const value = normalizeContactPhoneNumber(raw);
    if (!value.ok || !value.phoneNumber || (fromParams[name] && fromParams[name] !== value.phoneNumber)) {
      return null;
    }
    phones[field] = value.phoneNumber;
  }
  return phones;
}
