'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { ApiError, StaffMe, apiFetch, getAccessToken } from '@/lib/api';
import { ThreadListItem, createChatClient } from '@/lib/chat-api';
import ChatThread from '@/components/chat-thread';

/**
 * Staff chat inbox (Phase 3, Task 14, workflow W6): branch-scoped thread
 * list (last preview + time) from GET /chat/threads, and the selected
 * thread in a shared ChatThread view (WS live updates, typing, file
 * attach). Role gating is UX only (docs/02-roles-permissions.md: SA/BA/REC;
 * DOC gets 403 from the API and sees the error box).
 */
export default function StaffChatPage() {
  const { t, locale } = useI18n();
  const router = useRouter();

  const [me, setMe] = useState<StaffMe | null>(null);
  const [loadError, setLoadError] = useState<'forbidden' | 'error' | null>(null);
  const [threads, setThreads] = useState<ThreadListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const client = useMemo(
    () => createChatClient({ fetchJson: apiFetch, getToken: getAccessToken }),
    []
  );

  const loadThreads = useCallback(async () => {
    try {
      const list = await client.threads();
      setThreads(list);
      setSelectedId((cur) => cur ?? list[0]?.threadId ?? null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setLoadError('forbidden');
      else setLoadError('error');
    }
  }, [client]);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        setMe(await apiFetch<StaffMe>('/auth/staff/me'));
        await loadThreads();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          router.replace('/staff/login');
          return;
        }
        setLoadError('error');
      }
    })();
  }, [router, loadThreads]);

  const timeFmt = (iso: string): string =>
    new Date(iso).toLocaleTimeString(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    });

  if (!me) {
    return (
      <div className="page">
        <p className="muted">{t('loading')}</p>
      </div>
    );
  }
  if (loadError === 'forbidden') {
    return (
      <div className="page">
        <div className="card">
          <p className="text-danger">{t('accessDenied')}</p>
        </div>
      </div>
    );
  }
  if (loadError === 'error') {
    return (
      <div className="page">
        <div className="card">
          <p className="text-danger">{t('errorOccurred')}</p>
        </div>
      </div>
    );
  }

  const selected = threads.find((th) => th.threadId === selectedId) ?? null;

  return (
    <main className="page page-wide">
      <div style={{ display: 'flex', gap: 'var(--space-4)', flexWrap: 'wrap', alignItems: 'stretch' }}>
        <section className="card" style={{ flex: '1 1 280px', minWidth: 280, maxWidth: 380 }}>
          <h2 className="card-title">{t('inbox')}</h2>
          {threads.length === 0 ? (
            <p className="muted">{t('noThreads')}</p>
          ) : (
            <ul style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
              {threads.map((th) => (
                <li key={th.threadId}>
                  <button
                    className="btn"
                    onClick={() => setSelectedId(th.threadId)}
                    style={{
                      width: '100%',
                      justifyContent: 'start',
                      textAlign: 'start',
                      flexDirection: 'column',
                      alignItems: 'stretch',
                      borderColor: selectedId === th.threadId ? 'var(--color-primary)' : undefined,
                    }}
                  >
                    <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <strong>{th.patientNameAr}</strong>
                      <span className="tiny muted">
                        {th.lastMessageAt ? timeFmt(th.lastMessageAt) : ''}
                      </span>
                    </span>
                    <span className="tiny muted" dir="ltr">
                      {th.mobile}
                    </span>
                    <span className="small muted">{th.lastPreview ?? '—'}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div style={{ flex: '2 1 420px', minWidth: 320 }}>
          {selected ? (
            <ChatThread
              key={selected.threadId}
              threadId={selected.threadId}
              token={getAccessToken() ?? ''}
              client={client}
              selfIsStaff
              header={<h2 className="card-title">{selected.patientNameAr}</h2>}
            />
          ) : (
            <section className="card">
              <p className="muted">{t('selectThread')}</p>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
