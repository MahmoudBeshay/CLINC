'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, ApiError, clearAccessToken, getAccessToken, StaffMe } from '@/lib/api';
import {
  branches,
  BranchOption,
  ByDoctorRow,
  downloadReportCsv,
  InvoiceStatus,
  LabRow,
  reportByDoctor,
  reportLab,
  reportRevenue,
  reportUnpaid,
  ReportQuery,
  RevenueRow,
  UnpaidRow,
} from '@/lib/staff-api';
import type { MessageKey } from '@/lib/i18n';

/**
 * Staff reports (Phase 3, Task 13). GET /reports/{revenue,by-doctor,unpaid,lab}
 * — SA/BA only (R10; the API guard is the real boundary, this is UX gating).
 * One shared Cairo-calendar-day range (from/to, YYYY-MM-DD) drives all four
 * sections, fetched independently so each can show loading/error/empty on its
 * own. Branch select is SA-only: BA scope is enforced server-side.
 * CSV download is a bearer-authenticated fetch -> blob (the token can never
 * be a query param, so no plain <a href>).
 */

const REPORT_ROLES = ['SUPER_ADMIN', 'BRANCH_ADMIN'];

const STATUS_LABEL: Record<InvoiceStatus, MessageKey> = {
  OPEN: 'open',
  PARTIALLY_PAID: 'partiallyPaid',
  PAID: 'paid',
  VOID: 'voided',
};

const STATUS_BADGE: Record<InvoiceStatus, string> = {
  OPEN: 'badge-warn',
  PARTIALLY_PAID: 'badge-warn',
  PAID: 'badge-ok',
  VOID: 'badge-bad',
};

type SectionState<T> = { status: 'loading' | 'error' | 'ready'; rows: T[] };

/** Cairo (Africa/Cairo = fixed UTC+3, no DST) calendar day key of a JS date. */
function cairoDayKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** One report card: title + CSV button, then loading / error / hint / empty / table. */
function SectionShell({
  title,
  state,
  hint,
  csv,
  table,
}: {
  title: string;
  state: SectionState<unknown>;
  hint: string | null;
  csv: React.ReactNode;
  table: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section className="card">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 'var(--space-3)',
          gap: 'var(--space-3)',
        }}
      >
        <h3 className="card-title" style={{ margin: 0 }}>
          {title}
        </h3>
        {csv}
      </div>
      {hint !== null ? (
        <p className="muted small">{hint}</p>
      ) : state.status === 'loading' ? (
        <p className="muted">{t('loading')}</p>
      ) : state.status === 'error' ? (
        <p className="text-danger small" role="alert">
          {t('errorOccurred')}
        </p>
      ) : state.rows.length === 0 ? (
        <p className="muted small">{t('noData')}</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>{table}</div>
      )}
    </section>
  );
}

/** Download CSV button: bearer fetch + blob, per-section error flag. */
function CsvButton({
  path,
  q,
  fallbackName,
  disabled,
}: {
  path: string;
  q: ReportQuery | null;
  fallbackName: string;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button
        className="btn"
        style={{ padding: '2px 10px' }}
        disabled={disabled || busy}
        onClick={async () => {
          if (!q) return;
          setBusy(true);
          try {
            await downloadReportCsv(path, q, fallbackName);
            setFailed(false);
          } catch {
            setFailed(true);
          } finally {
            setBusy(false);
          }
        }}
      >
        {t('exportCsv')}
      </button>
      {failed && (
        <span className="text-danger small" role="alert">
          {t('errorOccurred')}
        </span>
      )}
    </>
  );
}

export default function ReportsPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [loadError, setLoadError] = useState<'forbidden' | 'error' | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [branch, setBranch] = useState('');
  const [branchOptions, setBranchOptions] = useState<BranchOption[]>([]);

  const [revenue, setRevenue] = useState<SectionState<RevenueRow>>({ status: 'loading', rows: [] });
  const [byDoctor, setByDoctor] = useState<SectionState<ByDoctorRow>>({ status: 'loading', rows: [] });
  const [unpaid, setUnpaid] = useState<SectionState<UnpaidRow>>({ status: 'loading', rows: [] });
  const [lab, setLab] = useState<SectionState<LabRow>>({ status: 'loading', rows: [] });

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const meRes = await apiFetch<StaffMe>('/auth/staff/me');
        if (cancelled) return;
        setMe(meRes);
        // Default range: the last 30 Cairo calendar days.
        setFrom(cairoDayKey(new Date(Date.now() - 29 * 86_400_000)));
        setTo(cairoDayKey(new Date()));
        // Branch select is SA-only (BA scope is server-side).
        if (meRes.role === 'SUPER_ADMIN') {
          setBranchOptions(await branches());
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 403) setLoadError('forbidden');
        else setLoadError('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const roleAllowed = me !== null && REPORT_ROLES.includes(me.role);
  const hint = !roleAllowed
    ? null
    : from === '' || to === ''
      ? t('fillDates')
      : from > to
        ? t('invalidRange')
        : null;
  const q: ReportQuery | null =
    hint === null ? (branch !== '' ? { from, to, branch } : { from, to }) : null;

  useEffect(() => {
    if (!roleAllowed || from === '' || to === '' || from > to) return;
    const query: ReportQuery = branch !== '' ? { from, to, branch } : { from, to };
    let cancelled = false;
    const run = async <T,>(setter: (s: SectionState<T>) => void, fetcher: () => Promise<T[]>) => {
      try {
        const rows = await fetcher();
        if (!cancelled) setter({ status: 'ready', rows });
      } catch {
        if (!cancelled) setter({ status: 'error', rows: [] });
      }
    };
    void run(setRevenue, () => reportRevenue(query));
    void run(setByDoctor, () => reportByDoctor(query));
    void run(setUnpaid, () => reportUnpaid(query));
    void run(setLab, () => reportLab(query));
    return () => {
      cancelled = true;
    };
  }, [roleAllowed, from, to, branch]);

  const fmt = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  if (loadError) {
    const msg = loadError === 'forbidden' ? t('accessDenied') : t('errorOccurred');
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('reports')}</h2>
          <p className="text-danger small" role="alert">
            {msg}
          </p>
          <div style={{ marginTop: 'var(--space-4)' }}>
            <Link className="btn" href="/staff">
              {t('backToDashboard')}
            </Link>
          </div>
        </section>
      </main>
    );
  }

  if (!me) {
    return (
      <main className="page">
        <p className="muted">{t('loading')}</p>
      </main>
    );
  }

  return (
    <main className="page page-wide">
      <h2 className="card-title" style={{ marginTop: 0 }}>
        {t('reports')}
      </h2>

      <section className="card">
        <div
          style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}
        >
          <label>
            <span className="muted small">{t('from')}</span>
            <input
              className="input"
              style={{ display: 'block', width: 'auto' }}
              type="date"
              value={from}
              max={to === '' ? undefined : to}
              onChange={(ev) => setFrom(ev.target.value)}
            />
          </label>
          <label>
            <span className="muted small">{t('to')}</span>
            <input
              className="input"
              style={{ display: 'block', width: 'auto' }}
              type="date"
              value={to}
              min={from === '' ? undefined : from}
              onChange={(ev) => setTo(ev.target.value)}
            />
          </label>
          {me.role === 'SUPER_ADMIN' && (
            <label>
              <span className="muted small">{t('branch')}</span>
              <select
                className="input"
                style={{ display: 'block', width: 'auto' }}
                value={branch}
                onChange={(ev) => setBranch(ev.target.value)}
              >
                <option value="">{t('allBranches')}</option>
                {branchOptions.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </section>

      <SectionShell
        title={t('revenue')}
        state={revenue}
        hint={hint}
        csv={
          <CsvButton path="/reports/revenue" q={q} fallbackName="revenue.csv" disabled={q === null || revenue.status === 'loading'} />
        }
        table={
          <table className="table">
            <thead>
              <tr>
                <th>{t('date')}</th>
                <th>{t('net')}</th>
              </tr>
            </thead>
            <tbody>
              {revenue.rows.map((r) => (
                <tr key={r.date}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span dir="ltr">{r.date}</span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }} dir="ltr">
                    {r.netEgp} {t('egp')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        }
      />

      <SectionShell
        title={t('byDoctor')}
        state={byDoctor}
        hint={hint}
        csv={
          <CsvButton path="/reports/by-doctor" q={q} fallbackName="by-doctor.csv" disabled={q === null || byDoctor.status === 'loading'} />
        }
        table={
          <table className="table">
            <thead>
              <tr>
                <th>{t('doctor')}</th>
                <th>{t('net')}</th>
              </tr>
            </thead>
            <tbody>
              {byDoctor.rows.map((r) => (
                <tr key={r.doctorId}>
                  <td>{r.doctorName}</td>
                  <td style={{ whiteSpace: 'nowrap' }} dir="ltr">
                    {r.netEgp} {t('egp')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        }
      />

      <SectionShell
        title={t('unpaid')}
        state={unpaid}
        hint={hint}
        csv={
          <CsvButton path="/reports/unpaid" q={q} fallbackName="unpaid.csv" disabled={q === null || unpaid.status === 'loading'} />
        }
        table={
          <table className="table">
            <thead>
              <tr>
                <th>{t('invoiceNumber')}</th>
                <th>{t('patient')}</th>
                <th>{t('status')}</th>
                <th>{t('total')}</th>
                <th>{t('paid')}</th>
                <th>{t('balance')}</th>
                <th>{t('date')}</th>
              </tr>
            </thead>
            <tbody>
              {unpaid.rows.map((r) => (
                <tr key={r.invoiceId}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span dir="ltr">{r.invoiceId.slice(0, 8)}</span>
                  </td>
                  <td>{r.patientNameAr}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[r.status]}`}>
                      {t(STATUS_LABEL[r.status])}
                    </span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }} dir="ltr">
                    {r.total} {t('egp')}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }} dir="ltr">
                    {r.paid}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }} dir="ltr">
                    {r.balance}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>{fmt(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        }
      />

      <SectionShell
        title={t('labRevenue')}
        state={lab}
        hint={hint}
        csv={
          <CsvButton path="/reports/lab" q={q} fallbackName="lab.csv" disabled={q === null || lab.status === 'loading'} />
        }
        table={
          <table className="table">
            <thead>
              <tr>
                <th>{t('invoiceNumber')}</th>
                <th>{t('patient')}</th>
                <th>{t('description')}</th>
                <th>{t('amount')}</th>
                <th>{t('status')}</th>
                <th>{t('issuedAt')}</th>
              </tr>
            </thead>
            <tbody>
              {lab.rows.map((r, i) => (
                <tr key={`${r.invoiceId}-${i}`}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span dir="ltr">{r.invoiceId.slice(0, 8)}</span>
                  </td>
                  <td>{r.patientNameAr}</td>
                  <td>{r.item}</td>
                  <td style={{ whiteSpace: 'nowrap' }} dir="ltr">
                    {r.amount} {t('egp')}
                  </td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[r.invoiceStatus]}`}>
                      {t(STATUS_LABEL[r.invoiceStatus])}
                    </span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {r.issuedAt !== null ? fmt(r.issuedAt) : t('none')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        }
      />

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
