'use client';

import { useState } from 'react';
import { useI18n } from '@/lib/language-provider';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1';

/**
 * Staff login form. Wires to POST /auth/staff/login (Phase 0 auth increment).
 * Phase 0: submits and shows the raw result; session handling lands with the auth increment.
 */
export default function StaffLoginPage() {
  const { t } = useI18n();
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch(`${API_URL}/auth/staff/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, password }),
      });
      const body = await res.json();
      setResult(res.ok ? 'OK (auth lands with the auth increment)' : JSON.stringify(body));
    } catch (err) {
      setResult(`API unreachable: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} style={{ maxWidth: 320, display: 'grid', gap: 12 }}>
      <h2>{t('signIn')}</h2>
      <input
        type="tel"
        placeholder={t('phone')}
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        required
      />
      <input
        type="password"
        placeholder={t('password')}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        required
      />
      <button type="submit" disabled={busy}>
        {busy ? '…' : t('signIn')}
      </button>
      {result && <pre style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{result}</pre>}
      <p style={{ fontSize: 12, opacity: 0.7 }}>
        Dev seed: +201001000002 (branch admin A) · Dev-Only-Password-123!
      </p>
    </form>
  );
}
