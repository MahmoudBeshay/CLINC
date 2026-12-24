/**
 * Tiny chat WebSocket helper (Phase 3, Task 14, ADR-0007). Native
 * WebSocket only — no library.
 *
 * Handshake auth (R13): the access JWT travels in Sec-WebSocket-Protocol as
 * `access.<jwt>`; the gateway closes with 4401 on any verification failure.
 * Wire format is JSON `{ event, data }` both ways.
 *
 * Reconnect: on `close` the socket retries with a 3s backoff, up to 5 tries;
 * after that it gives up and reports `connection_lost` — the page falls back
 * to a manual reload (REST keeps working in the meantime). A 4401 close
 * (auth failure) is terminal: retrying with the same token can never
 * succeed, so the socket reports `unauthorized` immediately and does not
 * retry.
 */
export const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:3001/api/v1/ws';

const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 3000;

export interface ChatSocket {
  /** Send one wire frame `{ event, data }`. No-op until (re)connected. */
  send(event: string, data: Record<string, unknown>): void;
  /** Close permanently (no reconnect). */
  close(): void;
}

/**
 * Open the chat socket. `onMsg` receives every parsed frame as
 * (event, data); `onErr` receives server `chat:error` codes AND the local
 * `'connection_lost'` code once retries are exhausted, plus `'unauthorized'`
 * when the gateway closes with 4401 (auth failure — no retry is attempted).
 * The optional `onOpen` fires every time the socket (re)opens — callers re-join
 * their thread there, because the server drops all rooms on close.
 */
export function connect(
  token: string,
  onMsg: (event: string, data: unknown) => void,
  onErr: (code: string) => void,
  onOpen?: () => void,
): ChatSocket {
  let socket: WebSocket | null = null;
  let attempts = 0;
  let retryTimer: number | null = null;
  let manualClose = false;

  function open(): void {
    socket = new WebSocket(WS_URL, ['access.' + token]);
    socket.onopen = () => {
      attempts = 0;
      onOpen?.();
    };
    socket.onmessage = (e: MessageEvent) => {
      try {
        const frame = JSON.parse(String(e.data)) as { event?: unknown; data?: unknown };
        if (typeof frame.event === 'string') onMsg(frame.event, frame.data ?? null);
      } catch {
        /* non-JSON frame: ignore */
      }
    };
    socket.onerror = () => {
      /* the close event follows and drives the retry logic */
    };
    socket.onclose = (e: CloseEvent) => {
      if (manualClose) return;
      if (e.code === 4401) {
        // Auth failed (R13): the access token is invalid or expired —
        // retrying with the same token can never succeed, so take the
        // terminal error path now instead of burning the 3s x 5 budget.
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        onErr('unauthorized');
        return;
      }
      attempts += 1;
      if (attempts > MAX_RETRIES) {
        onErr('connection_lost');
        return;
      }
      retryTimer = window.setTimeout(open, RETRY_DELAY_MS);
    };
  }

  open();

  return {
    send(event, data) {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ event, data }));
      }
    },
    close() {
      manualClose = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      socket?.close();
    },
  };
}
