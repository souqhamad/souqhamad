export const printSections = {
  participants: 'الأطراف والتواصل والتوثيق',
  listing: 'الإعلان وتفاصيله',
  messages: 'المحادثات وجميع الرسائل وقت حفظ البلاغ',
  media: 'الصور وبيانات المقاطع وبصمات الملفات',
  commissions: 'الرسوم المرتبطة',
  history: 'سجل القضية والقرارات والتغييرات',
};
export type PrintSection = keyof typeof printSections;
export const sectionKeys = Object.keys(printSections) as PrintSection[];

export type PrintRequest = {
  reference: string;
  authority: string;
  purpose: string;
  sections: PrintSection[];
};

export type PrintRow = Record<string, unknown>;
export type PrintPacket = {
  request: PrintRequest;
  preparedAt: string;
  caseId: string;
  kind: string;
  legacy: boolean;
  capturedAt: string | null;
  snapshotHash: string;
  caseInfo: PrintRow;
  report: PrintRow;
  original: PrintRow;
  participants?: PrintRow[];
  listing?: PrintRow | null;
  conversations?: PrintRow[];
  messages?: PrintRow[];
  commissions?: PrintRow[];
  images?: PrintRow[];
  assets?: Array<{
    id: string;
    mediaType: string | null;
    status: string;
    sha256: string | null;
    byteLength: number | null;
    createdAt: string;
  }>;
  events?: PrintRow[];
  decisions?: PrintRow[];
};
