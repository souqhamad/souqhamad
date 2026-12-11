import type { ReactNode } from 'react';
import { AdminShell } from '@/components/admin/admin-shell';
import { AuthSessionProvider } from '@/hooks/use-auth-session';
import './palette.css';
import './workspace.css';

export default function AdminLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <AuthSessionProvider scope="admin">
    <div className="admin-viewport"><AdminShell>{children}</AdminShell></div>
  </AuthSessionProvider>;
}
