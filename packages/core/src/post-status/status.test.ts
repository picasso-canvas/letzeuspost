import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODES,
  checkStatusMove,
  POST_STATUS_MOVES,
  POST_STATUSES,
  type ApprovalMode,
  type PostStatus,
} from './status.ts';

/**
 * §11's statuses and paths, written out again here by hand, so the machine is checked against the plan and not
 * against itself. For each move: the approval modes it belongs to ('any' when every brand's posts take it).
 * - Generating → Needs a fix (fit or QC failed; §08, §09) or Failed (a crash or a final refusal; §08, §13, §22).
 * - QC passes: mode None → Approved; Agency and Agency then client → In review (§11's table).
 * - Agency: In review → Approved (an editor approves).
 * - Agency then client: In review → With client (sent) → Approved (the client approves, or an Owner or Admin on the
 *   client's behalf) or Changes requested → With client (the editor edits and resends).
 * - Approved → Exported (§11's path, §12: the export marks them).
 * - An edit bigger than a small fix sends an approved post back to whoever approved it: In review in Agency mode,
 *   With client in Agency then client mode (§11 Editing after approval).
 * - Retry (§04 States and messages, Inbox "Needs a fix": open, retry): Failed and Needs a fix → Generating.
 */
const SECTION_11: Record<string, readonly ApprovalMode[] | 'any'> = {
  'generating>needs-fix': 'any',
  'generating>failed': 'any',
  'generating>approved': ['none'],
  'generating>in-review': ['agency', 'agency-then-client'],
  'in-review>approved': ['agency'],
  'in-review>with-client': ['agency-then-client'],
  'with-client>approved': ['agency-then-client'],
  'with-client>changes-requested': ['agency-then-client'],
  'changes-requested>with-client': ['agency-then-client'],
  'approved>exported': 'any',
  'approved>in-review': ['agency'],
  'approved>with-client': ['agency-then-client'],
  'needs-fix>generating': 'any',
  'failed>generating': 'any',
};

const MODES: readonly (ApprovalMode | null)[] = [...APPROVAL_MODES, null];

describe('the post statuses', () => {
  it('are §11’s eight, with Approved and Exported among them', () => {
    expect([...POST_STATUSES]).toEqual([
      'generating',
      'needs-fix',
      'in-review',
      'with-client',
      'changes-requested',
      'approved',
      'exported',
      'failed',
    ]);
    expect([...APPROVAL_MODES]).toEqual(['none', 'agency', 'agency-then-client']);
  });

  it('move only along §11’s paths, in the modes each belongs to', () => {
    const listed = Object.fromEntries(
      POST_STATUS_MOVES.map((move) => [`${move.from}>${move.to}`, move.modes]),
    );
    expect(listed).toEqual(SECTION_11);
    expect(POST_STATUS_MOVES).toHaveLength(Object.keys(SECTION_11).length);
  });
});

describe('checkStatusMove({ from, to, mode })', () => {
  it('allows each §11 move in its modes, and refuses it in every other mode', () => {
    for (const [pair, modes] of Object.entries(SECTION_11)) {
      const [from, to] = pair.split('>') as [PostStatus, PostStatus];
      for (const mode of MODES) {
        const allowed = modes === 'any' || (mode !== null && modes.includes(mode));
        expect(checkStatusMove({ from, to, mode }).ok, `${pair} in ${String(mode)}`).toBe(allowed);
      }
    }
  });

  it('refuses every move §11 doesn’t list, in every mode, with a reason', () => {
    for (const from of POST_STATUSES) {
      for (const to of POST_STATUSES) {
        if (Object.hasOwn(SECTION_11, `${from}>${to}`)) continue;
        for (const mode of MODES) {
          const answer = checkStatusMove({ from, to, mode });
          expect(answer.ok, `${from}>${to} in ${String(mode)}`).toBe(false);
          if (!answer.ok) expect(answer.reason).toMatch(/\S/);
        }
      }
    }
  });

  it('never lets a post that isn’t Approved become Exported', () => {
    const notApproved = POST_STATUSES.filter((each) => each !== 'approved' && each !== 'exported');
    expect(notApproved).toHaveLength(6);
    for (const from of notApproved) {
      for (const mode of MODES) {
        expect(checkStatusMove({ from, to: 'exported', mode })).toEqual({
          ok: false,
          reason: 'Only an approved post can be exported',
        });
      }
    }
    expect(checkStatusMove({ from: 'exported', to: 'exported', mode: 'none' })).toEqual({
      ok: false,
      reason: 'The post is already Exported',
    });
    expect(checkStatusMove({ from: 'approved', to: 'exported', mode: 'agency' })).toEqual({
      ok: true,
    });
  });

  it('keeps a post from skipping review: in Agency mode QC can’t approve it, and the client’s step can’t be skipped', () => {
    expect(checkStatusMove({ from: 'generating', to: 'approved', mode: 'agency' })).toEqual({
      ok: false,
      reason: 'A post can go from Generating to Approved only in approval mode None',
    });
    expect(
      checkStatusMove({ from: 'in-review', to: 'approved', mode: 'agency-then-client' }),
    ).toEqual({
      ok: false,
      reason: 'A post can go from In review to Approved only in approval mode Agency',
    });
  });

  it('refuses a mode-bound move while the brand has no approval mode yet', () => {
    expect(checkStatusMove({ from: 'generating', to: 'in-review', mode: null })).toEqual({
      ok: false,
      reason:
        'A post can go from Generating to In review only in approval mode Agency or Agency then client',
    });
    expect(checkStatusMove({ from: 'generating', to: 'needs-fix', mode: null })).toEqual({
      ok: true,
    });
  });

  it('refuses staying put, and a status or mode it doesn’t know (as read from a database row)', () => {
    expect(checkStatusMove({ from: 'approved', to: 'approved', mode: 'none' })).toEqual({
      ok: false,
      reason: 'The post is already Approved',
    });
    expect(
      checkStatusMove({ from: 'generating', to: 'published' as PostStatus, mode: 'none' }),
    ).toEqual({ ok: false, reason: 'Not a post status: published' });
    expect(
      checkStatusMove({ from: 'toString' as PostStatus, to: 'approved', mode: 'none' }),
    ).toEqual({ ok: false, reason: 'Not a post status: toString' });
    expect(
      checkStatusMove({ from: 'generating', to: 'approved', mode: 'auto' as ApprovalMode }),
    ).toEqual({ ok: false, reason: 'Not an approval mode: auto' });
  });
});
