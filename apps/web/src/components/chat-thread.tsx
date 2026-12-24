'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/lib/language-provider';
import { ApiError } from '@/lib/api';
import {
  ChatClient,
  ChatMessage,
  putToPresigned,
  SendChatInput,
  WsErrorData,
  WsMsgData,
  WsTypingData,
} from '@/lib/chat-api';
import { ChatSocket, connect } from '@/lib/ws';
import type { MessageKey } from '@/lib/i18n';

interface PendingFile {
  fileKey: string;
  contentType: string;
  bytes: number;
  name: string;
}

interface ChatThreadProps {
  threadId: string;
  /** Portal access token — the WS handshake uses `access.<jwt>` (R13). */
  token: string;
  /** Portal-specific REST client (staff or patient fetch wrapper injected). */
  client: ChatClient;
  /** true = staff view (patient bubbles start side, staff end side). */
  selfIsStaff: boolean;
  /** Optional heading above the bubbles (e.g. patient name). */
  header?: React.ReactNode;
}

/** Allowlist mirrors the API upload allowlist (pdf/png/jpeg/webp). */
const ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp';

const TYPING_HIDE_MS = 3000;
const TYPING_SEND_DELAY_MS = 1000;

function isWsMsg(d: unknown): d is WsMsgData {
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof (d as WsMsgData).threadId === 'string' &&
    typeof (d as WsMsgData).message === 'object' &&
    (d as WsMsgData).message !== null
  );
}

function isWsTyping(d: unknown): d is WsTypingData {
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof (d as WsTypingData).threadId === 'string' &&
    typeof (d as WsTypingData).from === 'string'
  );
}

function isWsError(d: unknown): d is WsErrorData {
  return typeof d === 'object' && d !== null && typeof (d as WsErrorData).code === 'string';
}

function codeOf(err: unknown): string | undefined {
  return err instanceof ApiError ? err.code : undefined;
}

/** REST envelope / WS chat:error code -> user-facing i18n key. */
function errorKey(code: string | undefined): MessageKey {
  switch (code) {
    case 'storage_unavailable':
      return 'storageUnavailable';
    case 'thread_not_found':
      return 'threadNotFound';
    case 'upload_type_not_allowed':
    case 'upload_too_large':
    case 'upload_failed':
      return 'uploadFailed';
    default:
      return 'errorOccurred';
  }
}

/**
 * Shared chat thread view + composer (Phase 3, Task 14). Used by the staff
 * inbox (selfIsStaff) and the patient single-thread page. Messages are sent
 * over REST (POST /chat/threads/{id}/messages); the WS connection provides
 * live chat:msg appends (deduped by id — the room broadcast also reaches the
 * sender) and the ephemeral chat:typing hint. File attach: picker ->
 * POST /chat/files -> presigned PUT -> send with files[].
 */
export default function ChatThread({ threadId, token, client, selfIsStaff, header }: ChatThreadProps) {
  const { t, locale } = useI18n();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [typing, setTyping] = useState(false);
  const [wsDown, setWsDown] = useState(false);

  const wsRef = useRef<ChatSocket | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const typingHideTimer = useRef<number | null>(null);
  const typingSendTimer = useRef<number | null>(null);

  const appendMessage = useCallback((msg: ChatMessage) => {
    setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
  }, []);

  const showTyping = useCallback(() => {
    setTyping(true);
    if (typingHideTimer.current !== null) window.clearTimeout(typingHideTimer.current);
    typingHideTimer.current = window.setTimeout(() => setTyping(false), TYPING_HIDE_MS);
  }, []);

  // Socket + initial load: one connection per (thread, token). The server
  // drops all rooms on close, so we re-join on EVERY open.
  useEffect(() => {
    setMessages([]);
    setTyping(false);
    setWsDown(false);
    setError(null);
    setPendingFiles([]);

    const sock = connect(
      token,
      (event, data) => {
        if (event === 'chat:msg') {
          if (isWsMsg(data) && data.threadId === threadId) appendMessage(data.message);
          return;
        }
        if (event === 'chat:typing') {
          if (isWsTyping(data) && data.threadId === threadId) showTyping();
          return;
        }
        if (event === 'chat:error' && isWsError(data)) setError(errorKey(data.code));
        // chat:joined needs no local state beyond a successful join.
      },
      (code) => {
        // 'connection_lost' is the helper's own code after 5 failed retries.
        if (code === 'connection_lost') setWsDown(true);
        else setError(errorKey(code));
      },
      () => sock.send('chat:join', { threadId })
    );
    wsRef.current = sock;

    client
      .messages(threadId)
      .then(setMessages)
      .catch((err: unknown) => setError(errorKey(codeOf(err))));

    return () => {
      sock.close();
      wsRef.current = null;
      if (typingHideTimer.current !== null) window.clearTimeout(typingHideTimer.current);
      if (typingSendTimer.current !== null) window.clearTimeout(typingSendTimer.current);
    };
  }, [threadId, token, client, appendMessage, showTyping]);

  // Follow the newest message.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, typing]);

  function onTextChange(value: string) {
    setText(value);
    // Debounced typing hint: emit once input has been quiet for 1s.
    if (typingSendTimer.current !== null) window.clearTimeout(typingSendTimer.current);
    typingSendTimer.current = window.setTimeout(() => {
      wsRef.current?.send('chat:typing', { threadId });
    }, TYPING_SEND_DELAY_MS);
  }

  async function send(): Promise<void> {
    const body = text.trim();
    if (busy || (!body && pendingFiles.length === 0)) return;
    setBusy(true);
    setError(null);
    try {
      const input: SendChatInput = {};
      if (body) input.body = body;
      if (pendingFiles.length > 0) input.files = pendingFiles;
      const msg = await client.send(threadId, input);
      appendMessage(msg);
      setText('');
      setPendingFiles([]);
    } catch (err) {
      setError(errorKey(codeOf(err)));
    } finally {
      setBusy(false);
    }
  }

  async function onFilePicked(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      // presigned-PUT flow: credentials first, then upload bytes directly
      // to object storage (ADR-0008), then the file is referenceable by key.
      const up = await client.requestUpload(file);
      await putToPresigned(up.uploadUrl, file);
      setPendingFiles((p) => [
        ...p,
        { fileKey: up.fileKey, contentType: file.type, bytes: file.size, name: file.name },
      ]);
    } catch (err) {
      setError(errorKey(codeOf(err)));
    }
  }

  const timeFmt = (iso: string): string =>
    new Date(iso).toLocaleTimeString(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    });

  const mine = (m: ChatMessage): boolean =>
    m.senderType === (selfIsStaff ? 'STAFF' : 'PATIENT');

  return (
    <section className="card">
      {header}
      <div
        ref={scrollRef}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-2)',
          maxHeight: 420,
          overflowY: 'auto',
          background: 'var(--color-bg)',
          border: '1px solid var(--color-border)',
          borderRadius: 'var(--radius)',
          padding: 'var(--space-3)',
          marginBottom: 'var(--space-3)',
        }}
      >
        {messages.map((m) => {
          const my = mine(m);
          return (
            <div
              key={m.id}
              style={{
                alignSelf: my ? 'flex-end' : 'flex-start',
                maxWidth: '85%',
                background: m.autoReply
                  ? 'var(--color-warn-bg)'
                  : my
                    ? 'var(--color-primary)'
                    : 'var(--color-surface)',
                color: my && !m.autoReply ? '#fff' : 'var(--color-text)',
                border: m.autoReply ? '1px dashed var(--color-warn)' : '1px solid var(--color-border)',
                borderRadius: 'var(--radius)',
                padding: 'var(--space-2) var(--space-3)',
              }}
            >
              {m.autoReply && (
                <div className="tiny" style={{ fontWeight: 700, marginBottom: 2 }}>
                  {t('autoReply')}
                </div>
              )}
              {m.body && (
                <p style={{ whiteSpace: 'pre-wrap' }}>
                  {m.autoReply && m.body.includes('\n') ? m.body.split('\n').map((line, i) => (
                    <span key={i}>
                      {i > 0 && <br />}
                      {line}
                    </span>
                  )) : m.body}
                </p>
              )}
              {m.files.map((f) => (
                <div key={f.id} className="small">
                  {f.url ? (
                    <a
                      href={f.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: my && !m.autoReply ? '#fff' : 'var(--color-primary)' }}
                    >
                      {f.name ?? t('file')}
                    </a>
                  ) : (
                    <span className="muted">{f.name ?? t('file')}</span>
                  )}
                </div>
              ))}
              <div className="tiny" style={{ opacity: 0.7, marginTop: 2 }}>
                {timeFmt(m.createdAt)}
              </div>
            </div>
          );
        })}
        {typing && <span className="small muted">{t('typing')}</span>}
      </div>

      {wsDown && (
        <p className="small" style={{ color: 'var(--color-warn)', marginBottom: 'var(--space-2)' }}>
          {t('connectionLost')}{' '}
          <button className="btn" onClick={() => window.location.reload()}>
            {t('reloadPage')}
          </button>
        </p>
      )}
      {error && (
        <p className="small text-danger" style={{ marginBottom: 'var(--space-2)' }}>
          {t(error)}
        </p>
      )}
      {pendingFiles.length > 0 && (
        <p className="small muted" style={{ marginBottom: 'var(--space-2)' }}>
          {t('file')}: {pendingFiles.map((f) => f.name).join(', ')}
        </p>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}
      >
        <label className="btn" htmlFor={`attach-${threadId}`}>
          {t('attachFile')}
          <input
            id={`attach-${threadId}`}
            type="file"
            accept={ACCEPT}
            style={{ display: 'none' }}
            onChange={(e) => void onFilePicked(e)}
          />
        </label>
        <input
          className="input"
          style={{ flex: 1, minWidth: 200 }}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          placeholder={t('typeMessage')}
          maxLength={4000}
        />
        <button className="btn btn-primary" type="submit" disabled={busy}>
          {t('send')}
        </button>
      </form>
    </section>
  );
}
