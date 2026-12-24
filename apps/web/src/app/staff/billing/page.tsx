'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, ApiError, clearAccessToken, getAccessToken, StaffMe } from '@/lib/api';
import { InvoiceListItem, InvoiceStatus, listInvoices } from '@/lib/staff-api';
import type { MessageKey } from '@/lib/i18n';

/** Status badge + label per row (labels are i18n keys). */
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

const STATUS_OPTIONS: InvoiceStatus[] = ['OPEN', 'PARTIALLY_PAID', 'PAID', 'VOID'];

/**
 * Invoices list (Phase 3, Task 12). GET /invoices (branch-scoped server-side;
 * status filter is a query param) — the API has NO patient search param, so
 * the search box filters the fetched page client-side (name or phone
 * substring). Row action opens the invoice detail; the receipt sheet is one
 * level deeper (detail → print).
 */
export default function BillingListPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [items, setItems] = useState<InvoiceListItem[] | null>(null);
  const [loadError, setLoadError] = useState<'forbidden' | 'error' | null>(null);
  const [statusFilter, setStatusFilter] = useState<'' | InvoiceStatus>('');
  const [query, setQuery] = useState('');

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
        const { items } = await listInvoices(statusFilter || undefined);
        if (cancelled) return;
        setItems(items);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 403) setLoadError('forbidden');
        else setLoadError('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router, statusFilter]);

  // Client-side patient search over the fetched page (API has no search param).
  const visible = useMemo(() => {
    if (!items) return [];
    const needle = query.trim().toLowerCase();
    if (needle === '') return items;
    return items.filter(
      (inv) =>
        inv.patient.fullNameAr.toLowerCase().includes(needle) ||
        inv.patient.mobile.includes(needle)
    );
  }, [items, query]);

  const fmt = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  if (!me) return <main className="page"><p className="muted">{t('loading')}</p></main>;

  if (loadError) {
    const msg = loadError === 'forbidden' ? t('accessDenied') : t('errorOccurred');
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('invoices')}</h2>
          <p className="text-danger small" role="alert">{msg}</p>
          <div style={{ marginTop: 'var(--space-4)' }}>
            <Link className="btn" href="/staff">{t('backToDashboard')}</Link>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="page page-wide">
      <h2 className="card-title" style={{ marginTop: 0 }}>{t('invoices')}</h2>

      <section className="card">
        <div style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap', marginBottom: 'var(--space-4)' }}>
          <select
            className="input"
            style={{ width: 'auto' }}
            aria-label={t('status')}
            value={statusFilter}
            onChange={(ev) => setStatusFilter(ev.target.value as '' | InvoiceStatus)}
          >
            <option value="">{t('allStatuses')}</option>
            {STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {t(STATUS_LABEL[s])}
              </option>
            ))}
          </select>
          <input
            className="input"
            style={{ flex: 1, minWidth: 200 }}
            aria-label={t('searchInvoices')}
            placeholder={t('searchInvoices')}
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
          />
        </div>

        {!items ? (
          <p className="muted">{t('loading')}</p>
        ) : visible.length === 0 ? (
          <p className="muted small">{t('noInvoices')}</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('invoiceNumber')}</th>
                  <th>{t('patient')}</th>
                  <th>{t('date')}</th>
                  <th>{t('total')}</th>
                  <th>{t('paid')}</th>
                  <th>{t('balance')}</th>
                  <th>{t('status')}</th>
                  <th>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((inv) => (
                  <tr key={inv.id}>
                    {/* No human invoice number in the API — the short id is the identifier. */}
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span dir="ltr">{inv.id.slice(0, 8)}</span>
                    </td>
                    <td>
                      {inv.patient.fullNameAr}
                      <div className="muted small">
                        <span dir="ltr">{inv.patient.mobile}</span>
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{fmt(inv.createdAt)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{inv.total} {inv.currency}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{inv.paid}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{inv.balance}</td>
                    <td>
                      <span className={`badge ${STATUS_BADGE[inv.status]}`}>{t(STATUS_LABEL[inv.status])}</span>
                    </td>
                    <td>
                      <Link
                        className="btn"
                        style={{ padding: '2px 10px' }}
                        href={`/staff/billing/${inv.id}`}
                      >
                        {t('invoice')}
                      </Link>
                    </td>
                  </tr>
                ))}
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
