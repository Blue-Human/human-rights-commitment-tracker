import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  boeDailySummary, boeSearch, fetchFeed, gdelt, googleNews, heuristicIsPublic, isAfter, lastDays, matchBoeEntry,
  matchFeedItem, titleKey, GDELT_MIN_INTERVAL_MS, type BoeEntry, type Candidate, type ConnectorResult, type Feed, type FeedItem,
} from "./lib.ts";
import { classify, DEFAULT_MODEL, type ClassifierConfig, type Verdict } from "./classifier.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// Optional. When set, callers must send it in the x-hrct-tracker-secret header.
const TRACKER_SECRET = Deno.env.get("LIVE_TRACKER_SECRET");
// Optional. Without it, candidates are triaged by keyword heuristics only.
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
const CLASSIFIER: ClassifierConfig | null = GEMINI_API_KEY
  ? { apiKey: GEMINI_API_KEY, model: Deno.env.get("HRCT_CLASSIFIER_MODEL") || DEFAULT_MODEL }
  : null;
// Optional. A caller presenting it may pass ?force=1 to skip the cooldown (used for backfills).
const ADMIN_SECRET = Deno.env.get("LIVE_TRACKER_ADMIN_SECRET");
const REST = `${SUPABASE_URL}/rest/v1`;
// One refresh cycle per day: a profile or a feed sweep done within the last twelve hours is up to date,
// so repeated calls during the daily batch only pick up what is still pending. Twelve hours, not
// twenty-four, because the scheduler can start a run hours late and the next one must still find work.
const REFRESH_MS = 12 * 60 * 60 * 1000;
// Hidden, unreviewed candidates older than this are deleted so the queue does not pile up.
const RETENTION_DAYS = 45;
// Operational pause: automatic ingestion stays off until relevance validation is approved.
const TRACKER_PAUSED = true;
const PROFILE_BATCH = 6;
const SWEEP_BATCH = 6;
const SOURCE_BATCH = 10;
// Reserve time for run bookkeeping and lease release after the work signal aborts.
const DEADLINE_MS = 100 * 1000;
const START_NEW_MS = 65 * 1000;
const LEASE_MS = 7 * 60 * 1000;
const AI_PUBLIC_RELEVANCE = 0.8;

type Profile = {
  id: string; commitment_id: string; news_query: string; implementation_query: string | null;
  boe_query: string | null; lookback_days: number | null; last_run_at: string | null; last_sweep_at: string | null;
};
type Recommendation = {
  id: string; public_id: string; title: string; original_text: string;
  commitment_date: string | null; sources: { publication_date: string | null } | null;
};
// The date from which a legal change can count as following the recommendation.
const since = (r: Recommendation) => r.commitment_date || r.sources?.publication_date || null;
type Snapshot = { gazette: BoeEntry[]; feedItems: Array<{ feed: Feed; item: FeedItem }> };
type TrackerState = { lease_token: string | null; cycle_started_at: string | null; cycle_cutoff: string | null; snapshot: Snapshot | null };
type SourceStat = { requests: number; rate_limited: number; errors: number; candidates: number; skipped?: number; last_error?: string };

async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${REST}/${path}`, {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function toRow(commitmentId: string, c: Candidate, verdict: Verdict | undefined, classifier: string | null) {
  const now = new Date().toISOString();
  const base = {
    commitment_id: commitmentId, title: c.title, url: c.url, publisher: c.publisher, source_domain: c.source_domain,
    source_type: c.source_type, published_at: c.published_at, summary: c.summary, excerpt: c.excerpt ?? null,
    status: "auto", connector: c.connector, last_seen_at: now,
  };
  if (!verdict) {
    return { ...base, kind: c.kind, relation: c.relation, relevance_score: c.relevance_score, is_public: heuristicIsPublic(c) };
  }
  // The classifier can move an item between monitoring channels, never into evidence.
  let kind = c.kind, relation = c.relation;
  if (verdict.category === "need_context") { kind = c.official ? "statement" : "need_context"; relation = c.official ? "context" : "supports_need"; }
  if (verdict.category === "implementation_candidate") { kind = c.kind === "legal_change" ? "legal_change" : "implementation_candidate"; relation = "supports_progress"; }
  if (verdict.category === "contradiction") { kind = c.kind === "legal_change" ? "legal_change" : "implementation_candidate"; relation = "contradicts_progress"; }
  return {
    ...base, kind, relation, relevance_score: Number(verdict.relevance.toFixed(3)),
    is_public: verdict.category !== "noise" && verdict.relevance >= AI_PUBLIC_RELEVANCE,
    classification: verdict.category, classification_note: verdict.note, classifier, classified_at: now,
  };
}

Deno.serve(async (req) => {
  if (req.method !== "POST" && req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  if (TRACKER_SECRET && req.headers.get("x-hrct-tracker-secret") !== TRACKER_SECRET) return new Response("Unauthorized", { status: 401 });

  if (TRACKER_PAUSED) return Response.json({ ok: true, paused: true, remaining: 0 });

  const force = !!ADMIN_SECRET && req.headers.get("x-hrct-admin-secret") === ADMIN_SECRET && new URL(req.url).searchParams.get("force") === "1";

  const started = Date.now();
  const workSignal = AbortSignal.timeout(DEADLINE_MS);
  const workRest = (path: string, init: RequestInit = {}) => rest(path, { ...init, signal: workSignal });
  const token = crypto.randomUUID();
  const statePath = `monitoring_tracker_state?id=eq.1&lease_token=eq.${token}`;
  let held = false;
  let remaining = 1;
  let sweepCompleted = 0;
  const stats: Record<string, SourceStat> = {};
  const record = (source: string, r: { outcome: ConnectorResult["outcome"]; detail?: string }, candidates: number) => {
    const s = stats[source] ??= { requests: 0, rate_limited: 0, errors: 0, candidates: 0 };
    s.requests++;
    s.candidates += candidates;
    if (r.outcome === "rate_limited") s.rate_limited++;
    if (r.outcome === "error") { s.errors++; s.last_error = r.detail; }
  };

  let runId: string | null = null, found = 0, inserted = 0, processed = 0;
  let lastGdelt = 0, gdeltRefusals = 0;
  const throttledGdelt = async (...args: Parameters<typeof gdelt>) => {
    // GDELT rate-limits by IP and Edge Functions share theirs. Once it has refused twice
    // in a row, stop asking for the rest of this run instead of burning the time budget.
    if (gdeltRefusals >= 2) {
      (stats.gdelt ??= { requests: 0, rate_limited: 0, errors: 0, candidates: 0 }).skipped = (stats.gdelt.skipped ?? 0) + 1;
      return [];
    }
    const wait = lastGdelt + GDELT_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    workSignal.throwIfAborted();
    const r = await gdelt(args[0], args[1], args[2], args[3], workSignal);
    workSignal.throwIfAborted();
    lastGdelt = Date.now();
    gdeltRefusals = r.outcome === "rate_limited" ? gdeltRefusals + 1 : 0;
    record("gdelt", r, r.candidates.length);
    return r.candidates;
  };

  const news = async (...args: Parameters<typeof googleNews>) => {
    await sleep(800);
    workSignal.throwIfAborted();
    const r = await googleNews(args[0], args[1], args[2], args[3], workSignal);
    workSignal.throwIfAborted();
    record("google_news", r, r.candidates.length);
    return r.candidates;
  };

  // Items a person has reviewed or rejected are never reset: rediscovery only refreshes last_seen_at.
  const store = async (rec: Recommendation, candidates: Candidate[]) => {
    workSignal.throwIfAborted();
    const unique = [...new Map(candidates.map((c) => [c.url, c])).values()];
    found += unique.length;
    if (!unique.length) return;
    const existing: Array<{ id: string; url: string; title: string }> = await workRest(`monitoring_items?select=id,url,title&commitment_id=eq.${rec.id}&limit=5000`) || [];
    const known = new Map(existing.map((x) => [x.url, x.id]));
    const knownTitles = new Set(existing.map((x) => titleKey(x.title)));
    const seenIds = unique.map((c) => known.get(c.url)).filter(Boolean);
    if (seenIds.length) {
      await workRest(`monitoring_items?id=in.(${seenIds.join(",")})`, { method: "PATCH", body: JSON.stringify({ last_seen_at: new Date().toISOString() }) });
    }
    const fresh = unique.filter((c) => {
      const key = titleKey(c.title);
      if (known.has(c.url) || knownTitles.has(key)) return false;
      knownTitles.add(key);
      return true;
    });
    if (!fresh.length) return;
    const triage = CLASSIFIER ? await classify(CLASSIFIER, rec, fresh, workSignal) : null;
    workSignal.throwIfAborted();
    const verdicts = triage?.verdicts ?? null;
    if (CLASSIFIER) {
      const s = stats.classifier ??= { requests: 0, rate_limited: 0, errors: 0, candidates: 0 };
      s.requests++;
      if (verdicts) s.candidates += verdicts.size; else { s.errors++; s.last_error = triage?.error; }
    }
    const rows = fresh.map((c, i) => toRow(rec.id, c, verdicts?.get(i), CLASSIFIER?.model ?? null));
    await workRest("monitoring_items?on_conflict=commitment_id,url", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify(rows),
    });
    inserted += rows.length;
  };

  const finishRun = async (status: "success" | "error", error?: string) => {
    if (!runId) return;
    await rest(`monitoring_runs?id=eq.${runId}`, {
      method: "PATCH",
      body: JSON.stringify({ finished_at: new Date().toISOString(), profiles_processed: processed,
        items_found: found, items_inserted: inserted, status, error: error ?? null, source_stats: stats }),
    });
    runId = null;
  };

  try {
    // A single atomic conditional UPDATE claims the lease. A killed worker cannot leave
    // a permanent lock: the next invocation can reclaim it after expiry.
    const now = new Date().toISOString();
    const claimed: TrackerState[] = await rest(
      `monitoring_tracker_state?id=eq.1&or=(lease_token.is.null,lease_expires_at.lt.${now})`, {
        method: "PATCH", headers: { Prefer: "return=representation" },
        body: JSON.stringify({ lease_token: token, lease_expires_at: new Date(started + LEASE_MS).toISOString() }),
      }) || [];
    if (!claimed.length) return Response.json({ ok: true, busy: true, remaining: 1 });
    held = true;
    const state = claimed[0];

    // Close historical abandoned runs only after obtaining the lease.
    await workRest(`monitoring_runs?status=eq.running&started_at=lt.${new Date(started - LEASE_MS).toISOString()}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "error", error: "Previous tracker invocation expired", finished_at: now }),
    });

    // A cycle holds a fixed cutoff across calls, even if they span midnight; force starts
    // a fresh cycle when idle, but does not reset a cycle already in progress.
    const cycleStarted = state.cycle_started_at ?? now;
    const cutoff = state.cycle_cutoff ?? new Date(force ? started : started - REFRESH_MS).toISOString();
    let snapshot = state.cycle_started_at ? state.snapshot : null;
    if (!state.cycle_started_at) {
      await workRest(statePath, { method: "PATCH", body: JSON.stringify({
        cycle_started_at: cycleStarted, cycle_cutoff: cutoff, snapshot: null,
      }) });
    }

    const profiles: Profile[] = [];
    // Stable ordering and pagination avoid silently dropping profiles at PostgREST's row cap.
    for (let offset = 0; ; offset += 500) {
      const page: Profile[] = await workRest(
        `monitoring_profiles?select=id,commitment_id,news_query,implementation_query,boe_query,lookback_days,last_run_at,last_sweep_at&enabled=eq.true&order=id.asc&limit=500&offset=${offset}`
      ) || [];
      profiles.push(...page);
      if (page.length < 500) break;
    }
    const due = (key: "last_run_at" | "last_sweep_at") =>
      profiles.filter(p => !p[key] || new Date(p[key]!).getTime() < new Date(cutoff).getTime())
        .sort((a, b) => (a[key] ?? "").localeCompare(b[key] ?? "") || a.id.localeCompare(b.id));
    const sweepDue = due("last_sweep_at"), newsDue = due("last_run_at");
    remaining = sweepDue.length + newsDue.length;

    if (!remaining) {
      await workRest(statePath, { method: "PATCH", body: JSON.stringify({ cycle_started_at: null, cycle_cutoff: null, snapshot: null }) });
      return Response.json({ ok: true, skipped: "up_to_date", remaining: 0 });
    }

    const run = await workRest("monitoring_runs", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "running" }) });
    runId = run?.[0]?.id;
    if (!runId) throw new Error("Could not start monitoring run");

    // Fetch catalogue rows only for this batch instead of building a huge URL on every call.
    const sweepBatch = sweepDue.slice(0, SWEEP_BATCH), newsBatch = newsDue.slice(0, PROFILE_BATCH);
    const ids = [...new Set([...sweepBatch, ...newsBatch].map(p => p.commitment_id))];
    const recs: Recommendation[] = ids.length ? await workRest(
      `commitments?select=id,public_id,title,original_text,commitment_date,sources(publication_date)&id=in.(${ids.join(",")})`
    ) || [] : [];
    const recById = new Map(recs.map(r => [r.id, r]));

    if (sweepBatch.length && !snapshot) {
      await workRest(`monitoring_items?status=eq.auto&is_public=eq.false&connector=in.(rss,google_news,gdelt,boe_summary)&discovered_at=lt.${new Date(started - RETENTION_DAYS * 86400000).toISOString()}`, { method: "DELETE" });
      // Snapshot common sources once per cycle; every profile uses the same source material.
      const feeds: Feed[] = await workRest("monitoring_feeds?select=id,name,url,source_type,spain_focused&enabled=eq.true") || [];
      const gazette: BoeEntry[] = [];
      const feedItems: Snapshot["feedItems"] = [];
      const feedResults: Array<{ feed: Feed; result: Awaited<ReturnType<typeof fetchFeed>> }> = [];
      const tasks = [
        ...lastDays(8).map(day => async () => {
          const r = await boeDailySummary(day, workSignal);
          workSignal.throwIfAborted();
          record("boe_summary", r, r.entries.length);
          gazette.push(...r.entries);
        }),
        ...feeds.map(feed => async () => {
          const r = await fetchFeed(feed, workSignal);
          workSignal.throwIfAborted();
          record("rss", r, r.items.length);
          // Matchers only use the first 300 characters; retaining them avoids oversized snapshots.
          for (const item of r.items) feedItems.push({ feed, item: { ...item, description: item.description?.slice(0, 300) ?? null } });
          feedResults.push({ feed, result: r });
        }),
      ];
      for (let i = 0; i < tasks.length; i += SOURCE_BATCH) {
        const outcomes = await Promise.allSettled(tasks.slice(i, i + SOURCE_BATCH).map(task => task()));
        const failed = outcomes.find(r => r.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      }
      snapshot = { gazette, feedItems };
      await workRest(statePath, { method: "PATCH", body: JSON.stringify({ snapshot }) });
      // Save feed health as before; the source snapshot is persisted first so a timeout
      // while writing these optional diagnostics cannot restart the full sweep.
      for (let i = 0; i < feedResults.length; i += SOURCE_BATCH) {
        const writes = await Promise.allSettled(feedResults.slice(i, i + SOURCE_BATCH).map(({ feed, result: r }) =>
          workRest(`monitoring_feeds?id=eq.${feed.id}`, { method: "PATCH", body: JSON.stringify({
            last_fetched_at: new Date().toISOString(), last_status: r.outcome === "ok" ? "ok" : (r.detail || r.outcome), last_item_count: r.items.length,
          }) })));
        const failed = writes.find(r => r.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      }
    }

    // Only checkpoint after idempotent storage finishes. A timeout resumes unfinished
    // profiles next call and does not reset any human decisions or evidence.
    if (snapshot && Date.now() - started < START_NEW_MS) {
      const current = snapshot;
      const outcomes = await Promise.allSettled(sweepBatch.map(async p => {
        const rec = recById.get(p.commitment_id);
        if (!rec) throw new Error(`Missing commitment for monitoring profile ${p.id}`);
        const matches: Candidate[] = [];
        for (const { feed, item } of current.feedItems) {
          workSignal.throwIfAborted();
          const c = matchFeedItem(feed, item, p.news_query, "need_context", "supports_need")
            || (p.implementation_query ? matchFeedItem(feed, item, p.implementation_query, "implementation_candidate", "supports_progress") : null);
          if (c) matches.push(c);
        }
        const query = p.boe_query || p.implementation_query;
        if (query) matches.push(...current.gazette.map(e => matchBoeEntry(e, query)).filter((c): c is Candidate => !!c && isAfter(c, since(rec))));
        await store(rec, matches);
        await workRest(`monitoring_profiles?id=eq.${p.id}`, { method: "PATCH", body: JSON.stringify({ last_sweep_at: new Date().toISOString() }) });
        sweepCompleted++;
        remaining--;
      }));
      const failed = outcomes.find(r => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }

    // News and legislation search remains oldest-first, preserving the original source
    // throttling and the independent profile checkpoint.
    for (const p of newsBatch) {
      if (Date.now() - started >= START_NEW_MS) break;
      workSignal.throwIfAborted();
      const rec = recById.get(p.commitment_id);
      if (!rec) throw new Error(`Missing commitment for monitoring profile ${p.id}`);
      const days = p.lookback_days || 7;
      // Run independent source families concurrently; GDELT requests remain sequential
      // within their family and across profiles, retaining the existing IP throttle.
      const sourceTasks = [news, throttledGdelt].map(async search => {
        const candidates = await search(p.news_query, "need_context", "supports_need", days);
        if (p.implementation_query) candidates.push(...await search(p.implementation_query, "implementation_candidate", "supports_progress", Math.max(14, days)));
        return candidates;
      });
      if (p.boe_query) sourceTasks.push((async () => {
        const r = await boeSearch(p.boe_query!, workSignal);
        workSignal.throwIfAborted();
        record("boe_search", r, r.candidates.length);
        return r.candidates.filter(c => isAfter(c, since(rec)));
      })());
      const results = await Promise.allSettled(sourceTasks);
      const failed = results.find(r => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      const candidates = results.flatMap(r => r.status === "fulfilled" ? r.value : []);
      await store(rec, candidates);
      const completedAt = new Date().toISOString();
      await workRest(`monitoring_profiles?id=eq.${p.id}`, { method: "PATCH", body: JSON.stringify({ last_run_at: completedAt, updated_at: completedAt }) });
      processed++;
      remaining--;
    }

    if (!remaining) await workRest(statePath, { method: "PATCH", body: JSON.stringify({
      cycle_started_at: null, cycle_cutoff: null, snapshot: null,
    }) });
    await finishRun("success");
    return Response.json({ ok: true, processed, sweepCompleted, found, inserted, remaining, classifier: CLASSIFIER?.model ?? null, sources: stats });
  } catch (e) {
    // Budget expiry is a resumable partial result. Real errors stay visible to CI.
    if (held && workSignal.aborted && runId) {
      try {
        await finishRun("success");
        return Response.json({ ok: true, partial: true, processed, sweepCompleted, found, inserted, remaining: Math.max(1, remaining), sources: stats });
      } catch { /* a failed bookkeeping write is a real error */ }
    }
    try { await finishRun("error", String(e).slice(0, 1000)); } catch { /* lease expiry recovers abandoned runs */ }
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  } finally {
    if (held) {
      // Token condition prevents an expired invocation from releasing a newer lease.
      try { await rest(statePath, { method: "PATCH", body: JSON.stringify({ lease_token: null, lease_expires_at: null }) }); } catch { /* bounded lease recovers automatically */ }
    }
  }
});
