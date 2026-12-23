'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, ApiError, clearAccessToken, getAccessToken, StaffMe } from '@/lib/api';
import {
  DoctorOption,
  enterLabResult,
  LabQueueOrder,
  labQueue,
  doctors,
} from '@/lib/staff-api';

/**
 * Lab work queue (Phase 2, Task 14): two sections from GET /labs/queue
 * (?status=ordered|result_ready) — branch-scoped server-side (SA/DOC: all
 * branches, BA/REC: own). Rows: patient, test, ordered date, doctor
 * (orderedBy is the doctor's USER id — mapped to a name via the /doctors
 * catalog client-side). "Enter result" is an inline form per ordered row:
 * the input type follows test.resultType (NUMERIC → number + unit shown,
 * TEXT → text) and posts POST /labs/orders/{id}/result with the single
 * matching field; 404/409/422 surface as the inline error toast (code).
 * All roles may read the queue and enter results (API-enforced).
 */
export default function LabsQueuePage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [ordered, setOrdered] = useState<LabQueueOrder[] | null>(null);
  const [ready, setReady] = useState<LabQueueOrder[] | null>(null);
  const [doctorOptions, setDoctorOptions] = useState<DoctorOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const [meRes, orderedRows, readyRows] = await Promise.all([
          apiFetch<StaffMe>('/auth/staff/me'),
          labQueue('ordered'),
          labQueue('result_ready'),
        ]);
        setMe(meRes);
        setOrdered(orderedRows);
        setReady(readyRows);
        // Best-effort name lookup for orderedBy (user id) — the queue rows
        // carry ids only. Failures just leave the fallback dash.
        doctors()
          .then(setDoctorOptions)
          .catch(() => setDoctorOptions([]));
      } catch {
        setLoadError('error');
      }
    })();
  }, [router]);

  const doctorNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of doctorOptions) m.set(d.id, d.fullName);
    return m;
  }, [doctorOptions]);

  const doctorName = (userId: string) => doctorNames.get(userId) ?? '—';

  const fmt = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  const onResultEntered = (updated: LabQueueOrder) => {
    setOrdered((prev) => (prev ? prev.filter((o) => o.id !== updated.id) : prev));
    setReady((prev) => (prev ? [updated, ...prev.filter((o) => o.id !== updated.id)] : prev));
  };

  if (!me) return <main className="page"><p className="muted">{t('loading')}</p></main>;

  if (loadError) {
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('labQueue')}</h2>
          <p className="text-danger small" role="alert">{t('errorOccurred')} ({loadError})</p>
          <div style={{ marginTop: 'var(--space-4)' }}>
            <Link className="btn" href="/staff">{t('backToDashboard')}</Link>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="page page-wide">
      <h2 className="card-title" style={{ marginTop: 0 }}>{t('labQueue')}</h2>

      {/* ---------------- Ordered: results to enter ---------------- */}
      <section className="card">
        <h3 className="card-title">
          {t('ordered')} <span className="muted small">({ordered?.length ?? 0})</span>
        </h3>
        {!ordered ? (
          <p className="muted">{t('loading')}</p>
        ) : ordered.length === 0 ? (
          <p className="muted small">{t('noResults')}</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('patient')}</th>
                  <th>{t('labTest')}</th>
                  <th>{t('orderedAt')}</th>
                  <th>{t('doctor')}</th>
                  <th>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {ordered.map((o) => (
                  <QueueRow key={o.id} order={o} doctorName={doctorName(o.orderedBy)} fmt={fmt} onEntered={onResultEntered} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ---------------- Result ready: entered results ---------------- */}
      <section className="card">
        <h3 className="card-title">
          {t('resultReady')} <span className="muted small">({ready?.length ?? 0})</span>
        </h3>
        {!ready ? (
          <p className="muted">{t('loading')}</p>
        ) : ready.length === 0 ? (
          <p className="muted small">{t('noResults')}</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('patient')}</th>
                  <th>{t('labTest')}</th>
                  <th>{t('orderedAt')}</th>
                  <th>{t('doctor')}</th>
                  <th>{t('result')}</th>
                  <th>{t('enteredAt')}</th>
                </tr>
              </thead>
              <tbody>
                {ready.map((o) => {
                  const test = o.test;
                  const isNumeric = test?.resultType === 'NUMERIC';
                  const value = isNumeric
                    ? `${o.result?.valueNumeric ?? '—'}${test?.unit ? ` ${test.unit}` : ''}`
                    : (o.result?.valueText ?? '—');
                  return (
                    <tr key={o.id}>
                      <td>{o.patientName ?? '—'}</td>
                      <td>
                        {test ? (
                          <>
                            {test.nameAr}
                            <span className="muted small"> · {test.nameEn}</span>
                          </>
                        ) : (
                          <span className="muted">{o.labTestId}</span>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmt(o.createdAt)}</td>
                      <td>{doctorName(o.orderedBy)}</td>
                      <td>{value}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{o.result ? fmt(o.result.enteredAt) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <button
        className="btn"
        onClick={() => {
          clearAccessToken();
          router.replace('/staff/login');
        }}
      >
        {t('signOut')}
      </button>
    </main>
  );
}

/** One ordered-queue row with its inline "Enter result" form. */
function QueueRow({
  order,
  doctorName,
  fmt,
  onEntered,
}: {
  order: LabQueueOrder;
  doctorName: string;
  fmt: (iso: string) => string;
  onEntered: (updated: LabQueueOrder) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const test = order.test;
  const isNumeric = test?.resultType === 'NUMERIC';

  const submit = async () => {
    if (isNumeric) {
      const n = Number(value);
      if (value.trim() === '' || !Number.isFinite(n)) {
        setErr(t('invalidNumber'));
        return;
      }
      setBusy(true);
      setErr(null);
      try {
        onEntered(await enterLabResult(order.id, { valueNumeric: n }));
      } catch (e) {
        setErr(e instanceof ApiError ? e.code ?? String(e.status) : 'error');
      } finally {
        setBusy(false);
      }
    } else {
      if (!value.trim()) return;
      setBusy(true);
      setErr(null);
      try {
        onEntered(await enterLabResult(order.id, { valueText: value.trim() }));
      } catch (e) {
        setErr(e instanceof ApiError ? e.code ?? String(e.status) : 'error');
      } finally {
        setBusy(false);
      }
    }
  };

  return (
    <tr>
      <td>{order.patientName ?? '—'}</td>
      <td>
        {test ? (
          <>
            {test.nameAr}
            <span className="muted small"> · {test.nameEn}</span>
            {test.unit && <span className="muted small"> · {test.unit}</span>}
          </>
        ) : (
          <span className="muted">{order.labTestId}</span>
        )}
      </td>
      <td style={{ whiteSpace: 'nowrap' }}>{fmt(order.createdAt)}</td>
      <td>{doctorName}</td>
      <td>
        <div style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ width: 160, padding: '4px 8px', fontSize: 13 }}
            type={isNumeric ? 'number' : 'text'}
            inputMode={isNumeric ? 'decimal' : undefined}
            step={isNumeric ? 'any' : undefined}
            aria-label={isNumeric ? t('numericValue') : t('textValue')}
            placeholder={isNumeric ? t('numericValue') : t('textValue')}
            value={value}
            onChange={(ev) => {
              setValue(ev.target.value);
              setErr(null);
            }}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter') submit();
            }}
          />
          {isNumeric && test?.unit && <span className="muted small">{test.unit}</span>}
          <button className="btn btn-primary" style={{ padding: '2px 10px', fontSize: 13 }} disabled={busy} onClick={submit}>
            {t('enterResult')}
          </button>
        </div>
        {err && (
          <p className="text-danger small" role="alert" style={{ margin: 'var(--space-1) 0 0' }}>
            {t('errorOccurred')} ({err})
          </p>
        )}
      </td>
    </tr>
  );
}
