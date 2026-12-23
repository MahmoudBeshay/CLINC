'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, ApiError, clearAccessToken, getAccessToken, StaffMe } from '@/lib/api';
import {
  addCorrection,
  addDiagnosis,
  addNote,
  completeVisit,
  getPrescription,
  getTimeline,
  getVisit,
  LabOrder,
  LabTest,
  listLabTests,
  orderLab,
  Prescription,
  removeDiagnosis,
  RxLine,
  savePrescription,
  Timeline,
  TimelineEntry,
  updateVitals,
  VisitDetail,
  Vitals,
} from '@/lib/staff-api';
import type { MessageKey } from '@/lib/i18n';

type VitalsKey = keyof Vitals;

/** The 7 numeric vitals fields — ranges mirror the API's VitalsDto. */
const VITAL_FIELDS: { key: VitalsKey; label: MessageKey; unit: string; min: number; max: number; step: number }[] = [
  { key: 'temperatureC', label: 'temperature', unit: '°C', min: 25, max: 45, step: 0.1 },
  { key: 'bpSystolic', label: 'bpSystolic', unit: 'mmHg', min: 50, max: 300, step: 1 },
  { key: 'bpDiastolic', label: 'bpDiastolic', unit: 'mmHg', min: 50, max: 300, step: 1 },
  { key: 'heartRate', label: 'heartRate', unit: 'bpm', min: 20, max: 300, step: 1 },
  { key: 'weightKg', label: 'weight', unit: 'kg', min: 1, max: 400, step: 0.1 },
  { key: 'heightCm', label: 'height', unit: 'cm', min: 30, max: 250, step: 0.1 },
  { key: 'spo2', label: 'spo2', unit: '%', min: 50, max: 100, step: 1 },
];

function toDraft(v: Vitals | null): Record<VitalsKey, string> {
  const out: Record<VitalsKey, string> = {
    temperatureC: '',
    bpSystolic: '',
    bpDiastolic: '',
    heartRate: '',
    weightKg: '',
    heightCm: '',
    spo2: '',
  };
  for (const f of VITAL_FIELDS) {
    const n = v?.[f.key];
    out[f.key] = n != null ? String(n) : '';
  }
  return out;
}

/** Local draft row for the prescription editor (key = local React key). */
interface RxLineDraft extends RxLine {
  key: number;
}

let rxKeyCounter = 0;
function toDraftLines(lines: RxLine[]): RxLineDraft[] {
  return lines.map((l) => ({ ...l, notes: l.notes ?? '', key: ++rxKeyCounter }));
}

/**
 * Visit screen (Phase 2, Task 13).
 * LEFT: patient 360 card (allergies highlighted + history timeline from
 * GET /patients/{id}/timeline). RIGHT: vitals, notes, diagnoses, labs
 * (catalog search → order), prescription editor, sticky Complete button.
 * Role gating is UX only — the API enforces RBAC (BA/REC get read-only or
 * 403 on the read itself; REC 403s the visit read, shown as access-denied).
 * Completed visits: all authoring disabled; corrections box for DOC/SA.
 */
export default function VisitScreenPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const { id: visitId } = useParams<{ id: string }>();

  const [me, setMe] = useState<StaffMe | null>(null);
  const [loadError, setLoadError] = useState<'forbidden' | 'notFound' | 'error' | null>(null);
  const [visit, setVisit] = useState<VisitDetail | null>(null);
  const [timeline, setTimeline] = useState<Timeline | null>(null);

  // vitals
  const [vitalsDraft, setVitalsDraft] = useState<Record<VitalsKey, string> | null>(null);
  const [vitalsBusy, setVitalsBusy] = useState(false);
  const [vitalsErr, setVitalsErr] = useState<string | null>(null);
  // notes
  const [noteBody, setNoteBody] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteErr, setNoteErr] = useState<string | null>(null);
  // diagnoses
  const [dxText, setDxText] = useState('');
  const [dxIcd, setDxIcd] = useState('');
  const [dxPrimary, setDxPrimary] = useState(false);
  const [dxBusy, setDxBusy] = useState(false);
  const [dxErr, setDxErr] = useState<string | null>(null);
  // labs
  const [labQuery, setLabQuery] = useState('');
  const [labResults, setLabResults] = useState<LabTest[]>([]);
  const [labBusy, setLabBusy] = useState(false);
  const [labErr, setLabErr] = useState<string | null>(null);
  const [orderedLabs, setOrderedLabs] = useState<LabOrder[]>([]);
  // prescription
  const [rx, setRx] = useState<Prescription | null>(null);
  const [rxLines, setRxLines] = useState<RxLineDraft[]>([]);
  const [rxNotes, setRxNotes] = useState('');
  const [rxBusy, setRxBusy] = useState(false);
  const [rxErr, setRxErr] = useState<string | null>(null);
  const [rxSaved, setRxSaved] = useState(false);
  // complete + corrections
  const [completeBusy, setCompleteBusy] = useState(false);
  const [completeErr, setCompleteErr] = useState<string | null>(null);
  const [corrBody, setCorrBody] = useState('');
  const [corrBusy, setCorrBusy] = useState(false);
  const [corrErr, setCorrErr] = useState<string | null>(null);

  const isDoc = me?.role === 'DOCTOR';
  const isSa = me?.role === 'SUPER_ADMIN';
  const canAuthor = isDoc || isSa; // vitals/notes/diagnoses/complete/corrections (API-enforced)
  const canPrescribe = isDoc; // POST /visits/{id}/prescription + POST /labs/orders (API-enforced)
  const locked = visit?.status === 'COMPLETED';

  const fmt = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  const reloadVisit = useCallback(async (vid: string) => {
    setVisit(await getVisit(vid));
  }, []);

  // Initial load: session + visit (+ best-effort timeline/prescription).
  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const meRes = await apiFetch<StaffMe>('/auth/staff/me');
        setMe(meRes);
        const v = await getVisit(visitId);
        setVisit(v);
        setVitalsDraft(toDraft(v.vitals));
        // Timeline is 403 for some roles/scopes — the 360 card falls back
        // to the patient block embedded in the visit detail.
        getTimeline(v.patientId)
          .then(setTimeline)
          .catch(() => setTimeline(null));
        getPrescription(visitId)
          .then((p) => {
            setRx(p);
            setRxNotes(p?.notes ?? '');
            setRxLines(p ? toDraftLines(p.lines) : []);
          })
          .catch(() => setRx(null));
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) setLoadError('forbidden');
        else if (err instanceof ApiError && err.status === 404) setLoadError('notFound');
        else setLoadError('error');
      }
    })();
  }, [router, visitId]);

  // Debounced lab catalog search.
  useEffect(() => {
    const q = labQuery.trim();
    if (q.length < 2) {
      setLabResults([]);
      return;
    }
    const h = setTimeout(() => {
      listLabTests(q)
        .then(setLabResults)
        .catch(() => setLabResults([]));
    }, 300);
    return () => clearTimeout(h);
  }, [labQuery]);

  const errCode = (err: unknown) => (err instanceof ApiError ? err.code ?? String(err.status) : 'error');

  // ---------- actions ----------

  const vitalsChanged =
    !!visit &&
    !!vitalsDraft &&
    VITAL_FIELDS.some((f) => vitalsDraft[f.key] !== toDraft(visit.vitals)[f.key]);

  const saveVitals = async () => {
    if (!visit || !vitalsDraft) return;
    const payload: Partial<Vitals> = {};
    for (const f of VITAL_FIELDS) {
      const raw = vitalsDraft[f.key].trim();
      if (raw === '') continue;
      const num = Number(raw);
      if (!Number.isFinite(num) || num < f.min || num > f.max) {
        setVitalsErr(t('invalidNumber'));
        return;
      }
      payload[f.key] = num;
    }
    if (Object.keys(payload).length === 0) return;
    setVitalsBusy(true);
    setVitalsErr(null);
    try {
      const updated = await updateVitals(visit.id, payload);
      setVisit(updated);
      setVitalsDraft(toDraft(updated.vitals));
    } catch (err) {
      setVitalsErr(errCode(err));
    } finally {
      setVitalsBusy(false);
    }
  };

  const submitNote = async () => {
    if (!visit || !noteBody.trim()) return;
    setNoteBusy(true);
    setNoteErr(null);
    try {
      await addNote(visit.id, noteBody.trim());
      setNoteBody('');
      await reloadVisit(visit.id);
    } catch (err) {
      setNoteErr(errCode(err));
    } finally {
      setNoteBusy(false);
    }
  };

  const submitDiagnosis = async () => {
    if (!visit || !dxText.trim()) return;
    setDxBusy(true);
    setDxErr(null);
    try {
      await addDiagnosis(visit.id, {
        text: dxText.trim(),
        ...(dxIcd.trim() ? { icd10Code: dxIcd.trim() } : {}),
        isPrimary: dxPrimary,
      });
      setDxText('');
      setDxIcd('');
      setDxPrimary(false);
      // Refetch: a new primary demotes the old one (visible on other rows).
      await reloadVisit(visit.id);
    } catch (err) {
      setDxErr(errCode(err));
    } finally {
      setDxBusy(false);
    }
  };

  const deleteDiagnosis = async (diagnosisId: string) => {
    if (!visit) return;
    setDxBusy(true);
    setDxErr(null);
    try {
      await removeDiagnosis(visit.id, diagnosisId);
      await reloadVisit(visit.id);
    } catch (err) {
      setDxErr(errCode(err));
    } finally {
      setDxBusy(false);
    }
  };

  const submitLabOrder = async (labTestId: string) => {
    if (!visit) return;
    setLabBusy(true);
    setLabErr(null);
    try {
      const order = await orderLab(visit.id, labTestId);
      setOrderedLabs((prev) => [order, ...prev]);
      setLabQuery('');
      setLabResults([]);
    } catch (err) {
      setLabErr(errCode(err));
    } finally {
      setLabBusy(false);
    }
  };

  const setLine = (key: number, field: keyof Omit<RxLine, 'notes'> | 'notes', value: string) => {
    setRxLines((prev) => prev.map((l) => (l.key === key ? { ...l, [field]: value } : l)));
    setRxSaved(false);
  };

  const saveRx = async () => {
    if (!visit) return;
    for (const l of rxLines) {
      if (
        !l.medication.trim() ||
        !l.dose.trim() ||
        !l.route.trim() ||
        !l.frequency.trim() ||
        !l.duration.trim()
      ) {
        setRxErr(t('rxIncomplete'));
        return;
      }
    }
    if (rxLines.length === 0) {
      setRxErr(t('rxIncomplete'));
      return;
    }
    setRxBusy(true);
    setRxErr(null);
    try {
      const saved = await savePrescription(visit.id, {
        ...(rxNotes.trim() ? { notes: rxNotes.trim() } : {}),
        lines: rxLines.map((l) => ({
          medication: l.medication.trim(),
          dose: l.dose.trim(),
          route: l.route.trim(),
          frequency: l.frequency.trim(),
          duration: l.duration.trim(),
          ...((l.notes ?? '').trim() ? { notes: (l.notes ?? '').trim() } : {}),
        })),
      });
      setRx(saved);
      setRxLines(toDraftLines(saved.lines));
      setRxSaved(true);
    } catch (err) {
      setRxErr(errCode(err));
    } finally {
      setRxBusy(false);
    }
  };

  const complete = async () => {
    if (!visit) return;
    if (!window.confirm(t('confirmComplete'))) return;
    setCompleteBusy(true);
    setCompleteErr(null);
    try {
      const updated = await completeVisit(visit.id);
      // Read-only state is derived from the server response, never assumed.
      setVisit(updated);
      setVitalsDraft(toDraft(updated.vitals));
      const p = await getPrescription(visit.id).catch(() => null);
      setRx(p);
      setRxLines(p ? toDraftLines(p.lines) : []);
    } catch (err) {
      setCompleteErr(errCode(err));
    } finally {
      setCompleteBusy(false);
    }
  };

  const submitCorrection = async () => {
    if (!visit || !corrBody.trim()) return;
    setCorrBusy(true);
    setCorrErr(null);
    try {
      await addCorrection(visit.id, corrBody.trim());
      setCorrBody('');
      await reloadVisit(visit.id);
    } catch (err) {
      setCorrErr(errCode(err));
    } finally {
      setCorrBusy(false);
    }
  };

  // ---------- render ----------

  if (!me) return <main className="page"><p className="muted">{t('loading')}</p></main>;

  if (loadError) {
    const msg =
      loadError === 'forbidden' ? t('accessDenied') : loadError === 'notFound' ? t('visitNotFound') : t('errorOccurred');
    return (
      <main className="page">
        <section className="card">
          <h2 className="card-title">{t('visit')}</h2>
          <p className="text-danger small" role="alert">{msg}</p>
          <div style={{ marginTop: 'var(--space-4)' }}>
            <Link className="btn" href="/staff">{t('backToDashboard')}</Link>
          </div>
        </section>
      </main>
    );
  }

  if (!visit || !vitalsDraft) {
    return <main className="page"><p className="muted">{t('loading')}</p></main>;
  }

  const patient = timeline?.patient ?? visit.patient;
  const entries: TimelineEntry[] = timeline?.entries ?? [];
  const rxEditable = canPrescribe && !locked;

  return (
    <main className="page page-wide">
      {/* Sticky header with the Complete action (Task 13). */}
      <div
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 10,
          background: 'var(--color-bg)',
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--space-3)',
          flexWrap: 'wrap',
          padding: 'var(--space-3) 0',
        }}
      >
        <Link className="btn" href="/staff" style={{ padding: '2px 10px' }}>
          {t('backToDashboard')}
        </Link>
        <h2 style={{ margin: 0, fontSize: 18 }}>{t('visit')}</h2>
        <span className={`badge ${locked ? 'badge-ok' : 'badge-warn'}`}>
          {locked ? t('completed') : t('inProgress')}
        </span>
        <span className="muted small">
          {t('startedAt')} {fmt(visit.startedAt)}
          {visit.completedAt ? ` · ${t('completedAt')} ${fmt(visit.completedAt)}` : ''}
        </span>
        {completeErr && (
          <span className="text-danger small" role="alert">
            {t('errorOccurred')} ({completeErr})
          </span>
        )}
        <span style={{ marginInlineStart: 'auto' }}>
          {canAuthor && !locked && (
            <button className="btn btn-primary" disabled={completeBusy} onClick={complete}>
              {t('completeVisit')}
            </button>
          )}
        </span>
      </div>

      {locked && (
        <section className="card">
          <p className="muted">
            <span className="badge badge-bad" style={{ marginInlineEnd: 'var(--space-2)' }}>
              {t('correction')}
            </span>
            {t('visitLocked')}
          </p>
        </section>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 'var(--space-6)' }}>
        {/* ---------------- LEFT: patient 360 ---------------- */}
        <section className="card">
          <h3 className="card-title">{t('patient360')}</h3>
          <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
            <div>
              <span style={{ fontWeight: 700 }}>{patient.fullNameAr}</span>
              {patient.fullNameEn && <span className="muted small"> · {patient.fullNameEn}</span>}
              <div className="muted small">{patient.mobile}</div>
            </div>
            <div className="small">
              {patient.dob && (
                <div>
                  {t('dob')}: <span className="muted">{new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium' }).format(new Date(patient.dob))}</span>
                </div>
              )}
              {patient.gender && (
                <div>
                  {t('gender')}: <span className="muted">{patient.gender}</span>
                </div>
              )}
              {patient.bloodType && (
                <div>
                  {t('bloodType')}: <span className="muted">{patient.bloodType}</span>
                </div>
              )}
            </div>
            {/* Allergies HIGHLIGHTED (Task 13). */}
            {patient.allergies && (
              <div
                style={{
                  background: 'var(--color-bad-bg)',
                  color: 'var(--color-bad)',
                  border: '1px solid var(--color-bad)',
                  borderRadius: 'calc(var(--radius) * 0.75)',
                  padding: 'var(--space-2) var(--space-3)',
                  fontWeight: 700,
                  fontSize: 14,
                }}
              >
                {t('allergies')}: {patient.allergies}
              </div>
            )}
          </div>

          <h3 className="card-title" style={{ marginTop: 'var(--space-5)' }}>{t('history')}</h3>
          {entries.length === 0 ? (
            <p className="muted small">{t('noEntries')}</p>
          ) : (
            <ul style={{ display: 'grid', gap: 'var(--space-3)' }}>
              {entries.map((e) => {
                const badge =
                  e.kind === 'visit'
                    ? e.status === 'IN_PROGRESS'
                      ? 'badge-warn'
                      : 'badge-ok'
                    : e.kind === 'lab' && e.status === 'RESULT_READY'
                      ? 'badge-ok'
                      : 'badge-warn';
                const kindLabel = e.kind === 'visit' ? t('kindVisit') : e.kind === 'lab' ? t('kindLab') : t('kindRx');
                let summary: string;
                if (e.kind === 'visit') {
                  const primary = e.diagnoses.find((d) => d.isPrimary);
                  const any = e.diagnoses[0];
                  summary = [
                    e.doctorName,
                    e.status === 'IN_PROGRESS' ? t('inProgress') : t('completed'),
                    primary?.text ?? any?.text,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                } else if (e.kind === 'lab') {
                  const value = e.result?.valueText ?? e.result?.valueNumeric;
                  summary = [
                    e.testNameAr,
                    e.status === 'RESULT_READY' ? t('resultReady') : t('ordered'),
                    value != null ? String(value) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                } else {
                  summary = [e.doctorName, e.lines.map((l) => l.medication).join(', ')].filter(Boolean).join(' · ');
                }
                return (
                  <li key={e.kind === 'visit' ? `v-${e.visitId}` : e.kind === 'lab' ? `l-${e.labOrderId}` : `r-${e.visitId}`}
                      style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'start' }}>
                    <span className={`badge ${badge}`}>{kindLabel}</span>
                    <div>
                      <div className="small">{summary}</div>
                      <div className="muted tiny">{fmt(e.at)}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* ---------------- RIGHT: clinical content ---------------- */}
        <div style={{ display: 'grid', gap: 'var(--space-6)', alignContent: 'start' }}>
          {/* Vitals */}
          <section className="card">
            <h3 className="card-title">{t('vitals')}</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 'var(--space-3)' }}>
              {VITAL_FIELDS.map((f) => (
                <div key={f.key}>
                  <label className="label" htmlFor={`v-${f.key}`}>
                    {t(f.label)} <span className="muted small">{f.unit}</span>
                  </label>
                  <input
                    id={`v-${f.key}`}
                    className="input"
                    type="number"
                    inputMode="decimal"
                    min={f.min}
                    max={f.max}
                    step={f.step}
                    value={vitalsDraft[f.key]}
                    disabled={!canAuthor || locked}
                    onChange={(ev) => {
                      setVitalsDraft((prev) => (prev ? { ...prev, [f.key]: ev.target.value } : prev));
                      setVitalsErr(null);
                    }}
                  />
                </div>
              ))}
            </div>
            {vitalsErr && (
              <p className="text-danger small" role="alert" style={{ marginTop: 'var(--space-2)' }}>
                {vitalsErr}
              </p>
            )}
            {canAuthor && !locked && (
              <div style={{ marginTop: 'var(--space-3)' }}>
                <button className="btn btn-primary" disabled={!vitalsChanged || vitalsBusy} onClick={saveVitals}>
                  {t('save')}
                </button>
              </div>
            )}
          </section>

          {/* Notes */}
          <section className="card">
            <h3 className="card-title">{t('notes')}</h3>
            {visit.notes.length === 0 ? (
              <p className="muted small" style={{ marginBottom: 'var(--space-3)' }}>{t('noEntries')}</p>
            ) : (
              <ul style={{ display: 'grid', gap: 'var(--space-2)', marginBottom: 'var(--space-3)' }}>
                {visit.notes.map((n) => (
                  <li key={n.id} style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'start' }}>
                    <span className={`badge ${n.type === 'CORRECTION' ? 'badge-bad' : 'badge'}`}>
                      {n.type === 'CORRECTION' ? t('correction') : t('note')}
                    </span>
                    <div>
                      <div className="small">{n.body}</div>
                      <div className="muted tiny">{fmt(n.createdAt)}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {canAuthor && !locked && (
              <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                <textarea
                  className="input"
                  rows={2}
                  value={noteBody}
                  onChange={(ev) => {
                    setNoteBody(ev.target.value);
                    setNoteErr(null);
                  }}
                />
                <div>
                  <button className="btn btn-primary" disabled={!noteBody.trim() || noteBusy} onClick={submitNote}>
                    {t('addNote')}
                  </button>
                </div>
                {noteErr && (
                  <p className="text-danger small" role="alert">
                    {t('errorOccurred')} ({noteErr})
                  </p>
                )}
              </div>
            )}
          </section>

          {/* Diagnoses */}
          <section className="card">
            <h3 className="card-title">{t('diagnoses')}</h3>
            {visit.diagnoses.length === 0 ? (
              <p className="muted small" style={{ marginBottom: 'var(--space-3)' }}>{t('noEntries')}</p>
            ) : (
              <ul style={{ display: 'grid', gap: 'var(--space-2)', marginBottom: 'var(--space-3)' }}>
                {visit.diagnoses.map((d) => (
                  <li key={d.id} style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className="small">
                      {d.isPrimary && <span aria-label={t('primary')} style={{ color: 'var(--color-warn)' }}>★ </span>}
                      {d.text}
                      {d.icd10Code && <span className="muted small"> ({d.icd10Code})</span>}
                    </span>
                    {d.isPrimary && (
                      <span className="badge badge-warn">{t('primary')}</span>
                    )}
                    {canAuthor && !locked && (
                      <button
                        className="btn"
                        style={{ padding: '1px 8px', fontSize: 12, marginInlineStart: 'auto', color: 'var(--color-danger)' }}
                        disabled={dxBusy}
                        onClick={() => deleteDiagnosis(d.id)}
                      >
                        {t('remove')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canAuthor && !locked && (
              <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 'var(--space-2)' }}>
                  <input
                    className="input"
                    aria-label={t('diagnosisText')}
                    placeholder={t('diagnosisText')}
                    value={dxText}
                    onChange={(ev) => {
                      setDxText(ev.target.value);
                      setDxErr(null);
                    }}
                  />
                  <input
                    className="input"
                    aria-label={t('icd10')}
                    placeholder={t('icd10')}
                    value={dxIcd}
                    onChange={(ev) => setDxIcd(ev.target.value)}
                  />
                </div>
                <label className="small" style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={dxPrimary}
                    onChange={(ev) => setDxPrimary(ev.target.checked)}
                    style={{ width: 'auto' }}
                  />
                  {t('primary')}
                </label>
                <div>
                  <button className="btn btn-primary" disabled={!dxText.trim() || dxBusy} onClick={submitDiagnosis}>
                    {t('addDiagnosis')}
                  </button>
                </div>
                {dxErr && (
                  <p className="text-danger small" role="alert">
                    {t('errorOccurred')} ({dxErr})
                  </p>
                )}
              </div>
            )}
          </section>

          {/* Labs (ordering is DOC-only in the API; the card is hidden otherwise) */}
          {isDoc && (
            <section className="card">
              <h3 className="card-title">{t('orderLabs')}</h3>
              {orderedLabs.length > 0 && (
                <ul style={{ display: 'grid', gap: 'var(--space-2)', marginBottom: 'var(--space-3)' }}>
                  {orderedLabs.map((o) => (
                    <li key={o.id} style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center', flexWrap: 'wrap' }}>
                      <span className="small">
                        {o.test?.nameAr ?? o.labTestId}
                        {o.test ? <span className="muted small"> · {o.test.nameEn}</span> : null}
                      </span>
                      <span className={`badge ${o.status === 'RESULT_READY' ? 'badge-ok' : 'badge-warn'}`}>
                        {o.status === 'RESULT_READY' ? t('resultReady') : t('ordered')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {!locked && (
                <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                  <input
                    className="input"
                    aria-label={t('search')}
                    placeholder={t('search')}
                    value={labQuery}
                    onChange={(ev) => {
                      setLabQuery(ev.target.value);
                      setLabErr(null);
                    }}
                  />
                  {labQuery.trim().length >= 2 && (
                    <ul style={{ display: 'grid', gap: 'var(--space-1)' }}>
                      {labResults.length === 0 && <li className="muted small">{t('noResults')}</li>}
                      {labResults.map((lt) => (
                        <li key={lt.id} style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
                          <span className="small" style={{ flex: 1 }}>
                            {lt.nameAr}
                            <span className="muted small"> · {lt.nameEn}</span>
                            <span className="muted small"> · {t('price')} {lt.price}</span>
                          </span>
                          <button className="btn" style={{ padding: '1px 10px' }} disabled={labBusy} onClick={() => submitLabOrder(lt.id)}>
                            {t('order')}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {labErr && (
                    <p className="text-danger small" role="alert">
                      {t('errorOccurred')} ({labErr})
                    </p>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Prescription */}
          <section className="card">
            <h3
              className="card-title"
              style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}
            >
              {t('prescription')}
              {rxSaved && rxEditable && (
                <span className="badge badge-ok">{t('saved')}</span>
              )}
              {/* Print view (Task 15) — only when a prescription exists. */}
              {rx && rx.lines.length > 0 && (
                <Link
                  className="btn"
                  style={{ padding: '1px 10px', fontSize: 12, marginInlineStart: 'auto' }}
                  href={`/staff/visits/${visit.id}/rx?lang=${locale}`}
                >
                  {t('print')}
                </Link>
              )}
            </h3>
            {!rx && !rxEditable && <p className="muted small">{t('noPrescription')}</p>}
            {rx?.issuedAt && <p className="muted small" style={{ marginBottom: 'var(--space-2)' }}>{t('issuedAt')} {fmt(rx.issuedAt)}</p>}
            {rx?.notes && <p className="small" style={{ marginBottom: 'var(--space-3)' }}>{rx.notes}</p>}

            {rxEditable && (
              <div style={{ display: 'grid', gap: 'var(--space-3)' }}>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{t('medication')}</th>
                        <th>{t('dose')}</th>
                        <th>{t('route')}</th>
                        <th>{t('frequency')}</th>
                        <th>{t('duration')}</th>
                        <th>{t('notes')}</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {rxLines.map((l) => (
                        <tr key={l.key}>
                          {(['medication', 'dose', 'route', 'frequency', 'duration', 'notes'] as const).map((field) => (
                            <td key={field} style={field === 'medication' ? { minWidth: 120 } : { minWidth: 80 }}>
                              <input
                                className="input"
                                style={{ padding: '4px 8px', fontSize: 13 }}
                                value={l[field]}
                                onChange={(ev) => setLine(l.key, field, ev.target.value)}
                              />
                            </td>
                          ))}
                          <td>
                            <button
                              className="btn"
                              style={{ padding: '1px 8px', fontSize: 12, color: 'var(--color-danger)' }}
                              onClick={() => {
                                setRxLines((prev) => prev.filter((x) => x.key !== l.key));
                                setRxSaved(false);
                              }}
                            >
                              {t('remove')}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button
                  className="btn"
                  onClick={() => {
                    setRxLines((prev) => [
                      ...prev,
                      { medication: '', dose: '', route: '', frequency: '', duration: '', notes: '', key: ++rxKeyCounter },
                    ]);
                    setRxSaved(false);
                  }}
                >
                  {t('addLine')}
                </button>
                <div>
                  <label className="label" htmlFor="rx-notes">
                    {t('rxNotes')}
                  </label>
                  <textarea
                    id="rx-notes"
                    className="input"
                    rows={2}
                    value={rxNotes}
                    onChange={(ev) => {
                      setRxNotes(ev.target.value);
                      setRxSaved(false);
                    }}
                  />
                </div>
                {rxErr && (
                  <p className="text-danger small" role="alert">
                    {rxErr}
                  </p>
                )}
                <div>
                  <button className="btn btn-primary" disabled={rxBusy} onClick={saveRx}>
                    {t('save')}
                  </button>
                </div>
              </div>
            )}

            {/* Read-only lines (BA/SA view, or a locked visit) */}
            {!rxEditable && rx && rx.lines.length > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t('medication')}</th>
                      <th>{t('dose')}</th>
                      <th>{t('route')}</th>
                      <th>{t('frequency')}</th>
                      <th>{t('duration')}</th>
                      <th>{t('notes')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rx.lines.map((l, i) => (
                      <tr key={i}>
                        <td>{l.medication}</td>
                        <td>{l.dose}</td>
                        <td>{l.route}</td>
                        <td>{l.frequency}</td>
                        <td>{l.duration}</td>
                        <td>{l.notes ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Corrections — only on a completed (locked) visit, DOC/SA. */}
          {locked && canAuthor && (
            <section className="card">
              <h3 className="card-title">{t('addCorrection')}</h3>
              <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
                <textarea
                  className="input"
                  rows={2}
                  value={corrBody}
                  onChange={(ev) => {
                    setCorrBody(ev.target.value);
                    setCorrErr(null);
                  }}
                />
                <div>
                  <button className="btn btn-primary" disabled={!corrBody.trim() || corrBusy} onClick={submitCorrection}>
                    {t('addCorrection')}
                  </button>
                </div>
                {corrErr && (
                  <p className="text-danger small" role="alert">
                    {t('errorOccurred')} ({corrErr})
                  </p>
                )}
              </div>
            </section>
          )}
        </div>
      </div>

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
