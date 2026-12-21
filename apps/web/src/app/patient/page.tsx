'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import {
  ApiError,
  clearPatientToken,
  getPatientToken,
  patientApiFetch,
  PatientProfile,
} from '@/lib/patient-api';

interface Branch {
  id: string;
  name: string;
}
interface Doctor {
  id: string;
  fullName: string;
  specialty: string | null;
  branches: { branchId: string; consultationFee: string }[];
}
interface Slot {
  start: string;
  available: boolean;
  slotMinutes: number;
}
interface Appointment {
  id: string;
  slotStart: string;
  status: string;
  branch?: { name: string };
  doctor?: { user?: { fullName: string } };
}

const ARABIC_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/**
 * Patient portal home (F3/W3): profile, book branch->doctor->date->slot,
 * my appointments with self-cancel (24h rule enforced server-side).
 */
export default function PatientPortalPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<PatientProfile | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [branchId, setBranchId] = useState('');
  const [doctorId, setDoctorId] = useState('');
  const [date, setDate] = useState('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const loadMine = useCallback(async () => {
    const res = await patientApiFetch<{ data: Appointment[] }>('/me/appointments');
    setAppointments(res.data);
  }, []);

  useEffect(() => {
    if (!getPatientToken()) {
      router.replace('/patient/login');
      return;
    }
    (async () => {
      try {
        const profile = await patientApiFetch<PatientProfile>('/me/patient');
        setMe(profile);
        const br = await patientApiFetch<{ data: Branch[] }>('/branches');
        setBranches(br.data);
        await loadMine();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearPatientToken();
          router.replace('/patient/login');
        }
      }
    })();
  }, [router, loadMine]);

  async function onBranch(b: string) {
    setBranchId(b);
    setDoctorId('');
    setSlots([]);
    const res = await patientApiFetch<{ data: Doctor[] }>(`/doctors?branch=${encodeURIComponent(b)}`);
    setDoctors(res.data);
  }

  async function onDoctor(d: string) {
    setDoctorId(d);
    setSlots([]);
  }

  async function onDate(d: string) {
    setDate(d);
    if (!d || !doctorId || !branchId) return;
    try {
      const res = await patientApiFetch<{ data: { slots: Slot[] } }>(
        `/doctors/${doctorId}/availability?date=${d}&branch=${encodeURIComponent(branchId)}`
      );
      setSlots(res.data.slots);
    } catch (err) {
      setSlots([]);
      setMessage(err instanceof Error ? err.message : 'Unavailable');
    }
  }

  async function book(slot: Slot) {
    setBusy(true);
    setMessage(null);
    try {
      await patientApiFetch('/appointments', {
        method: 'POST',
        body: JSON.stringify({ doctorUserId: doctorId, branchId, slotStart: slot.start }),
      });
      setMessage('✓');
      setSlots((s) => s.map((x) => (x.start === slot.start ? { ...x, available: false } : x)));
      await loadMine();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Booking failed');
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string) {
    try {
      await patientApiFetch(`/appointments/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'CANCELLED' }),
      });
      await loadMine();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'cancellation_too_late') {
        setMessage('24h'); // inside 24h: front desk decides (PRD F3)
      }
    }
  }

  if (!me) return <p>Loading…</p>;

  const today = new Date().toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const visible = appointments.filter((a) => a.status !== 'CANCELLED' || a.slotStart > new Date().toISOString());

  return (
    <main style={{ display: 'grid', gap: 24, maxWidth: 640 }}>
      <section>
        <h2>{t('profile')}</h2>
        <p>
          {me.fullNameAr} · {me.mobile}
        </p>
        <p style={{ fontSize: 13, opacity: 0.8 }}>
          {t('bloodType')}: {me.bloodType ?? t('none')} · {t('allergies')}:{' '}
          {me.allergies ?? t('none')}
        </p>
      </section>

      <section>
        <h2>{t('bookAppointment')}</h2>
        <div style={{ display: 'grid', gap: 12, maxWidth: 360 }}>
          <select value={branchId} onChange={(e) => void onBranch(e.target.value)} required>
            <option value="" disabled>
              {t('branch')}
            </option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          {branchId && (
            <select value={doctorId} onChange={(e) => void onDoctor(e.target.value)} required>
              <option value="" disabled>
                {t('doctor')}
              </option>
              {doctors.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.fullName}
                  {d.specialty ? ` — ${d.specialty}` : ''}
                </option>
              ))}
            </select>
          )}
          {doctorId && (
            <input
              type="date"
              min={today}
              max={maxDate}
              value={date}
              onChange={(e) => void onDate(e.target.value)}
              required
            />
          )}
          {date && doctorId && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {slots.length === 0 && <span style={{ opacity: 0.7 }}>{t('noSlots')}</span>}
              {slots.map((s) => (
                <button
                  key={s.start}
                  disabled={!s.available || busy}
                  onClick={() => void book(s)}
                  title={new Date(s.start).toLocaleString()}
                >
                  {new Date(s.start).getUTCHours() + 3}:{String(new Date(s.start).getUTCMinutes()).padStart(2, '0')}
                  {!s.available && ' · ' + t('booked')}
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      <section>
        <h2>{t('myAppointments')}</h2>
        {visible.length === 0 ? (
          <p style={{ opacity: 0.7 }}>{t('none')}</p>
        ) : (
          <ul>
            {visible.map((a) => (
              <li key={a.id}>
                {ARABIC_DAYS[new Date(a.slotStart).getDay()]}{' '}
                {new Date(a.slotStart).toLocaleString()} — {a.status}
                {a.status === 'SCHEDULED' && (
                  <button style={{ marginLeft: 8 }} onClick={() => void cancel(a.id)}>
                    {t('cancel')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {message && <p style={{ fontSize: 13 }}>{message === '✓' ? '✓' : message}</p>}
      <button onClick={() => { clearPatientToken(); router.replace('/patient/login'); }}>
        {t('signOut')}
      </button>
    </main>
  );
}
