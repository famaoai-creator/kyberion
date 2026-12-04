/** The calls the page makes. The token travels only in the Authorization header. */
import {
  isAttachmentMediaType,
  MAX_ATTACHMENT_BYTES,
  type AnswerPayload,
  type DialogueDraftSnapshot,
} from './model.js';

export interface ApiResult {
  status: number;
  /** Parsed JSON, or null when the answer was not JSON. */
  body: Record<string, unknown> | null;
}

export type FetchFn = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    cache: 'no-store';
    credentials: 'omit';
    referrerPolicy: 'no-referrer';
  }
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  blob(): Promise<Blob>;
}>;

async function post(
  fetchFn: FetchFn,
  path: string,
  token: string,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  try {
    const response = await fetchFn(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

export function viewAgenda(fetchFn: FetchFn, token: string): Promise<ApiResult> {
  return post(fetchFn, '/api/view', token, {});
}

export function respond(
  fetchFn: FetchFn,
  token: string,
  contentHash: string,
  answers: AnswerPayload[],
  generalQuestion?: string
): Promise<ApiResult> {
  return post(fetchFn, '/api/respond', token, {
    content_hash: contentHash,
    answers,
    ...(generalQuestion ? { general_question: generalQuestion } : {}),
  });
}

/**
 * One image of the agenda as a Blob, or null when it cannot be shown (any
 * failure, a type outside png / jpeg / webp, or more than the size limit).
 */
export async function fetchAttachment(
  fetchFn: FetchFn,
  token: string,
  attachmentId: string
): Promise<Blob | null> {
  try {
    const response = await fetchFn('/api/attachment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ attachment_id: attachmentId }),
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const type = response.headers.get('content-type');
    if (response.status !== 200 || !isAttachmentMediaType(type)) return null;
    const blob = await response.blob();
    if (blob.size === 0 || blob.size > MAX_ATTACHMENT_BYTES) return null;
    // The object URL carries the allowlisted type, never one the bytes suggest.
    return blob.type === type ? blob : new Blob([blob], { type });
  } catch {
    return null;
  }
}

export interface ConverseTurnPayload {
  content_hash: string;
  utterance: string;
  focus_entry_id?: string | null;
  history?: Array<{ role: 'assistant' | 'user'; text: string }>;
  drafts?: DialogueDraftSnapshot[];
}

export function converse(
  fetchFn: FetchFn,
  token: string,
  payload: ConverseTurnPayload
): Promise<ApiResult> {
  return post(fetchFn, '/api/converse', token, {
    content_hash: payload.content_hash,
    utterance: payload.utterance,
    ...(payload.focus_entry_id ? { focus_entry_id: payload.focus_entry_id } : {}),
    ...(payload.history ? { history: payload.history } : {}),
    ...(payload.drafts ? { drafts: payload.drafts } : {}),
  });
}

export function requestLiveSession(fetchFn: FetchFn, token: string): Promise<ApiResult> {
  return post(fetchFn, '/api/live/session', token, {});
}

export async function fetchAvatarExpression(
  fetchFn: FetchFn,
  token: string,
  expression: string
): Promise<Blob | null> {
  try {
    const response = await fetchFn('/api/avatar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ expression }),
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const type = response.headers.get('content-type');
    if (response.status !== 200 || !isAttachmentMediaType(type)) return null;
    const blob = await response.blob();
    if (blob.size === 0 || blob.size > MAX_ATTACHMENT_BYTES) return null;
    return blob.type === type ? blob : new Blob([blob], { type });
  } catch {
    return null;
  }
}
