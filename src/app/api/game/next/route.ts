import { generateSoloRound, SOLO_GRACE_MS, SOLO_TIME_MS } from "@/lib/game";
import { getDb } from "@/server/db";
import { isSessionId, json, rateLimited, readJson } from "@/server/http";

type Run = { level: number; turn: number; share: number | null; expires_at: number; completed_at: number | null };

/**
 * `{ gameId, turn }` → the map for that turn. A map is only made when the
 * player asks for it, and its clock starts then, so nobody can look at a map
 * before their six seconds begin.
 */
export async function POST(request: Request) {
  const limited = await rateLimited(request, "api");
  if (limited) return limited;

  const body = await readJson(request);
  const gameId = body?.gameId;
  const turn = body?.turn;
  if (!isSessionId(gameId) || typeof turn !== "number" || !Number.isInteger(turn) || turn < 1) {
    return json({ error: "Invalid request" }, 400);
  }

  try {
    const db = await getDb();
    const run = await db.prepare(
      `SELECT level, turn, share, expires_at, completed_at FROM solo_runs WHERE id = ?`,
    ).bind(gameId).first<Run>();
    if (!run) return json({ error: "Game not found" }, 404);
    const now = Date.now();
    if (run.expires_at < now) return json({ error: "This game has expired. Start a new one." }, 410);
    if (run.completed_at !== null) return json({ error: "This game has already finished" }, 409);
    if (run.turn !== turn || run.share !== null) return json({ error: "That map has already been dealt" }, 409);

    const round = generateSoloRound(run.level);
    const deadline = now + SOLO_GRACE_MS + SOLO_TIME_MS;
    // `share IS NULL` makes this atomic: two requests for the same map can't both deal one.
    const saved = await db.prepare(
      `UPDATE solo_runs SET share = ?, deadline = ?
       WHERE id = ? AND turn = ? AND share IS NULL AND completed_at IS NULL
       RETURNING turn`,
    ).bind(round.share, deadline, gameId, turn).first<{ turn: number }>();
    if (!saved) return json({ error: "That map has already been dealt" }, 409);

    return json({
      timeLeftMs: deadline - now,
      round: { turn, level: run.level, pair: round.pair, splats: round.splats, cut: round.cut },
    });
  } catch (error) {
    console.error("Could not deal the next map", error);
    return json({ error: "Could not load the next map. Please try again." }, 500);
  }
}
