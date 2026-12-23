'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, clearAccessToken, getAccessToken, StaffMe, ApiError } from '@/lib/api';
import {
  branches as fetchBranches,
  BranchOption,
  createWalkInVisit,
  doctors as fetchDoctors,
  DoctorOption,
  PatientSearchResult,
  searchPatients,
  VisitRow,
} from '@/lib/staff-api';

/**
 * Walk-in visit (Phase 2, Task 12): patient search -> select, doctor, branch,
 * POST /visits. Branch scoping is rendered from the session principal:
 * BA sees their branches, SA all, REC their branch. Server-side scope and
 * doctor-branch assignment are still enforced by the API.
 */
export default function WalkInVisitPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [branchOptions, setBranchOptions] = useState<BranchOption[]>([]);
  const [allDoctors, setAllDoctors] = useState<DoctorOption[]>([]);
  const [branchId, setBranchId] = useState('');
  const [doctorId, setDoctorId] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PatientSearchResult[]>([]);
  const [patient, setPatient] = useState<PatientSearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<VisitRow | null>(null);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const [meRes, b, d] = await Promise.all([
          apiFetch<StaffMe>('/auth/staff/me'),
          fetchBranches(),
          fetchDoctors(),
        ]);
        setMe(meRes);
        // BA: their branches; SA: all; REC: their branch (branchIds[0]).
        setBranchOptions(
          meRes.role === 'SUPER_ADMIN' ? b : b.filter((x) => meRes.branchIds.includes(x.id))
        );
        setAllDoctors(d);
      } catch {
        clearAccessToken();
        router.replace('/staff/login');
      }
    })();
  }, [router]);

  // Debounced patient search (min 2 chars).
  useEffect(() => {
    if (!me) return;
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      return;
    }
    const h = setTimeout(() => {
      searchPatients(q)
        .then(setResults)
        .catch(() => setResults([]));
    }, 300);
    return () => clearTimeout(h);
  }, [query, me]);

  const doctorOptions = useMemo(() => {
    // Doctors may only open walk-ins for themselves (API-enforced).
    if (me?.role === 'DOCTOR') return allDoctors.filter((d) => d.id === me.id);
    if (branchId) return allDoctors.filter((d) => d.branches.some((b) => b.branchId === branchId));
    return allDoctors;
  }, [allDoctors, branchId, me]);

  const submit = async () => {
    if (!patient || !doctorId || !branchId) return;
    setBusy(true);
    setError(null);
    try {
      const visit = await createWalkInVisit({ patientId: patient.id, doctorId, branchId });
      setCreated(visit);
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code ?? err.status}` : 'error');
    } finally {
      setBusy(false);
    }
  };

  if (!me) return <p className="muted">{t('loading')}</p>;

  if (created) {
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('visitCreated')}</h2>
          <p className="muted">{created.id}</p>
          <div style={{ display: 'grid', gap: 'var(--space-2)', marginTop: 'var(--space-4)' }}>
            <Link className="btn btn-primary" href={`/staff/visits/${created.id}`}>
              {t('openVisit')}
            </Link>
            <Link className="btn" href="/staff">
              {t('backToDashboard')}
            </Link>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="page">
      <section className="card">
        <h2 className="card-title">{t('walkInVisit')}</h2>
        <div style={{ display: 'grid', gap: 'var(--space-4)' }}>
          <div>
            <label className="label" htmlFor="patient-search">
              {t('searchPatient')}
            </label>
            <input
              id="patient-search"
              className="input"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPatient(null);
              }}
              disabled={Boolean(patient)}
            />
            {patient ? (
              <p style={{ marginTop: 'var(--space-2)' }}>
                <span className="badge badge-ok">
                  {patient.fullNameAr} · {patient.mobile}
                </span>
              </p>
            ) : query.trim().length >= 2 ? (
              <ul style={{ display: 'grid', gap: 'var(--space-1)', marginTop: 'var(--space-2)' }}>
                {results.length === 0 && <li className="muted small">{t('noResults')}</li>}
                {results.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setPatient(p);
                        setQuery('');
                        setResults([]);
                      }}
                    >
                      {p.fullNameAr} · {p.mobile}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div>
            <label className="label" htmlFor="branch">
              {t('branch')}
            </label>
            <select
              id="branch"
              className="input"
              value={branchId}
              onChange={(e) => setBranchId(e.target.value)}
            >
              <option value="">—</option>
              {branchOptions.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="label" htmlFor="doctor">
              {t('doctor')}
            </label>
            <select
              id="doctor"
              className="input"
              value={doctorId}
              onChange={(e) => setDoctorId(e.target.value)}
            >
              <option value="">—</option>
              {doctorOptions.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.fullName}
                  {d.specialty ? ` — ${d.specialty}` : ''}
                </option>
              ))}
            </select>
          </div>

          {error && (
            <p className="text-danger small" role="alert">
              {t('errorOccurred')} ({error})
            </p>
          )}

          <button
            className="btn btn-primary btn-block"
            disabled={busy || !patient || !doctorId || !branchId}
            onClick={submit}
          >
            {t('createVisit')}
          </button>
        </div>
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
