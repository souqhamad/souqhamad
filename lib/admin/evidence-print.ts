export const printSections = {
  participants: 'بيانات الحساب والتواصل والتوثيق',
  listing: 'الإعلان وتفاصيله',
  messages: 'المحادثات وجميع الرسائل وقت حفظ البلاغ',
  media: 'الصور والمقاطع المحفوظة',
  history: 'سجل القضية والقرارات والتغييرات',
};
export type PrintSection = keyof typeof printSections;
export const sectionKeys = Object.keys(printSections) as PrintSection[];

export type PrintRequest = {
  reference: string;
  authority: string;
  purpose: string;
  sections: PrintSection[];
  relatedIds?: string[];
};

export type PrintRow = Record<string, unknown>;
export type PrintPacket = {
  request: PrintRequest;
  preparedAt: string;
  caseId: string;
  kind: string;
  legacy: boolean;
  capturedAt: string | null;
  caseInfo: PrintRow;
  report: PrintRow;
  original: PrintRow;
  participants?: PrintRow[];
  listing?: PrintRow | null;
  annexes?: Array<{listingId: string; messages: PrintRow[]}>;
  listingId?: string;
  statements?: PrintRow[];
  messages?: PrintRow[];
  assets?: Array<{
    id: string;
    mediaType: string | null;
    status: string;
    createdAt: string;
  }>;
  events?: PrintRow[];
  decisions?: PrintRow[];
};
