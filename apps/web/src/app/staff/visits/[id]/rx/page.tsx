'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { dirFor, Locale, MessageKey, translate } from '@/lib/i18n';
import { ApiError, getAccessToken } from '@/lib/api';
import { getPrescription, getTimeline, getVisit, Prescription, VisitDetail } from '@/lib/staff-api';
import styles from './rx.module.css';

/**
 * Prescription print view (Phase 2, Task 15).
 * A4 sheet — clinic header, patient (name/DOB/phone), doctor, date, the
 * prescription lines table, doctor signature line. AR renders dir=rtl with
 * the Arabic dictionary (the sheet's own dir/lang, independent of the
 * session locale: the Print button passes ?lang=<current locale>).
 * Auto-opens the print dialog once the data is ready (window.print in
 * useEffect). Client component on purpose: same session/redirect pattern as
 * the visit page (access token in localStorage; no server data fetching).
 * The API call is staff-guarded — a patient token gets 401 (pinned in
 * apps/api/test/prescriptions.test.ts).
 */
function RxPrintPage() {
  const { locale: sessionLocale } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { id: visitId } = useParams<{ id: string }>();

  // ?lang=ar|en wins; fall back to the session locale.
  const langParam = searchParams.get('lang');
  const lang: Locale = langParam === 'en' || langParam === 'ar' ? langParam : sessionLocale;
  const t = useCallback((key: MessageKey) => translate(lang, key), [lang]);

  const [state, setState] = useState<'loading' | 'forbidden' | 'notFound' | 'error' | 'ready'>('loading');
  const [visit, setVisit] = useState<VisitDetail | null>(null);
  const [rx, setRx] = useState<Prescription | null>(null);
  const [doctorName, setDoctorName] = useState<string | null>(null);
  const printed = useRef(false);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const v = await getVisit(visitId);
        setVisit(v);
        const p = await getPrescription(visitId).catch(() => null);
        setRx(p);
        // visit.doctorId is the Doctor ROW id — the patient timeline entries
        // are the staff API surface that carries the doctor's name (same
        // access as the visit read: SA/BA/DOC; REC 403s the visit itself).
        getTimeline(v.patientId)
          .then((tl) => {
            const entry = tl.entries.find((e) => e.kind === 'visit' && e.visitId === visitId);
            setDoctorName(entry && entry.kind === 'visit' ? entry.doctorName : null);
          })
          .catch(() => setDoctorName(null));
        setState('ready');
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) setState('forbidden');
        else if (err instanceof ApiError && err.status === 404) setState('notFound');
        else setState('error');
      }
    })();
  }, [router, visitId]);

  // Auto-print once, only when there is something to print.
  useEffect(() => {
    if (state === 'ready' && rx && rx.lines.length > 0 && !printed.current) {
      printed.current = true;
      window.print();
    }
  }, [state, rx]);

  const fmtDate = (iso: string) =>
    new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium' }).format(
      new Date(iso)
    );

  if (state !== 'ready' || !visit) {
    const msg =
      state === 'forbidden'
        ? t('accessDenied')
        : state === 'notFound'
          ? t('visitNotFound')
          : state === 'error'
            ? t('errorOccurred')
            : t('loading');
    return (
      <div className={styles.status} dir={dirFor(lang)} lang={lang}>
        <p className="muted">{msg}</p>
        <Link className="btn" href="/staff">{t('backToDashboard')}</Link>
      </div>
    );
  }

  const patient = visit.patient;
  const patientName = lang === 'ar' ? patient.fullNameAr : patient.fullNameEn ?? patient.fullNameAr;

  if (!rx || rx.lines.length === 0) {
    return (
      <div className={styles.status} dir={dirFor(lang)} lang={lang}>
        <p className="muted">{t('noPrescription')}</p>
        <Link className="btn" href={`/staff/visits/${visit.id}`}>{t('rxBack')}</Link>
      </div>
    );
  }

  return (
    <div className={styles.shell}>
      {/* The staff layout renders its chrome as direct children of a body-level
          div: <header>, <nav>, <nav>. This page can't add a class there
          (layout frozen for this task), so inject the one global print rule
          that hides that chrome. Scoped by the layout's own structure. */}
      <style
        dangerouslySetInnerHTML={{
          __html: `@media print { body { background: #fff !important; } body > div > header, body > div > nav { display: none !important; } }`,
        }}
      />
      <div className={styles.noPrint}>
        <Link className="btn" href={`/staff/visits/${visit.id}`}>{t('rxBack')}</Link>
      </div>

      <div className={styles.sheet} dir={dirFor(lang)} lang={lang}>
        {/* Plain div, NOT <header>: the @media print rule hides the staff
            layout's <header>/<nav> chrome by tag. */}
        <div className={styles.header}>
          <div>
            <div className={styles.clinicName}>{t('appTitle')}</div>
            <div className={styles.rxTitle}>{t('prescription')}</div>
          </div>
          <div className={styles.date}>
            {t('date')}: {fmtDate(rx.issuedAt ?? visit.startedAt)}
          </div>
        </div>

        <section className={styles.meta}>
          <div>
            <span className={styles.metaLabel}>{t('patient')}: </span>
            <strong>{patientName}</strong>
          </div>
          <div>
            <span className={styles.metaLabel}>{t('dob')}: </span>
            {patient.dob ? fmtDate(patient.dob) : t('none')}
          </div>
          <div>
            <span className={styles.metaLabel}>{t('phone')}: </span>
            {/* Phone numbers stay LTR inside RTL. */}
            <span dir="ltr">{patient.mobile}</span>
          </div>
          <div>
            <span className={styles.metaLabel}>{t('doctor')}: </span>
            {doctorName ?? t('none')}
          </div>
        </section>

        {rx.notes && <p className={styles.rxNotes}>{rx.notes}</p>}

        <table className={styles.table}>
          <thead>
            <tr>
              <th>{t('medication')}</th>
              <th>{t('dose')}</th>
              <th>{t('route')}</th>
              <th>{t('frequency')}</th>
              <th>{t('duration')}</th>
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
              </tr>
            ))}
          </tbody>
        </table>

        <footer className={styles.signature}>
          <div className={styles.signatureBox}>
            <div className={styles.signatureLine} />
            <div className={styles.signatureLabel}>
              {t('doctor')}: {doctorName ?? ''} — {t('signature')}
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}

export default function RxPrintPageView() {
  // useSearchParams needs a Suspense boundary (Next 15 static rendering).
  return (
    <Suspense fallback={<main className="page"><p className="muted">…</p></main>}>
      <RxPrintPage />
    </Suspense>
  );
}
