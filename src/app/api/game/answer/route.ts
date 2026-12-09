import { winnerOf } from "@/lib/game";
import { getDb } from "@/server/db";
import { isSessionId, json, rateLimited, readJson } from "@/server/http";

type Run = { level: number; turn: number; lives: number; share: number | null; deadline: number | null; expires_at: number; completed_at: number | null };

/** An answer that left the browser just inside the time still counts if it arrives this much after it. */
const LATE_TOLERANCE_MS = 400;
/** A browser reporting "time's up" may be this far ahead of the server's clock. */
const EARLY_TOLERANCE_MS = 300;

/**
 * `{ gameId, turn, choice }` where choice is the colour (0 or 1) the player
 * thinks has more territory, or null when their time ran out. A correct pick
 * in time clears the level; a wrong or late one costs a life. The run ends
 * with the last life. The next map is asked for separately (/api/game/next).
 */
export async function POST(request: Request) {
  const limited = await rateLimited(request, "api");
  if (limited) return limited;

  const body = await readJson(request);
  const gameId = body?.gameId;
  const choice = body?.choice;
  const turn = body?.turn;
  if (!isSessionId(gameId) || (choice !== 0 && choice !== 1 && choice !== null)
    || typeof turn !== "number" || !Number.isInteger(turn) || turn < 1) {
    return json({ error: "Invalid answer" }, 400);
  }

  try {
    const db = await getDb();
    const run = await db.prepare(
      `SELECT level, turn, lives, share, deadline, expires_at, completed_at FROM solo_runs WHERE id = ?`,
    ).bind(gameId).first<Run>();
    if (!run) return json({ error: "Game not found" }, 404);
    const now = Date.now();
    if (run.expires_at < now) return json({ error: "This game has expired. Start a new one." }, 410);
    if (run.completed_at !== null) return json({ error: "This game has already finished" }, 409);
    if (run.turn !== turn || run.share === null || run.deadline === null) return json({ error: "Map already answered" }, 409);
    if (choice === null && now < run.deadline - EARLY_TOLERANCE_MS) return json({ error: "There is still time left" }, 425);

    // Judged by the server's clock and the server's copy of the split, never anything from the request.
    const share = run.share;
    const timedOut = choice === null || now > run.deadline + LATE_TOLERANCE_MS;
    const correct = !timedOut && choice === winnerOf(share);
    const lives = run.lives - (correct ? 0 : 1);
    const finished = lives <= 0;

    // The `turn = ?` guard makes this atomic: if two answers for the same map
    // race, only one UPDATE matches and the other gets a 409.
    const saved = await db.prepare(
      `UPDATE solo_runs
       SET score = score + ?, level = level + ?, lives = ?, share = NULL, deadline = NULL,
           turn = turn + ?, completed_at = ?
       WHERE id = ? AND turn = ? AND share IS NOT NULL AND completed_at IS NULL
       RETURNING score, level`,
    ).bind(correct ? 1 : 0, correct ? 1 : 0, Math.max(0, lives), finished ? 0 : 1, finished ? now : null, gameId, turn)
      .first<{ score: number; level: number }>();
    if (!saved) return json({ error: "Map already answered" }, 409);

    return json({
      correct, timedOut, share, score: saved.score, lives: Math.max(0, lives), finished,
      next: finished ? null : { turn: turn + 1, level: saved.level },
    });
  } catch (error) {
    console.error("Could not save answer", error);
    return json({ error: "Could not save your answer. Please try again." }, 500);
  }
}
