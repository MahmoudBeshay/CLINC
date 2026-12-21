'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { staffLogin, ApiError } from '@/lib/api';

/**
 * Staff login (Phase 0). On success stores the access token and routes to the
 * dashboard. TOTP is enforced server-side for enabled admins; the TOTP field is
 * surfaced when the API reports totp_required.
 */
export default function StaffLoginPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await staffLogin(phone, password, totpCode || undefined);
      router.push('/staff');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'totp_required') {
        setNeedTotp(true);
      }
      setError(err instanceof Error ? err.message : 'Login failed');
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
        autoComplete="tel"
      />
      <input
        type="password"
        placeholder={t('password')}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        required
        autoComplete="current-password"
      />
      {needTotp && (
        <input
          type="text"
          inputMode="numeric"
          placeholder="TOTP"
          value={totpCode}
          onChange={(e) => setTotpCode(e.target.value)}
          required
        />
      )}
      <button type="submit" disabled={busy}>
        {busy ? '…' : t('signIn')}
      </button>
      {error && <p style={{ color: 'crimson', fontSize: 13 }}>{error}</p>}
      <p style={{ fontSize: 12, opacity: 0.7 }}>
        Dev seed: +201001000002 (branch admin A) · Dev-Only-Password-123!
      </p>
    </form>
  );
}
