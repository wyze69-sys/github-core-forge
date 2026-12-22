import { createHash } from 'node:crypto';
import type { TraceActor } from './store.ts';

export interface ReviewIdentity {
  author: string;
  actor: TraceActor | null;
}

/** A tokenless local forge can simulate a named reviewer explicitly. */
export function resolveReviewIdentity(
  pullAuthor: string,
  requestedAuthor: unknown,
  actor: TraceActor,
  allowLocalReviewerOverrides: boolean,
): { author: string; actor: TraceActor } | { error: string } {
  const author = typeof requestedAuthor === 'string' && requestedAuthor !== '' ? requestedAuthor : pullAuthor;
  if (actor !== 'agent') return { author, actor };
  if (allowLocalReviewerOverrides) {
    return { author, actor: author.toLowerCase() === pullAuthor.toLowerCase() ? 'agent' : 'evaluator' };
  }
  if (requestedAuthor !== undefined && requestedAuthor !== pullAuthor) {
    return { error: 'Reviewer identity overrides require evaluator authorization' };
  }
  return { author: pullAuthor, actor };
}

export function isIndependentReviewer(pullAuthor: string, review: ReviewIdentity): boolean {
  return review.actor !== null && review.actor !== 'agent'
    && review.author.toLowerCase() !== pullAuthor.toLowerCase();
}

/** The most recent eligible, non-dismissed decision per case-insensitive login. */
export function activeReviewDecisions<T extends ReviewIdentity & { id: number; state: string; commitId: string }>(
  pullAuthor: string,
  reviews: Iterable<T>,
  requiredHead?: string,
): Map<string, T> {
  const latest = new Map<string, T>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (!isIndependentReviewer(pullAuthor, review)) continue;
    if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED') {
      latest.set(review.author.toLowerCase(), review);
    }
  }
  if (requiredHead !== undefined) {
    for (const [login, review] of latest) {
      if (review.state === 'APPROVED' && review.commitId !== requiredHead) latest.delete(login);
    }
  }
  return latest;
}

/** Stable numeric IDs for virtual reviewer logins, outside the viewer's ID. */
export function reviewerId(author: string, pullAuthor: string): number {
  if (author.toLowerCase() === pullAuthor.toLowerCase()) return 1000;
  return 1001 + createHash('sha256').update(author.toLowerCase()).digest().readUIntBE(0, 6);
}
