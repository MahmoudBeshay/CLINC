'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import {
  ApiError,
  clearPatientToken,
  getPatientToken,
  patientApiFetch,
} from '@/lib/patient-api';
import { PatientThread, createChatClient } from '@/lib/chat-api';
import ChatThread from '@/components/chat-thread';

/**
 * Patient chat (Phase 3, Task 14, workflow W6): single-thread page — the
 * patient's own thread (GET /chat/me, lazily created on first use, R11) in
 * the shared ChatThread view (WS live updates, typing, file attach).
 */
export default function PatientChatPage() {
  const { t } = useI18n();
  const router = useRouter();

  const [thread, setThread] = useState<PatientThread | null>(null);
  const [loadError, setLoadError] = useState(false);

  const client = useMemo(
    () => createChatClient({ fetchJson: patientApiFetch, getToken: getPatientToken }),
    []
  );

  useEffect(() => {
    if (!getPatientToken()) {
      router.replace('/patient/login');
      return;
    }
    (async () => {
      try {
        setThread(await client.myThread());
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearPatientToken();
          router.replace('/patient/login');
          return;
        }
        setLoadError(true);
      }
    })();
  }, [router, client]);

  if (loadError) {
    return (
      <div className="page">
        <div className="card">
          <p className="text-danger">{t('errorOccurred')}</p>
        </div>
      </div>
    );
  }
  if (!thread) {
    return (
      <div className="page">
        <p className="muted">{t('loading')}</p>
      </div>
    );
  }

  return (
    <main className="page">
      <ChatThread
        threadId={thread.threadId}
        token={getPatientToken() ?? ''}
        client={client}
        selfIsStaff={false}
        header={
          <h2 className="card-title">
            {t('threadWith')} {t('frontDesk')}
          </h2>
        }
      />
    </main>
  );
}
