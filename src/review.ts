import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './runs.js';

/**
 * Review-loop bookkeeping.
 *
 * "Iterate until it looks good" has no natural stopping point, and an agent
 * lost in a loop will happily burn tokens forever. The round counter lives on
 * disk so it survives a session restart and cannot be forgotten mid-flight.
 */

export interface ReviewRound {
  round: number;
  at: string;
  findings: number;
  signatures: string[];
}

export interface ReviewState {
  sessionID: string;
  rounds: ReviewRound[];
}

export type ReviewStopReason = 'converged' | 'max-rounds' | 'repeated-findings' | 'continue';

export interface ReviewDecision {
  round: number;
  findings: number;
  maxRounds: number;
  shouldContinue: boolean;
  reason: ReviewStopReason;
  /** Findings that were already reported in the previous round. */
  repeated: string[];
}

export const DEFAULT_MAX_ROUNDS = 2;

function stateFile(sessionID: string): string {
  return join(runsDir(), `${sessionID}.review.json`);
}

export function readReviewState(sessionID: string): ReviewState {
  const file = stateFile(sessionID);
  if (!existsSync(file)) return { sessionID, rounds: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ReviewState;
    return Array.isArray(parsed.rounds) ? parsed : { sessionID, rounds: [] };
  } catch {
    return { sessionID, rounds: [] };
  }
}

function normalize(signature: string): string {
  return signature.trim().toLowerCase();
}

/**
 * Pure decision, separated from disk so it can be tested exhaustively.
 */
export function decideReview(
  previous: ReviewRound[],
  round: number,
  findings: number,
  signatures: string[],
  maxRounds: number,
): ReviewDecision {
  const current = signatures.map(normalize).filter(Boolean);
  const last = previous[previous.length - 1];
  const previousSignatures = new Set((last?.signatures ?? []).map(normalize));
  const repeated = current.filter((signature) => previousSignatures.has(signature));

  const base = { round, findings, maxRounds, repeated };

  if (findings <= 0) {
    return { ...base, shouldContinue: false, reason: 'converged' };
  }
  if (repeated.length > 0) {
    return { ...base, shouldContinue: false, reason: 'repeated-findings' };
  }
  if (round >= maxRounds) {
    return { ...base, shouldContinue: false, reason: 'max-rounds' };
  }
  return { ...base, shouldContinue: true, reason: 'continue' };
}

export function recordReview(
  sessionID: string,
  findings: number,
  signatures: string[] = [],
  maxRounds: number = DEFAULT_MAX_ROUNDS,
): ReviewDecision {
  const state = readReviewState(sessionID);
  const round = state.rounds.length + 1;
  const decision = decideReview(state.rounds, round, findings, signatures, maxRounds);

  // A converged round is not a real round: it found nothing, so it must not
  // consume the budget for the next attempt.
  if (decision.reason !== 'converged') {
    state.rounds.push({
      round,
      at: new Date().toISOString(),
      findings,
      signatures: signatures.slice(),
    });
    writeFileSync(stateFile(sessionID), JSON.stringify(state, null, 2));
  }

  return decision;
}

export function reviewSummary(state: ReviewState): string {
  if (state.rounds.length === 0) return 'no review rounds yet';
  return state.rounds
    .map((round) => `r${round.round}: ${round.findings} hallazgo(s)`)
    .join(' · ');
}
