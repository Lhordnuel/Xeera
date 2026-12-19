/**
 * A short "thinking" beat before a reply appears. Very fast model or tool
 * answers otherwise pop in instantly and feel mechanical; holding the animated
 * working row for a moment makes Xeera feel like she actually read and
 * considered the message. Real work that takes longer is not delayed.
 */
export function replyPaceMs(replyText: string): number {
  const chars = replyText.trim().length;
  // Roughly 1.1s for a one-word reply up to 2.3s for a long answer.
  return 1100 + Math.min(1200, Math.ceil(chars * 3));
}

/** How much of the pace still remains after `elapsedMs` of real work. */
export function remainingPaceMs(targetMs: number, elapsedMs: number): number {
  return Math.max(0, targetMs - elapsedMs);
}

export function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
