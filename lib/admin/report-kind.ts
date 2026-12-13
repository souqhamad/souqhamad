// A deleted conversation loses its foreign key (ON DELETE SET NULL). Keep
// reports with a known conversation reason in their original group.
export const conversationReportReasons = ['conversation_report', 'conversation_block'];

export function userReportKind(report: {
  reason: string;
  conversationId?: string | null;
  conversation?: object | null;
}) {
  return report.conversationId != null || report.conversation != null ||
    conversationReportReasons.includes(report.reason) ? 'Conversation' : 'Profile';
}

export const userReportReasonLabels: Record<string, string> = {
  conversation_report: 'بلاغ من المحادثة',
  conversation_block: 'حجب من المحادثة',
  profile_report: 'بلاغ من صفحة المعلن',
};
