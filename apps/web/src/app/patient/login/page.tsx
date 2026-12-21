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
    <div style={{ maxWidth: 320, display: 'grid', gap: 16 }}>
      <form onSubmit={sendCode} style={{ display: 'grid', gap: 12 }}>
        <h2>
          {t('patientPortal')} — {t('signIn')}
        </h2>
        <input
          type="tel"
          placeholder={t('phone')}
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          required
          autoComplete="tel"
          disabled={waiting}
        />
        <button type="submit" disabled={busy || waiting}>
          {busy ? '…' : t('sendCode')}
        </button>
      </form>

      {waiting && (
        <form onSubmit={onSubmit} style={{ display: 'grid', gap: 12 }}>
          <input
            type="text"
            inputMode="numeric"
            maxLength={6}
            placeholder={t('code')}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            required
          />
          <button type="submit" disabled={busy || code.length !== 6}>
            {busy ? '…' : t('verify')}
          </button>
        </form>
      )}

      {error && <p style={{ color: 'crimson', fontSize: 13 }}>{error}</p>}
      <p style={{ fontSize: 12, opacity: 0.7 }}>
        Dev: the code appears in the api log / NoneSmsSender outbox (no real SMS in dev).
      </p>
    </div>
  );
}
