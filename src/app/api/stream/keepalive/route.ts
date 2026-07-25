// ============================================================================
// DiipMynd — Stream API: Keep-Alive + Opportunistic Billing Sweep
// POST /api/stream/keepalive
//
// 1. Updates the current user's session keepalive timestamp.
// 2. Returns session timing info for client-side credit countdown.
// 3. Opportunistically sweeps for ANY stale sessions (from all users) and
//    settles their reservations using the atomic SQL RPC.
// 4. Sweeps for expired credit reservations and force-ends them.
// ============================================================================

import { NextResponse, after } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/server";
import { checkRateLimit } from "@/lib/rateLimit";
import { apiError } from "@/lib/api";
import { settleReservationEscrow } from "@/lib/credits";

const STALE_AFTER_SECONDS = 90; // match billing worker constant
const SWEEP_INTERVAL_MS = 30_000;
const SWEEP_BATCH_LIMIT = 10; // small batch to keep database sweep fast

export async function POST(request: Request) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401 });
    }

    // Modest rate limit: 1 keepalive / 5s per user (cheap DB writes, but unbounded).
    const limited = await checkRateLimit(`keepalive_${currentUser.id}`, 1, 5 * 1000, {
      failOpen: true, // best-effort — don't kill a live stream on a DB blip
    });
    if (limited) {
      return NextResponse.json(
        { error: "Keep-alive rate limit exceeded." },
        { status: 429 }
      );
    }

    // 3.3: piggyback the authoritative generationTick seconds onto the existing
    // keepalive (no new network call). Optional and best-effort — a malformed
    // or absent body must never fail the keepalive itself.
    let generationSeconds: number | undefined;
    try {
      const body = await request.json();
      if (typeof body?.generationSeconds === "number" && body.generationSeconds >= 0) {
        generationSeconds = Math.floor(body.generationSeconds);
      }
    } catch {
      // No body, or malformed — fine, this field is optional.
    }

    // .maybeSingle() is safe if zero or one row matches; .single() would 500
    // if the user somehow has >1 active session.
    const { data, error } = await supabaseAdmin
      .from("stream_sessions")
      .update({
        last_keepalive_at: new Date().toISOString(),
        // 3.3: persist Decart's authoritative cumulative seconds so settlement
        // (which may run long after this tab closes) can prefer the real number
        // over a wall-clock guess. Only written when the client reports one.
        ...(generationSeconds !== undefined
          ? { last_known_generation_seconds: generationSeconds }
          : {}),
      })
      .eq("user_id", currentUser.id)
      .eq("status", "active")
      .select("id, started_at, connected_at")
      .maybeSingle();

    if (error || !data) {
      // The session is no longer active (ended by billing worker on timeout / 0 credits).
      return NextResponse.json({ error: "Session is gone or ended." }, { status: 410 });
    }

    // Check associated reservation hold (if not admin)
    let reservationExpiresAt: string | null = null;
    let amountReserved: number | null = null;

    if (!currentUser.isAdmin) {
      const { data: reservation } = await supabaseAdmin
        .from("credit_reservations")
        .select("status, expires_at, amount_reserved")
        .eq("reference_type", "stream")
        .eq("reference_id", data.id)
        .maybeSingle();

      if (reservation && reservation.status !== "reserved") {
        // Force-end the session row since hold has been released or expired
        await supabaseAdmin.rpc("settle_stream_session", {
          p_session_id: data.id,
          p_actual_cost: 0,
          p_outcome: "failure"
        });

        return NextResponse.json({ error: "Session credit hold expired or released." }, { status: 410 });
      }

      if (reservation) {
        reservationExpiresAt = reservation.expires_at;
        amountReserved = reservation.amount_reserved;
      }
    }

    // ── Opportunistic Sweeps ────────────────────────────────────────────────
    // Since Vercel Hobby plan doesn't support frequent crons, we piggyback
    // stale-session detection and expired reservation sweeps onto keepalives.
    after(() => {
      sweepStaleSessions().catch((err) => {
        console.error("[keepalive] Background stale sweep error:", err);
      });
      sweepExpiredReservations().catch((err) => {
        console.error("[keepalive] Background expired sweep error:", err);
      });
    });

    // ── Compute session timing for client-side countdown ──────────────────
    const now = new Date();
    const startedAt = new Date(data.started_at);
    const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / 1000));

    return NextResponse.json({
      success: true,
      message: "Keep-alive registered.",
      sessionId: data.id,
      elapsedSeconds,
      amountReserved,
      reservationExpiresAt,
    });
  } catch (err) {
    return apiError(err, "Failed to register keep-alive.", 500);
  }
}

// ── Lightweight Stale Session Sweep ─────────────────────────────────────────
// Runs at most once every 30 seconds (globally, per server lambda instance).
// Finds active sessions with no keepalive in >90 seconds and settles them atomically.
let lastSweepTime = 0;

async function sweepStaleSessions() {
  const now = Date.now();
  if (now - lastSweepTime < SWEEP_INTERVAL_MS) return;
  lastSweepTime = now;

  const cutoff = new Date(now - STALE_AFTER_SECONDS * 1000).toISOString();

  const { data: staleSessions, error } = await supabaseAdmin
    .from("stream_sessions")
    .select("id, user_id, started_at, connected_at, last_keepalive_at, last_known_generation_seconds")
    .eq("status", "active")
    .lt("last_keepalive_at", cutoff)
    .limit(SWEEP_BATCH_LIMIT);

  if (error) {
    console.error("[keepalive-sweep] Failed to fetch stale active sessions:", error.message);
    return;
  }

  if (!staleSessions || staleSessions.length === 0) return;

  for (const session of staleSessions) {
    try {
      // Check for admin exemption
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("is_admin")
        .eq("id", session.user_id)
        .maybeSingle();

      const isAdmin = !!profile?.is_admin;

      // Never-connected guard: if connected_at is null, cost is unconditionally 0.
      const neverConnected = !session.connected_at;

      const startTime = session.connected_at ? new Date(session.connected_at) : new Date(session.started_at);
      const lastKeepalive = new Date(session.last_keepalive_at);
      const wallClockSeconds = neverConnected ? 0 : Math.max(0, Math.floor(
        (lastKeepalive.getTime() - startTime.getTime()) / 1000
      ));

      if (isAdmin) {
        // Admins don't have reservations, just mark ended
        await supabaseAdmin
          .from("stream_sessions")
          .update({ status: "ended" })
          .eq("id", session.id);
        console.log(`[keepalive-sweep] Ended stale admin session ${session.id}.`);
        continue;
      }

      // Fetch the reservation explicitly (no FK from credit_reservations to
      // stream_sessions — reference_id is a TEXT column matched by convention)
      // and clamp actual cost. settle_reservation rejects p_actual_cost >
      // amount_reserved, which rolls back settle_stream_session and leaves the
      // session stuck "active". p_outcome must be exactly one of
      // success/failure/expired — anything else hits invalid_outcome and
      // re-triggers the same rollback.
      const { data: reservation } = await supabaseAdmin
        .from("credit_reservations")
        .select("amount_reserved")
        .eq("reference_type", "stream")
        .eq("reference_id", session.id)
        .maybeSingle();

      // 3.8 (DECIDED): wall-clock-since-connected_at is the primary billing
      // number. last_known_generation_seconds stays persisted/logged as a
      // diagnostic cross-check — it consistently under-reported Decart's real
      // bill in every test case examined.
      const bestEstimate = neverConnected ? 0 : wallClockSeconds;
      const amountReserved = reservation?.amount_reserved ?? bestEstimate;
      const actualCost = Math.min(bestEstimate, amountReserved);
      const outcome = neverConnected ? "failure" : "expired";

      // Non-admin: call the atomic RPC to settle session and reservation together!
      const { data: settleResult, error: settleErr } = await supabaseAdmin.rpc("settle_stream_session", {
        p_session_id: session.id,
        p_actual_cost: actualCost,
        p_outcome: outcome
      });

      if (settleErr) {
        console.error(`[keepalive-sweep] Failed to settle stale session RPC ${session.id}:`, settleErr.message);
      } else {
        console.log(
          `[keepalive-sweep] Atomic settled stale session ${session.id}. ` +
          `Duration: ${bestEstimate}s (gen: ${session.last_known_generation_seconds ?? "n/a"}, neverConnected: ${neverConnected}). Result:`, settleResult
        );
      }
    } catch (err) {
      console.error(`[keepalive-sweep] Failed to process stale session ${session.id}:`, err);
    }
  }
}

// ── Expired Reservation Sweep ────────────────────────────────────────────────
// Sweeps for credit reservations that have passed their expiration timestamp,
// and force-ends their associated active stream sessions.
let lastExpiredSweepTime = 0;

async function sweepExpiredReservations() {
  const now = Date.now();
  if (now - lastExpiredSweepTime < SWEEP_INTERVAL_MS) return;
  lastExpiredSweepTime = now;

  const nowIso = new Date(now).toISOString();

  // 1. Query credit_reservations where status = 'reserved', reference_type = 'stream', and expires_at < now()
  const { data: expiredReservations, error: resErr } = await supabaseAdmin
    .from("credit_reservations")
    .select("id, reference_id, amount_reserved")
    .eq("status", "reserved")
    .eq("reference_type", "stream")
    .lt("expires_at", nowIso)
    .limit(SWEEP_BATCH_LIMIT);

  if (resErr) {
    console.error("[keepalive-expired-sweep] Failed to fetch expired reservations:", resErr.message);
    return;
  }

  if (!expiredReservations || expiredReservations.length === 0) return;

  for (const reservation of expiredReservations) {
    try {
      const sessionId = reservation.reference_id;

      // 2. Look up stream_sessions row via reference_id — fetch timing data
      //    to compute actual elapsed cost instead of blindly billing the full
      //    reservation amount.
      const { data: session, error: sessErr } = await supabaseAdmin
        .from("stream_sessions")
        .select("id, status, started_at, connected_at, last_keepalive_at, last_known_generation_seconds")
        .eq("id", sessionId)
        .maybeSingle();

      if (sessErr) {
        console.error(`[keepalive-expired-sweep] Failed to fetch session for reservation ${reservation.id}:`, sessErr.message);
        continue;
      }

      // Skip if that session's status !== 'active' (already ended)
      if (!session || session.status !== "active") {
        console.log(`[keepalive-expired-sweep] Skipping session ${sessionId} as it is not active (status: ${session?.status || "missing"}).`);
        continue;
      }

      // Never-connected guard: if connected_at is null, cost = 0.
      // 3.8 (DECIDED): wall-clock-since-connected_at is the primary billing
      // number. last_known_generation_seconds stays persisted/logged as a
      // diagnostic cross-check only.
      const neverConnected = !session.connected_at;
      const startTime = session.connected_at ? new Date(session.connected_at) : new Date(session.started_at);
      const lastKeepalive = session.last_keepalive_at ? new Date(session.last_keepalive_at) : new Date();
      const wallClockSeconds = neverConnected ? 0 : Math.max(0, Math.floor(
        (lastKeepalive.getTime() - startTime.getTime()) / 1000
      ));
      const bestEstimate = neverConnected ? 0 : wallClockSeconds;
      const actualCost = Math.min(bestEstimate, reservation.amount_reserved);
      const outcome = neverConnected ? "failure" : "success";

      // 3. Settle for actual elapsed time (not full reservation) and end session
      console.log(`[keepalive-expired-sweep] Settling expired reservation ${reservation.id} for session ${sessionId} (cost: ${actualCost}, neverConnected: ${neverConnected})...`);
      await settleReservationEscrow(reservation.id, actualCost, outcome);

      await supabaseAdmin
        .from("stream_sessions")
        .update({ status: "ended" })
        .eq("id", sessionId);

      console.log(`[keepalive-expired-sweep] Successfully ended session ${sessionId} and settled reservation.`);
    } catch (err) {
      console.error(`[keepalive-expired-sweep] Failed to process expired reservation ${reservation.id}:`, err);
    }
  }
}
