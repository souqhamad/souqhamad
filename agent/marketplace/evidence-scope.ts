import type { EvidenceCase, Prisma } from '@prisma/client';
import { redactEvidenceCredentials } from '@/lib/security/evidence-redaction';

type Row = Prisma.JsonObject;
const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const rows = (v: unknown) => Array.isArray(v) ? v.map(object) : [];
const fields = (row: Row, names: string[]) => Object.fromEntries(names.flatMap(key =>
  row[key] == null || typeof row[key] === 'object' || row[key] === '' ? [] : [[key, row[key]]])) as Row;

// The binding is part of the immutable hashed snapshot, never a request parameter.
export function sharedOwner(value: Prisma.JsonValue) {
  const id = object(value).sharedCaseId;
  return typeof id === 'string' ? id : undefined;
}
export function scopedMessages(messages: unknown, reporter: string, target: string, contacts = true) {
  return rows(messages).flatMap(m => {
    if ((m.senderId !== reporter && m.senderId !== target) ||
      (m.status && m.status !== 'sent') || !['text','contact_share'].includes(String(m.type)) ||
      Object.keys(object(object(m.metadata).deletedForEveryone)).length) return [];
    const phone = m.phoneNumber ?? object(m.metadata).phoneNumber;
    return [{
      sender: m.senderId === reporter ? 'المبلّغ' : 'المبلّغ عنه', createdAt: m.createdAt,
      ...(m.type === 'contact_share'
        ? { body: 'مشاركة رقم التواصل', ...(contacts && typeof phone === 'string' && { phoneNumber: phone }) }
        : { body: m.body }),
    }];
  });
}

export async function scopeEvidence(tx: Prisma.TransactionClient, item: EvidenceCase, contacts = true) {
  const listing = item.sourceType === 'Report';
  const parent = listing ? sharedOwner(item.snapshot) : undefined;
  const owner = parent ? await tx.evidenceCase.findUnique({ where: { id: parent } }) : item;
  if (!owner || owner.sourceType !== item.sourceType || owner.listingId !== item.listingId ||
      !['open','closed'].includes(owner.status) || sharedOwner(owner.snapshot) ||
      (parent && (!object(item.snapshot).versionHash || object(owner.snapshot).versionHash !== object(item.snapshot).versionHash))) return null;
  const [integrity] = await tx.$queryRaw<Array<{valid: boolean}>>`
    SELECT count(*) = ${parent ? 2 : 1} AND
      bool_and(encode(sha256(convert_to(snapshot::text,'UTF8')),'hex') = "snapshotHash") AS valid
    FROM "EvidenceCase" WHERE (id=${item.id} OR id=${owner.id}) AND status IN ('open','closed')`;
  if (!integrity?.valid) return null;
  const raw = object(redactEvidenceCredentials(item.snapshot));
  const content = parent ? object(redactEvidenceCredentials(owner.snapshot)) : raw;
  const ad = object(content.listing);
  const [reporter, target] = item.participantIds ?? [];
  const people = rows(content.participants).flatMap(p => {
    if (!p.id || (listing ? p.id !== ad.sellerId : p.id !== reporter && p.id !== target)) return [];
    return [{ role: listing ? 'المعلن' : p.id === reporter ? 'المبلّغ' : 'المبلّغ عنه',
      ...fields(p, ['name','email','phoneNumber','phoneVerified','phoneVerifiedAt','accountCreatedAt','accountStatus']) }];
  });
  const chat = !listing && item.conversationIds?.length === 1;
  const original = fields(object(raw.report), ['id','reason','details','createdAt','status']);
  const snapshot = {
    capturedAt: raw.capturedAt, report: original,
    ...(contacts && people.length && { participants: people }),
    ...(listing && ad.id && { listing: {
      ...fields(ad, ['id','title','description','category','city','status','price','priceMode','condition','createdAt','firstPublishedAt']),
      attributes: Object.fromEntries(Object.entries(object(ad.attributes)).filter(([key,v]) =>
        !/url|token|session|credential|password|secret|hash|^_|key$/i.test(key) && ['string','number','boolean'].includes(typeof v))),
    } }),
    ...(chat && { listingId: item.listingId, messages: scopedMessages(rows(raw.messages)
      .filter(m => !m.conversationId || m.conversationId === item.conversationIds[0]), reporter, target, contacts) }),
  };
  return { owner, snapshot };
}

export const eventActions = [
  'case.opened','case.viewed','case.print_prepared','case.download_prepared','case.related_viewed',
  'evidence_extend','evidence_hold','evidence_release','evidence_retry','case.owner_disposal_authorized','case.admin_disposal_authorized',
  'asset.viewed','notification.viewed','Report.update','UserReport.update',
];

export async function caseHistory(tx: Prisma.TransactionClient, item: EvidenceCase, page?: number) {
  const limit: {skip?: number; take?: number} = page ? { skip: (page - 1) * 50, take: 51 } : {};
  const [events, decisions] = await Promise.all([
    tx.evidenceEvent.findMany({ where: { caseId: item.id, action: { in: eventActions } },
      select: { action: true, createdAt: true, actorId: true, payload: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], ...limit }),
    page && page > 1 ? [] : tx.adminAuditLog.findMany({
      where: { targetId: item.sourceId, targetType: item.sourceType === 'Report' ? 'report' : 'user_report' },
      select: { action: true, createdAt: true, admin: { select: { name: true } }, metadata: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const ids = [...new Set(events.flatMap(e => e.actorId ? [e.actorId] : []))];
  const actors = ids.length ? await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const names = new Map(actors.map(a => [a.id, a.name]));
  return {
    events: events.map(e => ({ action: e.action, createdAt: e.createdAt,
      actor: e.actorId ? names.get(e.actorId) : undefined,
      ...fields(object(e.payload), ['reason','to','legacy','authority','purpose','reference']) })),
    decisions: decisions.map(d => ({ action: d.action, createdAt: d.createdAt, actor: d.admin?.name,
      ...fields(object(d.metadata), ['resolution','nextStatus','listingStatus']) })),
  };
}
