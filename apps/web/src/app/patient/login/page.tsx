'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { patientOtpRequest, patientOtpVerify, ApiError } from '@/lib/patient-api';

/**
 * Patient login (F9): phone -> SMS code -> verify. No password, ever.
 */
export default function PatientLoginPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await patientOtpRequest(phone);
      setWaiting(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await patientOtpVerify(phone, code);
      router.push('/patient');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'otp_rate_limited') {
        setWaiting(false);
      }
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center">
      <div className="card" style={{ width: 'min(340px, 100%)', display: 'grid', gap: 'var(--space-4)' }}>
        <form onSubmit={sendCode} style={{ display: 'grid', gap: 'var(--space-3)' }}>
          <h2>
            {t('patientPortal')} — {t('signIn')}
          </h2>
          <div>
            <label className="label" htmlFor="patient-phone">
              {t('phone')}
            </label>
            <input
              id="patient-phone"
              className="input"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              required
              autoComplete="tel"
              disabled={waiting}
            />
          </div>
          <button className="btn btn-primary btn-block" type="submit" disabled={busy || waiting}>
            {busy ? '…' : t('sendCode')}
          </button>
        </form>

        {waiting && (
          <form onSubmit={onSubmit} style={{ display: 'grid', gap: 'var(--space-3)' }}>
            <div>
              <label className="label" htmlFor="patient-code">
                {t('code')}
              </label>
              <input
                id="patient-code"
                className="input"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                required
              />
            </div>
            <button className="btn btn-primary btn-block" type="submit" disabled={busy || code.length !== 6}>
              {busy ? '…' : t('verify')}
            </button>
          </form>
        )}

        {error && (
          <p className="text-danger small" role="alert">
            {error}
          </p>
        )}
        <p className="tiny muted">
          Dev: use the DEV_OTP code from .env (123456 by default) — no real SMS in dev.
        </p>
      </div>
    </div>
  );
}
