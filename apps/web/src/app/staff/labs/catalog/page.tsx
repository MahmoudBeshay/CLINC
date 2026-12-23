'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, ApiError, clearAccessToken, getAccessToken, StaffMe } from '@/lib/api';
import {
  createLabTest,
  LabTest,
  listLabTests,
  updateLabTest,
} from '@/lib/staff-api';

/**
 * Lab catalog (Phase 2, Task 14) — SA/BA only (create/patch are API 403 for
 * every other role; this page refuses to render for non-SA/BA, following the
 * visit screen's client-side denial pattern — the API 403 is the real
 * boundary). GET /lab-tests returns ACTIVE tests only: deactivating a test
 * removes it from this list (and from the orderable set) — re-activation is
 * a server-side PATCH, there is no delete.
 * Table + create form + inline edit (price, names, unit) + deactivate.
 */
export default function LabCatalogPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [rows, setRows] = useState<LabTest[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageErr, setPageErr] = useState<string | null>(null);

  // create form
  const [newAr, setNewAr] = useState('');
  const [newEn, setNewEn] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const [newType, setNewType] = useState<LabTest['resultType']>('NUMERIC');
  const [newUnit, setNewUnit] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  // inline edit (price, names, unit — resultType is fixed here)
  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{ nameAr: string; nameEn: string; price: string; unit: string } | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);

  const errCode = (err: unknown) => (err instanceof ApiError ? err.code ?? String(err.status) : 'error');

  const reload = useCallback(async () => {
    setRows(await listLabTests());
  }, []);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const [meRes, list] = await Promise.all([apiFetch<StaffMe>('/auth/staff/me'), listLabTests()]);
        setMe(meRes);
        setRows(list);
      } catch (err) {
        setLoadError(errCode(err));
      }
    })();
  }, [router]);

  const canManage = me?.role === 'SUPER_ADMIN' || me?.role === 'BRANCH_ADMIN';

  const submitCreate = async () => {
    const price = Number(newPrice);
    if (!newAr.trim() || !newEn.trim() || newPrice.trim() === '' || !Number.isFinite(price) || price < 0) {
      setCreateErr(t('invalidNumber'));
      return;
    }
    setCreateBusy(true);
    setCreateErr(null);
    setNotice(null);
    try {
      const created = await createLabTest({
        nameAr: newAr.trim(),
        nameEn: newEn.trim(),
        price,
        resultType: newType,
        ...(newUnit.trim() ? { unit: newUnit.trim() } : {}),
      });
      setRows((prev) => (prev ? [created, ...prev] : [created]));
      setNewAr('');
      setNewEn('');
      setNewPrice('');
      setNewType('NUMERIC');
      setNewUnit('');
      setNotice(t('testAdded'));
    } catch (err) {
      setCreateErr(errCode(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const startEdit = (test: LabTest) => {
    setEditId(test.id);
    setEditDraft({ nameAr: test.nameAr, nameEn: test.nameEn, price: test.price, unit: test.unit ?? '' });
    setEditErr(null);
  };

  const saveEdit = async (id: string) => {
    if (!editDraft) return;
    const price = Number(editDraft.price);
    if (!editDraft.nameAr.trim() || !editDraft.nameEn.trim() || editDraft.price.trim() === '' || !Number.isFinite(price) || price < 0) {
      setEditErr(t('invalidNumber'));
      return;
    }
    setEditBusy(true);
    setEditErr(null);
    setPageErr(null);
    try {
      const updated = await updateLabTest(id, {
        nameAr: editDraft.nameAr.trim(),
        nameEn: editDraft.nameEn.trim(),
        price,
        ...(editDraft.unit.trim() ? { unit: editDraft.unit.trim() } : {}),
      });
      setRows((prev) => (prev ? prev.map((r) => (r.id === id ? updated : r)) : prev));
      setEditId(null);
      setEditDraft(null);
      setNotice(t('saved'));
    } catch (err) {
      setEditErr(errCode(err));
    } finally {
      setEditBusy(false);
    }
  };

  const deactivate = async (id: string) => {
    if (!window.confirm(t('confirmDeactivate'))) return;
    setEditId(null);
    setEditDraft(null);
    setPageErr(null);
    setNotice(null);
    try {
      await updateLabTest(id, { active: false });
      // GET /lab-tests is active-only: the row simply disappears on reload.
      await reload();
      setNotice(t('deactivated'));
    } catch (err) {
      setPageErr(errCode(err));
    }
  };

  if (!me) return <main className="page"><p className="muted">{t('loading')}</p></main>;

  if (loadError || !canManage) {
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('catalog')}</h2>
          <p className="text-danger small" role="alert">{t('noCatalogAccess')}</p>
          <div style={{ marginTop: 'var(--space-4)' }}>
            <Link className="btn" href="/staff">{t('backToDashboard')}</Link>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="page page-wide">
      <h2 className="card-title" style={{ marginTop: 0 }}>
        {t('catalog')} — {t('labs')}
      </h2>

      {notice && <p className="muted small" style={{ margin: '0 0 var(--space-3)' }}>{notice}</p>}
      {pageErr && (
        <p className="text-danger small" role="alert" style={{ margin: '0 0 var(--space-3)' }}>
          {t('errorOccurred')} ({pageErr})
        </p>
      )}

      {/* Create form */}
      <section className="card">
        <h3 className="card-title">{t('addTest')}</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 'var(--space-3)' }}>
          <div>
            <label className="label" htmlFor="lt-name-ar">{t('nameAr')}</label>
            <input id="lt-name-ar" className="input" value={newAr} onChange={(ev) => { setNewAr(ev.target.value); setCreateErr(null); }} />
          </div>
          <div>
            <label className="label" htmlFor="lt-name-en">{t('nameEn')}</label>
            <input id="lt-name-en" className="input" value={newEn} onChange={(ev) => { setNewEn(ev.target.value); setCreateErr(null); }} />
          </div>
          <div>
            <label className="label" htmlFor="lt-price">{t('price')}</label>
            <input id="lt-price" className="input" type="number" inputMode="decimal" min={0} step="0.01" value={newPrice} onChange={(ev) => { setNewPrice(ev.target.value); setCreateErr(null); }} />
          </div>
          <div>
            <label className="label" htmlFor="lt-type">{t('resultType')}</label>
            <select id="lt-type" className="input" value={newType} onChange={(ev) => setNewType(ev.target.value === 'TEXT' ? 'TEXT' : 'NUMERIC')}>
              <option value="NUMERIC">{t('numericType')}</option>
              <option value="TEXT">{t('textType')}</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="lt-unit">{t('unitOptional')}</label>
            <input id="lt-unit" className="input" value={newUnit} onChange={(ev) => { setNewUnit(ev.target.value); setCreateErr(null); }} />
          </div>
        </div>
        {createErr && (
          <p className="text-danger small" role="alert" style={{ margin: 'var(--space-2) 0 0' }}>
            {t('errorOccurred')} ({createErr})
          </p>
        )}
        <div style={{ marginTop: 'var(--space-3)' }}>
          <button className="btn btn-primary" disabled={createBusy} onClick={submitCreate}>
            {t('addTest')}
          </button>
        </div>
      </section>

      {/* Catalog table + inline edit + deactivate */}
      <section className="card">
        <h3 className="card-title">
          {t('labs')} <span className="muted small">({rows?.length ?? 0})</span>
        </h3>
        {!rows ? (
          <p className="muted">{t('loading')}</p>
        ) : rows.length === 0 ? (
          <p className="muted small">{t('noResults')}</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('nameAr')}</th>
                  <th>{t('nameEn')}</th>
                  <th>{t('price')}</th>
                  <th>{t('resultType')}</th>
                  <th>{t('unitOptional')}</th>
                  <th>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) =>
                  editId === r.id && editDraft ? (
                    <tr key={r.id}>
                      <td style={{ minWidth: 140 }}>
                        <input className="input" style={{ padding: '4px 8px', fontSize: 13 }} aria-label={t('nameAr')} value={editDraft.nameAr} onChange={(ev) => { setEditDraft((d) => (d ? { ...d, nameAr: ev.target.value } : d)); setEditErr(null); }} />
                      </td>
                      <td style={{ minWidth: 140 }}>
                        <input className="input" style={{ padding: '4px 8px', fontSize: 13 }} aria-label={t('nameEn')} value={editDraft.nameEn} onChange={(ev) => { setEditDraft((d) => (d ? { ...d, nameEn: ev.target.value } : d)); setEditErr(null); }} />
                      </td>
                      <td style={{ minWidth: 90 }}>
                        <input className="input" style={{ padding: '4px 8px', fontSize: 13 }} type="number" inputMode="decimal" min={0} step="0.01" aria-label={t('price')} value={editDraft.price} onChange={(ev) => { setEditDraft((d) => (d ? { ...d, price: ev.target.value } : d)); setEditErr(null); }} />
                      </td>
                      <td>
                        <span className={`badge ${r.resultType === 'NUMERIC' ? 'badge-ok' : 'badge-warn'}`}>
                          {r.resultType === 'NUMERIC' ? t('numericType') : t('textType')}
                        </span>
                      </td>
                      <td style={{ minWidth: 90 }}>
                        <input className="input" style={{ padding: '4px 8px', fontSize: 13 }} aria-label={t('unitOptional')} value={editDraft.unit} onChange={(ev) => { setEditDraft((d) => (d ? { ...d, unit: ev.target.value } : d)); setEditErr(null); }} />
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
                          <button className="btn btn-primary" style={{ padding: '2px 8px', fontSize: 13 }} disabled={editBusy} onClick={() => saveEdit(r.id)}>
                            {t('save')}
                          </button>
                          <button
                            className="btn"
                            style={{ padding: '2px 8px', fontSize: 13 }}
                            onClick={() => {
                              setEditId(null);
                              setEditDraft(null);
                              setEditErr(null);
                            }}
                          >
                            {t('cancel')}
                          </button>
                        </div>
                        {editErr && (
                          <p className="text-danger small" role="alert" style={{ margin: 'var(--space-1) 0 0' }}>
                            {t('errorOccurred')} ({editErr})
                          </p>
                        )}
                      </td>
                    </tr>
                  ) : (
                    <tr key={r.id}>
                      <td>{r.nameAr}</td>
                      <td>{r.nameEn}</td>
                      <td>{r.price}</td>
                      <td>
                        <span className={`badge ${r.resultType === 'NUMERIC' ? 'badge-ok' : 'badge-warn'}`}>
                          {r.resultType === 'NUMERIC' ? t('numericType') : t('textType')}
                        </span>
                      </td>
                      <td>{r.unit ?? '—'}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
                          <button className="btn" style={{ padding: '2px 8px', fontSize: 13 }} onClick={() => startEdit(r)}>
                            {t('edit')}
                          </button>
                          <button
                            className="btn"
                            style={{ padding: '2px 8px', fontSize: 13, color: 'var(--color-danger)' }}
                            onClick={() => deactivate(r.id)}
                          >
                            {t('deactivate')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                )}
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
