'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, ApiError, clearAccessToken, getAccessToken, StaffMe } from '@/lib/api';
import {
  branches,
  getInvoice,
  InvoiceDetail,
  InvoiceItemType,
  PaymentMethodValue,
  recordPayment,
  refundInvoice,
  updateInvoice,
  voidInvoice,
} from '@/lib/staff-api';
import type { MessageKey } from '@/lib/i18n';

/** All money math in integer cents — wire values are 2-dp strings. */
function toCents(value: string | number): number {
  return Math.round(Number(value) * 100);
}

function fmtMoney(cents: number): string {
  return (cents / 100).toFixed(2);
}

const METHOD_LABEL: Record<string, MessageKey> = {
  CASH: 'cash',
  CARD: 'card',
  FAWRY_CODE: 'fawry',
  OTHER: 'other',
};

const ITEM_TYPE_LABEL: Record<InvoiceItemType, MessageKey> = {
  CONSULTATION: 'consultation',
  LAB: 'kindLab',
  OTHER: 'other',
};

/**
 * Invoice detail (Phase 3, Task 12): items table, totals (subtotal /
 * discount / tax rate / total / paid / balance), payments history
 * (negative rows are refunds), and the actions of workflow W5:
 * record a payment (live remaining-balance preview; fresh Idempotency-Key
 * per attempt), edit the invoice-level discount while OPEN (PATCH),
 * void (SA/BA only — hidden for REC, reason prompt, auto-refund on the
 * server side) and refund (SA/BA only). Print button → the receipt sheet.
 * Role gating is UX only — the API RBAC is the real boundary.
 */
export default function BillingDetailPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const { id: invoiceId } = useParams<{ id: string }>();

  const [me, setMe] = useState<StaffMe | null>(null);
  const [loadError, setLoadError] = useState<'forbidden' | 'notFound' | 'error' | null>(null);
  const [invoice, setInvoice] = useState<InvoiceDetail | null>(null);
  const [branchName, setBranchName] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  // record payment
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<PaymentMethodValue>('CASH');
  const [payRef, setPayRef] = useState('');
  const [payBusy, setPayBusy] = useState(false);
  const [payErr, setPayErr] = useState<string | null>(null);
  // edit discount (OPEN only)
  const [discDraft, setDiscDraft] = useState('');
  const [discBusy, setDiscBusy] = useState(false);
  const [discErr, setDiscErr] = useState<string | null>(null);
  // void + refund (SA/BA only)
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidErr, setVoidErr] = useState<string | null>(null);
  const [refAmount, setRefAmount] = useState('');
  const [refReference, setRefReference] = useState('');
  const [refBusy, setRefBusy] = useState(false);
  const [refErr, setRefErr] = useState<string | null>(null);

  const canManage = me?.role === 'SUPER_ADMIN' || me?.role === 'BRANCH_ADMIN';
  const status = invoice?.status;
  const canPay = status === 'OPEN' || status === 'PARTIALLY_PAID';
  const canEdit = status === 'OPEN';
  const canVoid = canManage && canPay;
  const canRefund = canManage && status !== 'VOID' && (invoice ? toCents(invoice.paid) > 0 : false);

  /** Invoice-LEVEL discount = stored combined discount − item-level discounts. */
  const invoiceLevelDiscount = useCallback((inv: InvoiceDetail): string => {
    const itemDiscountC = inv.items.reduce((acc, i) => acc + toCents(i.discount), 0);
    return fmtMoney(toCents(inv.discount) - itemDiscountC);
  }, []);

  const reload = useCallback(
    async (id: string) => {
      setInvoice(await getInvoice(id));
    },
    []
  );

  // Initial load: session + invoice (+ best-effort branch name from catalog).
  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const meRes = await apiFetch<StaffMe>('/auth/staff/me');
        setMe(meRes);
        const inv = await getInvoice(invoiceId);
        setInvoice(inv);
        setPayAmount(inv.balance);
        setDiscDraft(invoiceLevelDiscount(inv));
        branches()
          .then((bs) => setBranchName(bs.find((b) => b.id === inv.branchId)?.name ?? null))
          .catch(() => setBranchName(null));
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) setLoadError('forbidden');
        else if (err instanceof ApiError && err.status === 404) setLoadError('notFound');
        else setLoadError('error');
      }
    })();
  }, [router, invoiceId, invoiceLevelDiscount]);

  const fmt = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  const errCode = (err: unknown) => (err instanceof ApiError ? err.code ?? String(err.status) : 'error');

  // Live remaining-balance preview for the payment being entered.
  const balanceC = invoice ? toCents(invoice.balance) : 0;
  const payNum = Number(payAmount);
  const payPreviewC =
    payAmount.trim() !== '' && Number.isFinite(payNum) && payNum > 0 ? balanceC - toCents(payNum) : null;

  // ---------- actions ----------

  const submitPayment = async () => {
    if (!invoice) return;
    if (!Number.isFinite(payNum) || payNum <= 0) {
      setPayErr(t('invalidNumber'));
      return;
    }
    setPayBusy(true);
    setPayErr(null);
    setFlash(null);
    try {
      await recordPayment(
        invoice.id,
        {
          amount: payNum,
          method: payMethod,
          ...(payRef.trim() ? { reference: payRef.trim() } : {}),
        },
        crypto.randomUUID()
      );
      // Refetch: the response is the row only; status/balance may have changed.
      await reload(invoice.id);
      setPayRef('');
      setFlash(t('paymentRecorded'));
    } catch (err) {
      setPayErr(errCode(err));
    } finally {
      setPayBusy(false);
    }
  };

  const saveDiscount = async () => {
    if (!invoice) return;
    const n = Number(discDraft);
    if (!Number.isFinite(n) || n < 0) {
      setDiscErr(t('invalidNumber'));
      return;
    }
    setDiscBusy(true);
    setDiscErr(null);
    setFlash(null);
    try {
      const updated = await updateInvoice(invoice.id, { discount: n });
      setInvoice(updated);
      setDiscDraft(invoiceLevelDiscount(updated));
      setFlash(t('saved'));
    } catch (err) {
      setDiscErr(errCode(err));
    } finally {
      setDiscBusy(false);
    }
  };

  const submitVoid = async () => {
    if (!invoice) return;
    const reason = window.prompt(t('voidReason'));
    if (reason == null) return; // cancelled
    if (!reason.trim()) {
      setVoidErr(t('voidReason'));
      return;
    }
    if (!window.confirm(t('confirmVoid'))) return;
    setVoidBusy(true);
    setVoidErr(null);
    setFlash(null);
    try {
      setInvoice(await voidInvoice(invoice.id, reason.trim()));
      setFlash(t('invoiceVoided'));
    } catch (err) {
      setVoidErr(errCode(err));
    } finally {
      setVoidBusy(false);
    }
  };

  const submitRefund = async () => {
    if (!invoice) return;
    const n = Number(refAmount);
    if (!Number.isFinite(n) || n <= 0) {
      setRefErr(t('invalidNumber'));
      return;
    }
    setRefBusy(true);
    setRefErr(null);
    setFlash(null);
    try {
      await refundInvoice(invoice.id, {
        amount: n,
        ...(refReference.trim() ? { reference: refReference.trim() } : {}),
      });
      // Refund flips the status (net can fall back to OPEN) — refetch.
      await reload(invoice.id);
      setRefAmount('');
      setRefReference('');
      setFlash(t('refundRecorded'));
    } catch (err) {
      setRefErr(errCode(err));
    } finally {
      setRefBusy(false);
    }
  };

  // ---------- render ----------

  if (!me) return <main className="page"><p className="muted">{t('loading')}</p></main>;

  if (loadError) {
    const msg =
      loadError === 'forbidden'
        ? t('accessDenied')
        : loadError === 'notFound'
          ? t('invoiceNotFound')
          : t('errorOccurred');
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('invoice')}</h2>
          <p className="text-danger small" role="alert">{msg}</p>
          <div style={{ marginTop: 'var(--space-4)' }}>
            <Link className="btn" href="/staff/billing">{t('invoices')}</Link>
          </div>
        </section>
      </main>
    );
  }

  if (!invoice) {
    return <main className="page"><p className="muted">{t('loading')}</p></main>;
  }

  const statusLabel: MessageKey =
    invoice.status === 'OPEN'
      ? 'open'
      : invoice.status === 'PARTIALLY_PAID'
        ? 'partiallyPaid'
        : invoice.status === 'PAID'
          ? 'paid'
          : 'voided';
  const statusBadge =
    invoice.status === 'PAID' ? 'badge-ok' : invoice.status === 'VOID' ? 'badge-bad' : 'badge-warn';

  return (
    <main className="page page-wide">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--space-3)',
          flexWrap: 'wrap',
          marginBottom: 'var(--space-5)',
        }}
      >
        <Link className="btn" href="/staff/billing" style={{ padding: '2px 10px' }}>
          {t('invoices')}
        </Link>
        <h2 style={{ margin: 0, fontSize: 18 }}>
          {t('invoice')} <span dir="ltr" className="muted">{invoice.id.slice(0, 8)}</span>
        </h2>
        <span className={`badge ${statusBadge}`}>{t(statusLabel)}</span>
        <span className="muted small">
          {t('date')} {fmt(invoice.issuedAt ?? invoice.createdAt)}
        </span>
        {flash && (
          <span className="badge badge-ok" role="status">
            {flash}
          </span>
        )}
        <span style={{ marginInlineStart: 'auto' }}>
          <Link
            className="btn btn-primary"
            href={`/staff/billing/${invoice.id}/receipt?lang=${locale}`}
          >
            {t('issueReceipt')}
          </Link>
        </span>
      </div>

      {invoice.status === 'VOID' && invoice.voidReason && (
        <section className="card">
          <p className="small">
            <span className="badge badge-bad" style={{ marginInlineEnd: 'var(--space-2)' }}>
              {t('voided')}
            </span>
            {t('voidReason')}: {invoice.voidReason}
          </p>
        </section>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 'var(--space-6)' }}>
        {/* ---------------- LEFT: patient + money ---------------- */}
        <div style={{ display: 'grid', gap: 'var(--space-6)', alignContent: 'start' }}>
          <section className="card">
            <h3 className="card-title">{t('patient')}</h3>
            <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
              <div>
                <span style={{ fontWeight: 700 }}>{invoice.patient.fullNameAr}</span>
                <div className="muted small">
                  <span dir="ltr">{invoice.patient.mobile}</span>
                </div>
              </div>
              {branchName && (
                <div className="small">
                  {t('branch')}: <span className="muted">{branchName}</span>
                </div>
              )}
            </div>
          </section>

          <section className="card">
            <h3 className="card-title">{t('total')}</h3>
            <dl style={{ display: 'grid', gap: 'var(--space-2)', margin: 0, fontSize: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <dt className="muted">{t('subtotal')}</dt>
                <dd>{invoice.subtotal}</dd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <dt className="muted">{t('discount')}</dt>
                <dd>{invoice.discount}</dd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <dt className="muted">{t('tax')}</dt>
                <dd>{invoice.taxRate}%</dd>
              </div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  borderTop: '2px solid var(--color-text)',
                  paddingTop: 'var(--space-2)',
                  fontWeight: 700,
                }}
              >
                <dt>{t('total')}</dt>
                <dd>
                  {invoice.total} {invoice.currency}
                </dd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <dt className="muted">{t('paid')}</dt>
                <dd>{invoice.paid}</dd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
                <dt>{t('balance')}</dt>
                <dd>{invoice.balance}</dd>
              </div>
            </dl>
          </section>
        </div>

        {/* ---------------- RIGHT: items, payments, actions ---------------- */}
        <div style={{ display: 'grid', gap: 'var(--space-6)', alignContent: 'start' }}>
          <section className="card">
            <h3 className="card-title">{t('items')}</h3>
            {invoice.items.length === 0 ? (
              <p className="muted small">{t('none')}</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t('description')}</th>
                      <th>{t('qty')}</th>
                      <th>{t('unitPrice')}</th>
                      <th>{t('discount')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoice.items.map((item) => (
                      <tr key={item.id}>
                        <td>
                          {item.description}
                          <div className="muted small">{t(ITEM_TYPE_LABEL[item.itemType])}</div>
                        </td>
                        <td>{item.qty}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{item.unitPrice}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{item.discount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card">
            <h3 className="card-title">{t('payments')}</h3>
            {invoice.payments.length === 0 ? (
              <p className="muted small" style={{ marginBottom: 'var(--space-3)' }}>
                {t('noPayments')}
              </p>
            ) : (
              <div style={{ overflowX: 'auto', marginBottom: 'var(--space-3)' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t('date')}</th>
                      <th>{t('method')}</th>
                      <th>{t('amount')}</th>
                      <th>{t('reference')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoice.payments.map((p) => (
                      <tr key={p.id}>
                        <td style={{ whiteSpace: 'nowrap' }}>{fmt(p.createdAt)}</td>
                        <td>{t(METHOD_LABEL[p.method] ?? 'other')}</td>
                        {/* Refunds are negative rows (void auto-refund, /refund). */}
                        <td
                          style={{ whiteSpace: 'nowrap', color: p.amount.startsWith('-') ? 'var(--color-danger)' : undefined }}
                        >
                          {p.amount}
                        </td>
                        <td className="muted small">{p.reference ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {canPay && (
              <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 'var(--space-2)' }}>
                  <div>
                    <label className="label" htmlFor="pay-amount">
                      {t('amount')}
                    </label>
                    <input
                      id="pay-amount"
                      className="input"
                      type="number"
                      inputMode="decimal"
                      min={0.01}
                      step={0.01}
                      value={payAmount}
                      onChange={(ev) => {
                        setPayAmount(ev.target.value);
                        setPayErr(null);
                      }}
                    />
                  </div>
                  <div>
                    <label className="label" htmlFor="pay-method">
                      {t('method')}
                    </label>
                    <select
                      id="pay-method"
                      className="input"
                      value={payMethod}
                      onChange={(ev) => setPayMethod(ev.target.value as PaymentMethodValue)}
                    >
                      <option value="CASH">{t('cash')}</option>
                      <option value="CARD">{t('card')}</option>
                      <option value="FAWRY_CODE">{t('fawry')}</option>
                      <option value="OTHER">{t('other')}</option>
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="pay-ref">
                      {t('reference')} ({t('optional')})
                    </label>
                    <input
                      id="pay-ref"
                      className="input"
                      maxLength={100}
                      value={payRef}
                      onChange={(ev) => setPayRef(ev.target.value)}
                    />
                  </div>
                </div>
                {payPreviewC != null && (
                  <p className="small">
                    {t('remainingAfter')}: <strong>{fmtMoney(Math.max(0, payPreviewC))}</strong>
                  </p>
                )}
                <div>
                  <button
                    className="btn btn-primary"
                    disabled={payBusy || payAmount.trim() === ''}
                    onClick={submitPayment}
                  >
                    {t('recordPayment')}
                  </button>
                </div>
                {payErr && (
                  <p className="text-danger small" role="alert">
                    {t('errorOccurred')} ({payErr})
                  </p>
                )}
              </div>
            )}
          </section>

          {canEdit && (
            <section className="card">
              <h3 className="card-title">{t('discount')}</h3>
              <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                <div style={{ maxWidth: 220 }}>
                  <label className="label" htmlFor="inv-discount">
                    {t('discount')}
                  </label>
                  <input
                    id="inv-discount"
                    className="input"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step={0.01}
                    value={discDraft}
                    onChange={(ev) => {
                      setDiscDraft(ev.target.value);
                      setDiscErr(null);
                    }}
                  />
                </div>
                <div>
                  <button className="btn btn-primary" disabled={discBusy} onClick={saveDiscount}>
                    {t('save')}
                  </button>
                </div>
                {discErr && (
                  <p className="text-danger small" role="alert">
                    {t('errorOccurred')} ({discErr})
                  </p>
                )}
              </div>
            </section>
          )}

          {canManage && (canVoid || canRefund) && (
            <section className="card">
              <h3 className="card-title">{t('actions')}</h3>
              <div style={{ display: 'grid', gap: 'var(--space-3)' }}>
                {canVoid && (
                  <div>
                    <button
                      className="btn"
                      style={{ color: 'var(--color-danger)' }}
                      disabled={voidBusy}
                      onClick={submitVoid}
                    >
                      {t('void')}
                    </button>
                    {voidErr && (
                      <p className="text-danger small" role="alert">
                        {t('errorOccurred')} ({voidErr})
                      </p>
                    )}
                  </div>
                )}
                {canRefund && (
                  <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-2)' }}>
                      <div>
                        <label className="label" htmlFor="refund-amount">
                          {t('refund')} — {t('amount')}
                        </label>
                        <input
                          id="refund-amount"
                          className="input"
                          type="number"
                          inputMode="decimal"
                          min={0.01}
                          step={0.01}
                          value={refAmount}
                          onChange={(ev) => {
                            setRefAmount(ev.target.value);
                            setRefErr(null);
                          }}
                        />
                      </div>
                      <div>
                        <label className="label" htmlFor="refund-ref">
                          {t('reference')} ({t('optional')})
                        </label>
                        <input
                          id="refund-ref"
                          className="input"
                          maxLength={100}
                          value={refReference}
                          onChange={(ev) => setRefReference(ev.target.value)}
                        />
                      </div>
                    </div>
                    <div>
                      <button
                        className="btn"
                        style={{ color: 'var(--color-danger)' }}
                        disabled={refBusy || refAmount.trim() === ''}
                        onClick={submitRefund}
                      >
                        {t('refund')}
                      </button>
                    </div>
                    {refErr && (
                      <p className="text-danger small" role="alert">
                        {t('errorOccurred')} ({refErr})
                      </p>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      </div>

      <button
        className="btn"
        style={{ marginTop: 'var(--space-5)' }}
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
