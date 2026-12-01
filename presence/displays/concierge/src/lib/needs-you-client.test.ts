import { describe, expect, it, vi } from 'vitest';
import { inboxHref, parseInboxFilters, postReviewVerdict } from './needs-you-client';

const request = vi.hoisted(() => vi.fn());
vi.mock('./front-desk-fetch', () => ({ frontDeskFetch: request }));

it.each([
  ['api.outcome_requirements', 'api.outcome_requirements'],
  ['private diagnostic', 'verdict_failed'],
])('maps review failure %s without exposing server prose', async (code, expected) => {
  request.mockResolvedValueOnce(
    Response.json({ code, error: 'internal server details' }, { status: 409 })
  );
  await expect(postReviewVerdict('INBOX-1', 'accepted')).rejects.toThrow(expected);
});

describe('inbox URL filter state', () => {
  it('reads known reasons and the overdue flag, ignoring anything else', () => {
    expect(parseInboxFilters(new URLSearchParams('reason=approval&overdue=1'))).toEqual({
      reason: 'approval',
      overdue: true,
    });
    expect(parseInboxFilters(new URLSearchParams('reason=everything&overdue=yes'))).toEqual({
      overdue: false,
    });
  });

  it('writes filters back and keeps the shell scope in the query', () => {
    expect(inboxHref({ reason: 'review', overdue: true })).toBe('/inbox?reason=review&overdue=1');
    expect(inboxHref({ overdue: false }, new URLSearchParams('tenant=famao-ai&reason=x'))).toBe(
      '/inbox?tenant=famao-ai'
    );
  });
});
