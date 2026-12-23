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
    <div className="center">
      <form onSubmit={onSubmit} className="card" style={{ width: 'min(340px, 100%)', display: 'grid', gap: 'var(--space-3)' }}>
        <h2>{t('signIn')}</h2>
        <div>
          <label className="label" htmlFor="staff-phone">
            {t('phone')}
          </label>
          <input
            id="staff-phone"
            className="input"
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            required
            autoComplete="tel"
          />
        </div>
        <div>
          <label className="label" htmlFor="staff-password">
            {t('password')}
          </label>
          <input
            id="staff-password"
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="current-password"
          />
        </div>
        {needTotp && (
          <div>
            <label className="label" htmlFor="staff-totp">
              TOTP
            </label>
            <input
              id="staff-totp"
              className="input"
              type="text"
              inputMode="numeric"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              required
            />
          </div>
        )}
        <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
          {busy ? '…' : t('signIn')}
        </button>
        {error && (
          <p className="text-danger small" role="alert">
            {error}
          </p>
        )}
        <p className="tiny muted">Dev seed: +201001000002 (branch admin A) · Dev-Only-Password-123!</p>
      </form>
    </div>
  );
}
