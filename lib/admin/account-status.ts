export const accountLabels = {
  active: 'نشط',
  disabled: 'معطّل إداريًا',
  self: 'محذوف ذاتيًا',
  unknown: 'مغلق دون سبب مسجّل',
};

export function accountState(user: { deletedAt?: string | null; closedBy?: string | null }) {
  if (!user.deletedAt) return 'active';
  if (user.closedBy === 'admin') return 'disabled';
  if (user.closedBy === 'self') return 'self';
  return 'unknown';
}

export const accountActions = {
  disable: 'تعطيل إداري',
  restore: 'إعادة تفعيل الحساب',
  unlink: 'فك ارتباط رقم الجوال',
  allow: 'السماح بإعادة التسجيل',
  self: 'حذف ذاتي',
  permanent: 'حذف إداري نهائي',
};

export function accountAction(action: string, metadata?: Record<string, unknown> | null) {
  if (action === 'update_user' && metadata?.operation === 'unlink_phone') return 'unlink';
  if (action === 'update_user' && metadata?.operation === 'allow_reregistration') return 'allow';
  if (action === 'update_user' && (metadata?.updates as { accountStatus?: string })?.accountStatus === 'active') return 'restore';
  if (action !== 'delete_user') return;
  if (metadata?.operation === 'self_user_delete') return 'self';
  if (metadata?.operation !== 'admin_user_delete') return;
  if (metadata.mode === 'permanent') return 'permanent';
  if (metadata.mode === 'soft') return 'disable';
}
