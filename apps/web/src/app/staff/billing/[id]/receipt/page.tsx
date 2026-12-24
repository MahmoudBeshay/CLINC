'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { dirFor, Locale, MessageKey, translate } from '@/lib/i18n';
import { ApiError, getAccessToken } from '@/lib/api';
import { branches, getInvoice, InvoiceDetail, InvoiceItemType } from '@/lib/staff-api';
import styles from './receipt.module.css';

const STATUS_LABEL: Record<string, MessageKey> = {
  OPEN: 'open',
  PARTIALLY_PAID: 'partiallyPaid',
  PAID: 'paid',
  VOID: 'voided',
};

const ITEM_TYPE_LABEL: Record<InvoiceItemType, MessageKey> = {
  CONSULTATION: 'consultation',
  LAB: 'kindLab',
  OTHER: 'other',
};

const METHOD_LABEL: Record<string, MessageKey> = {
  CASH: 'cash',
  CARD: 'card',
  FAWRY_CODE: 'fawry',
  OTHER: 'other',
};

/**
 * Receipt print sheet (Phase 3, Task 12, R1 — browser print, no PDF).
 * The client fetches GET /invoices/{id} and renders: clinic name (branch
 * from the /branches catalog, falling back to the app title), patient
 * AR name + phone, item table, subtotal/discount/tax/total, the payments
 * list (refunds are negative rows) and a status line. AR renders dir=rtl
 * with the Arabic dictionary — the sheet's own dir/lang, independent of
 * the session locale (the Print button passes ?lang=<current locale>).
 * Auto-opens the print dialog once ready (same as the rx sheet).
 */
function ReceiptPage() {
  const { locale: sessionLocale } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { id: invoiceId } = useParams<{ id: string }>();

  // ?lang=ar|en wins; fall back to the session locale.
  const langParam = searchParams.get('lang');
  const lang: Locale = langParam === 'en' || langParam === 'ar' ? langParam : sessionLocale;
  const t = useCallback((key: MessageKey) => translate(lang, key), [lang]);

  const [state, setState] = useState<'loading' | 'forbidden' | 'notFound' | 'error' | 'ready'>('loading');
  const [invoice, setInvoice] = useState<InvoiceDetail | null>(null);
  const [branchName, setBranchName] = useState<string | null>(null);
  const printed = useRef(false);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const inv = await getInvoice(invoiceId);
        setInvoice(inv);
        // Clinic name: the invoice's branch from the public catalog
        // (best-effort — a lookup failure falls back to the app title).
        branches()
          .then((bs) => setBranchName(bs.find((b) => b.id === inv.branchId)?.name ?? null))
          .catch(() => setBranchName(null));
        setState('ready');
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) setState('forbidden');
        else if (err instanceof ApiError && err.status === 404) setState('notFound');
        else setState('error');
      }
    })();
  }, [router, invoiceId]);

  // Auto-print once, only when there is something to print.
  useEffect(() => {
    if (state === 'ready' && invoice && !printed.current) {
      printed.current = true;
      window.print();
    }
  }, [state, invoice]);

  const fmtDate = (iso: string) =>
    new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  if (state !== 'ready' || !invoice) {
    const msg =
      state === 'forbidden'
        ? t('accessDenied')
        : state === 'notFound'
          ? t('invoiceNotFound')
          : state === 'error'
            ? t('errorOccurred')
            : t('loading');
    return (
      <div className={styles.status} dir={dirFor(lang)} lang={lang}>
        <p className="muted">{msg}</p>
        <Link className="btn" href={`/staff/billing/${invoiceId}`}>
          {t('invoice')}
        </Link>
      </div>
    );
  }

  const patientName = invoice.patient.fullNameAr; // the API detail carries the AR name only

  return (
    <div className={styles.shell}>
      {/* Same global print rule as the rx sheet: hide the staff layout
          chrome (<header>, <nav>) that this page cannot add a class to. */}
      <style
        dangerouslySetInnerHTML={{
          __html: `@media print { body { background: #fff !important; } body > div > header, body > div > nav { display: none !important; } }`,
        }}
      />
      <div className={styles.noPrint}>
        <Link className="btn" href={`/staff/billing/${invoice.id}`}>
          {t('invoice')}
        </Link>
      </div>

      <div className={styles.sheet} dir={dirFor(lang)} lang={lang}>
        {/* Plain divs, NOT <header>/<nav>: the print rule hides those tags. */}
        <div className={styles.header}>
          <div>
            <div className={styles.clinicName}>{branchName ?? t('appTitle')}</div>
            <div className={styles.sheetTitle}>{t('receipt')}</div>
          </div>
          <div className={styles.date}>
            {t('date')}: {fmtDate(invoice.issuedAt ?? invoice.createdAt)}
          </div>
        </div>

        <section className={styles.meta}>
          <div>
            <span className={styles.metaLabel}>{t('patient')}: </span>
            <strong>{patientName}</strong>
          </div>
          <div>
            <span className={styles.metaLabel}>{t('phone')}: </span>
            {/* Phone numbers stay LTR inside RTL. */}
            <span dir="ltr">{invoice.patient.mobile}</span>
          </div>
          <div>
            <span className={styles.metaLabel}>{t('invoiceNumber')}: </span>
            <span dir="ltr">{invoice.id.slice(0, 8)}</span>
          </div>
          <div>
            <span className={styles.metaLabel}>{t('status')}: </span>
            {t(STATUS_LABEL[invoice.status] ?? 'open')}
          </div>
        </section>

        <table className={styles.table}>
          <thead>
            <tr>
              <th>{t('description')}</th>
              <th className={styles.money}>{t('qty')}</th>
              <th className={styles.money}>{t('unitPrice')}</th>
              <th className={styles.money}>{t('discount')}</th>
            </tr>
          </thead>
          <tbody>
            {invoice.items.map((item) => (
              <tr key={item.id}>
                <td>
                  {item.description}
                  <span className="muted"> · {t(ITEM_TYPE_LABEL[item.itemType])}</span>
                </td>
                <td className={styles.money}>{item.qty}</td>
                <td className={styles.money}>{item.unitPrice}</td>
                <td className={styles.money}>{item.discount}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <dl className={styles.totals}>
          <div className={styles.totalRow}>
            <dt>{t('subtotal')}</dt>
            <dd>{invoice.subtotal}</dd>
          </div>
          <div className={styles.totalRow}>
            <dt>{t('discount')}</dt>
            <dd>{invoice.discount}</dd>
          </div>
          <div className={styles.totalRow}>
            <dt>{t('tax')}</dt>
            <dd>{invoice.taxRate}%</dd>
          </div>
          <div className={`${styles.totalRow} ${styles.grandRow}`}>
            <dt>{t('total')}</dt>
            <dd>
              {invoice.total} {invoice.currency}
            </dd>
          </div>
          <div className={styles.totalRow}>
            <dt>{t('paid')}</dt>
            <dd>{invoice.paid}</dd>
          </div>
          <div className={styles.totalRow}>
            <dt>{t('balance')}</dt>
            <dd>{invoice.balance}</dd>
          </div>
        </dl>

        <section className={styles.payments}>
          <div className={styles.paymentsTitle}>{t('payments')} ({invoice.payments.length})</div>
          {invoice.payments.length === 0 ? (
            <p className={styles.noPayments}>{t('noPayments')}</p>
          ) : (
            <ul>
              {invoice.payments.map((p) => (
                <li key={p.id} className={styles.paymentRow}>
                  <span className={styles.paymentDate}>{fmtDate(p.createdAt)}</span>
                  <span>{t(METHOD_LABEL[p.method] ?? 'other')}</span>
                  {p.reference && <span className="muted">{p.reference}</span>}
                  <span className={styles.paymentAmount}>{p.amount}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className={styles.statusRow}>
          {t('status')}: {t(STATUS_LABEL[invoice.status] ?? 'open')} · {t('balance')}: {invoice.balance}{' '}
          {invoice.currency}
        </div>
      </div>
    </div>
  );
}

export default function ReceiptPageView() {
  // useSearchParams needs a Suspense boundary (Next 15 static rendering).
  return (
    <Suspense fallback={<main className="page"><p className="muted">…</p></main>}>
      <ReceiptPage />
    </Suspense>
  );
}
