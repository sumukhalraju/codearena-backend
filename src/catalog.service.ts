import { Injectable } from "@nestjs/common";
import { ApiError } from "./api-error";
import { PrismaService } from "./prisma.service";

@Injectable()
export class CatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async leaderboard(limit: number) {
    const take = Math.min(100, Math.max(1, limit || 100));
    const users = await this.prisma.user.findMany({
      orderBy: [{ rating: "desc" }, { username: "asc" }],
      take,
      select: { username: true, displayName: true, rating: true, wins: true, losses: true, draws: true },
    });
    return { items: users.map((user, index) => ({ rank: index + 1, ...user })) };
  }

  async profile(username: string) {
    const user = await this.prisma.user.findUnique({ where: { username: username.toLowerCase() } });
    if (!user) throw new ApiError(404, "NOT_FOUND", "Player not found.");
    const recent = await this.history(user.id, null, 5);
    return {
      username: user.username,
      displayName: user.displayName,
      rating: user.rating,
      wins: user.wins,
      losses: user.losses,
      draws: user.draws,
      ratedMatches: user.ratedMatches,
      joinedAt: user.createdAt.toISOString(),
      recentMatches: recent.items,
    };
  }

  async history(userId: string, cursor: string | null, limit: number) {
    const take = Math.min(100, Math.max(1, limit || 20));
    const rows = await this.prisma.matchPlayer.findMany({
      where: {
        userId,
        match: {
          status: { in: ["final", "void"] },
          ...(cursor ? { createdAt: { lt: new Date(cursor) } } : {}),
        },
      },
      include: {
        match: {
          include: {
            players: { include: { user: true } },
            ratingEvents: { where: { userId } },
          },
        },
      },
      orderBy: { match: { createdAt: "desc" } },
      take,
    });
    const items = rows.map((row) => {
      const opponent = row.match.players.find((player) => player.userId !== userId);
      const event = row.match.ratingEvents[0];
      return {
        matchId: row.matchId,
        playedAt: row.match.createdAt.toISOString(),
        language: row.match.language,
        difficulty: row.match.difficulty,
        rated: row.match.status === "void" ? false : row.match.rated,
        outcome: row.outcome,
        score: row.totalScore,
        opponentScore: opponent?.totalScore ?? 0,
        opponentUsername: opponent?.user.username ?? "unknown",
        ratingDelta: event ? event.delta : null,
      };
    });
    const last = rows[rows.length - 1];
    return {
      items,
      nextCursor: rows.length === take && last ? last.match.createdAt.toISOString() : null,
    };
  }
}
