-- Temporary public review gate while the automatic live tracker is paused.
-- No data is updated or deleted: all auto rows and existing review decisions remain intact.
-- Restore previous view predicates and RLS policy only after the relevance gate is validated.
alter policy monitoring_items_public_read on public.monitoring_items
  using ((is_public = true) and (status = 'reviewed'::text));

create or replace view public.hrct_public_monitoring with (security_invoker=true) as
 SELECT c.public_id,
    mi.id,
    mi.kind,
    mi.relation,
    mi.title,
    mi.url,
    mi.publisher,
    mi.source_domain,
    mi.source_type,
    mi.published_at,
    mi.summary,
    mi.excerpt,
    mi.relevance_score,
    mi.status,
    mi.discovered_at,
    mi.last_seen_at,
    mi.connector,
    mi.classification,
    mi.classification_note AS note
   FROM (monitoring_items mi
     JOIN commitments c ON ((c.id = mi.commitment_id)))
  WHERE ((c.publication_status = 'published'::text) AND (mi.is_public = true) AND (mi.status = 'reviewed'::text));

create or replace view public.hrct_public_monitoring_status as
 SELECT ( SELECT max(monitoring_runs.finished_at) AS max
           FROM monitoring_runs
          WHERE (monitoring_runs.status = 'success'::text)) AS last_successful_run_at,
    ( SELECT count(*) AS count
           FROM monitoring_runs
          WHERE ((monitoring_runs.status = 'success'::text) AND (monitoring_runs.started_at > (now() - '24:00:00'::interval)))) AS runs_last_24h,
    ( SELECT count(*) AS count
           FROM (monitoring_profiles p
             JOIN commitments c ON ((c.id = p.commitment_id)))
          WHERE (p.enabled AND (c.publication_status = 'published'::text))) AS recommendations_monitored,
    ( SELECT count(*) AS count
           FROM (monitoring_items mi
             JOIN commitments c ON ((c.id = mi.commitment_id)))
          WHERE ((c.publication_status = 'published'::text) AND mi.is_public AND (mi.status = 'reviewed'::text))) AS public_items,
    ( SELECT max(mi.discovered_at) AS max
           FROM (monitoring_items mi
             JOIN commitments c ON ((c.id = mi.commitment_id)))
          WHERE ((c.publication_status = 'published'::text) AND mi.is_public AND (mi.status = 'reviewed'::text))) AS last_item_discovered_at,
    ( SELECT count(*) AS count
           FROM monitoring_feeds
          WHERE monitoring_feeds.enabled) AS feeds_monitored;
