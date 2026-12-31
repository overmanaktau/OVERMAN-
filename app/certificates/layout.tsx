"use client";

import AppShell from "@/components/AppShell";
import { useAuth } from "@/components/AuthGate";

function RequireCertificatesAccess({ children }: { children: React.ReactNode }) {
  const { role, isAdmin, permissions } = useAuth();
  if (role === null) return null; // AuthGate already showed a loading/error state
  if (!isAdmin && !permissions["certificates"].canView) {
    return (
      <div className="bg-surface border border-border rounded-card p-8 max-w-md">
        <p className="text-sm text-muted">У вас нет доступа к разделу «Сертификаты».</p>
      </div>
    );
  }
  return <>{children}</>;
}

export default function CertificatesLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppShell>
      <RequireCertificatesAccess>{children}</RequireCertificatesAccess>
    </AppShell>
  );
}
