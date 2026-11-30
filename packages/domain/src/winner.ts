export interface SeatTotals {
  userId: string;
  totalScore: number;
  totalCorrectTimeMs: number;
}

export type Outcome = "win" | "loss" | "draw";

export interface WinnerDecision {
  winnerUserId: string | null;
  outcomes: Record<string, Outcome>;
}

/** Higher total wins. Equal totals: lower correct-time sum wins. Else draw. */
export function decideWinner(a: SeatTotals, b: SeatTotals): WinnerDecision {
  if (a.totalScore !== b.totalScore) {
    const winner = a.totalScore > b.totalScore ? a : b;
    const loser = winner === a ? b : a;
    return {
      winnerUserId: winner.userId,
      outcomes: { [winner.userId]: "win", [loser.userId]: "loss" },
    };
  }
  if (a.totalCorrectTimeMs !== b.totalCorrectTimeMs) {
    const winner = a.totalCorrectTimeMs < b.totalCorrectTimeMs ? a : b;
    const loser = winner === a ? b : a;
    return {
      winnerUserId: winner.userId,
      outcomes: { [winner.userId]: "win", [loser.userId]: "loss" },
    };
  }
  return {
    winnerUserId: null,
    outcomes: { [a.userId]: "draw", [b.userId]: "draw" },
  };
}
