/**
 * Chat API client (Phase 3, Task 14). REST shapes mirror
 * apps/api/src/chat/{chat.service,chat.dto,chat-files.controller}.ts exactly;
 * WS wire types mirror chat.gateway.ts. Portal-agnostic: the caller injects
 * the portal's JSON fetch wrapper (staff apiFetch / patient patientApiFetch)
 * and its token getter — both portals share the same API base URL.
 */
import { API_URL, ApiError } from './api';

/** GET /chat/threads row (staff inbox; lastPreview is '[file]' when the last message carries files). */
export interface ThreadListItem {
  threadId: string;
  patientNameAr: string;
  mobile: string;
  lastMessageAt: string | null;
  lastPreview: string | null;
}

/** GET /chat/me (patient's own thread, created lazily on first use). */
export interface PatientThread {
  threadId: string;
  createdAt: string;
}

/** Message file attachment (presigned `url` is null when storage is unavailable). */
export interface ChatMessageFile {
  id: string;
  name: string | null;
  contentType: string;
  bytes: number;
  url: string | null;
}

/** MessageDto. The one-shot auto-reply has autoReply=true and senderId=null. */
export interface ChatMessage {
  id: string;
  threadId: string;
  senderType: 'PATIENT' | 'STAFF';
  senderId: string | null;
  autoReply: boolean;
  body: string;
  createdAt: string;
  files: ChatMessageFile[];
}

/** POST /chat/threads/{id}/messages body — at least one of body/files (else 422 chat_message_empty). */
export interface SendChatInput {
  /** 1..4000 chars. */
  body?: string;
  /** Attachments previously uploaded via requestUpload + presigned PUT. */
  files?: { fileKey: string; contentType: string; bytes: number; name?: string }[];
}

/** POST /chat/files response — upload the file to uploadUrl (PUT) before sending. */
export interface UploadResult {
  fileKey: string;
  uploadUrl: string;
  expiresIn: number;
}

/**
 * WS wire payloads ({ event, data } frames from chat.gateway.ts).
 * Events: chat:join -> chat:joined / chat:error, chat:send -> chat:msg
 * (room broadcast, includes the sender), chat:typing relay (excludes the
 * sender), chat:thread (staff room, new thread's first message — the client
 * refetches its thread list; visibility filtering stays server-side),
 * errors as chat:error { code } with the REST envelope codes.
 */
export interface WsJoinedData {
  threadId: string;
}
export interface WsMsgData {
  threadId: string;
  message: ChatMessage;
}
export interface WsThreadData {
  threadId: string;
  /** The thread's creator branch; null for SA-only threads (R11). */
  branchId: string | null;
}
export interface WsTypingData {
  threadId: string;
  from: string;
}
export interface WsErrorData {
  code: string;
}

export interface ChatClient {
  /** Staff inbox (SA/BA/REC; DOC 403). */
  threads(): Promise<ThreadListItem[]>;
  /** Patient's own thread (lazy create). */
  myThread(): Promise<PatientThread>;
  /** Thread messages, oldest-first within the page (page 1 = conversation start). */
  messages(threadId: string): Promise<ChatMessage[]>;
  /** Send a message — returns the created MessageDto. */
  send(threadId: string, input: SendChatInput): Promise<ChatMessage>;
  /** Multipart POST /chat/files -> presigned-PUT credentials (503 storage_unavailable when S3 is off). */
  requestUpload(file: File): Promise<UploadResult>;
}

/** JSON fetch wrapper shape shared by staff apiFetch and patient patientApiFetch. */
type JsonFetcher = <T>(path: string, init?: RequestInit) => Promise<T>;

export function createChatClient(opts: {
  fetchJson: JsonFetcher;
  getToken: () => string | null;
}): ChatClient {
  const { fetchJson, getToken } = opts;

  return {
    threads() {
      return fetchJson<{ data: ThreadListItem[] }>('/chat/threads').then((r) => r.data);
    },
    myThread() {
      return fetchJson<{ data: PatientThread }>('/chat/me').then((r) => r.data);
    },
    messages(threadId: string) {
      return fetchJson<{ data: ChatMessage[] }>(`/chat/threads/${threadId}/messages`).then(
        (r) => r.data
      );
    },
    send(threadId: string, input: SendChatInput) {
      return fetchJson<{ data: ChatMessage }>(`/chat/threads/${threadId}/messages`, {
        method: 'POST',
        body: JSON.stringify(input),
      }).then((r) => r.data);
    },
    async requestUpload(file: File) {
      // Multipart: no Content-Type header (the browser sets the boundary).
      const token = getToken();
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(`${API_URL}/chat/files`, {
        method: 'POST',
        body: form,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        let code: string | undefined;
        try {
          code = (await res.json())?.error?.code;
        } catch {
          /* non-JSON error body */
        }
        throw new ApiError(res.status, code);
      }
      const body = (await res.json()) as { data: UploadResult };
      return body.data;
    },
  };
}

/**
 * Second half of the presigned-PUT upload flow (ADR-0008): the browser
 * uploads the bytes directly to object storage. The Content-Type MUST match
 * the one the presign was minted with, or S3 rejects the request.
 */
export async function putToPresigned(uploadUrl: string, file: File): Promise<void> {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    body: file,
    headers: { 'Content-Type': file.type },
  });
  if (!res.ok) throw new ApiError(res.status, 'upload_failed');
}
