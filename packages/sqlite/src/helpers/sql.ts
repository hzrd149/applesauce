import { isNeverMatchingFilter, NostrEvent } from "applesauce-core/helpers";
import { FilterWithSearch } from "./search.js";
import { EventRow } from "./statements.js";

/** Convert database row to NostrEvent */
export function rowToEvent(row: EventRow): NostrEvent {
  return {
    id: row.id,
    kind: row.kind,
    pubkey: row.pubkey,
    created_at: row.created_at,
    content: row.content,
    tags: JSON.parse(row.tags || "[]"),
    sig: row.sig,
  };
}

/** Builds conditions for a single filter */
export function buildFilterConditions(filter: FilterWithSearch): {
  conditions: string[];
  params: any[];
  search: boolean;
} {
  // NIP-01: an empty list matches no events, so use an always false condition instead of skipping the list
  if (isNeverMatchingFilter(filter)) return { conditions: ["0"], params: [], search: false };

  const conditions: string[] = [];
  const params: any[] = [];
  let search = false;

  // Handle NIP-50 search filter
  if (filter.search && filter.search.trim()) {
    conditions.push(`events_search MATCH ?`);
    params.push('"' + filter.search.replace(/"/g, '""') + '"');
    search = true;
  }

  const tagConditions: string[] = [];
  const tagParams: any[] = [];

  // Handle AND tag filters (& prefix) first - NIP-91
  // AND takes precedence and requires ALL values to be present
  for (const [key, values] of Object.entries(filter)) {
    if (key.startsWith("&") && values && Array.isArray(values) && values.length > 0) {
      const tagName = key.slice(1); // Remove the '&' prefix

      // Use a single subquery with GROUP BY + HAVING COUNT for efficiency
      // This is more efficient than multiple JOINs for the same tag
      const placeholders = values.map(() => "?").join(", ");
      tagConditions.push(`events.id IN (
        SELECT event_id
        FROM event_tags
        WHERE tag_name = ? AND tag_value IN (${placeholders})
        GROUP BY event_id
        HAVING COUNT(DISTINCT tag_value) = ?
      )`);

      // Add parameters: tagName, all tag values, then count of values
      tagParams.push(tagName, ...values, values.length);
    }
  }

  // Handle OR tag filters (# prefix)
  // Skip values that are in AND tags (NIP-91 rule)
  for (const [key, values] of Object.entries(filter)) {
    if (key.startsWith("#") && values && Array.isArray(values) && values.length > 0) {
      const tagName = key.slice(1); // Remove the '#' prefix

      // Check if there's a corresponding AND filter for this tag
      const andKey = `&${tagName}`;
      const andValues = filter[andKey as `&${string}`];

      // Filter out values that are in AND tags (NIP-91 rule)
      const filteredValues = andValues
        ? (values as string[]).filter((v) => !andValues.includes(v))
        : (values as string[]);

      // Only apply OR filter if there are values left after filtering
      if (filteredValues.length === 0) continue;

      // Use the event_tags table for efficient tag filtering
      const placeholders = filteredValues.map(() => "?").join(", ");
      tagConditions.push(`events.id IN (
        SELECT event_id
        FROM event_tags
        WHERE tag_name = ? AND tag_value IN (${placeholders})
      )`);

      // Add parameters: tagName first, then all the filtered tag values
      tagParams.push(tagName, ...filteredValues);
    }
  }

  // With a tag condition, "+" keeps SQLite from scanning the kind or pubkey indexes and checking
  // every row against the tag subquery. Looking up the tagged ids first is much faster without ANALYZE stats.
  const column = tagConditions.length > 0 ? "+events." : "events.";

  // Handle IDs filter
  if (filter.ids && filter.ids.length > 0) {
    const placeholders = filter.ids.map(() => `?`).join(", ");
    conditions.push(`events.id IN (${placeholders})`);
    params.push(...filter.ids);
  }

  // Handle kinds filter
  if (filter.kinds && filter.kinds.length > 0) {
    const placeholders = filter.kinds.map(() => `?`).join(", ");
    conditions.push(`${column}kind IN (${placeholders})`);
    params.push(...filter.kinds);
  }

  // Handle authors filter (pubkeys)
  if (filter.authors && filter.authors.length > 0) {
    const placeholders = filter.authors.map(() => `?`).join(", ");
    conditions.push(`${column}pubkey IN (${placeholders})`);
    params.push(...filter.authors);
  }

  // Handle since filter (timestamp >= since)
  if (filter.since !== undefined) {
    conditions.push(`${column}created_at >= ?`);
    params.push(filter.since);
  }

  // Handle until filter (timestamp <= until)
  if (filter.until !== undefined) {
    conditions.push(`${column}created_at <= ?`);
    params.push(filter.until);
  }

  conditions.push(...tagConditions);
  params.push(...tagParams);

  return { conditions, params, search };
}

/** Builds a filtered query selecting full events or sync pairs */
export function buildFiltersQuery(
  filters: FilterWithSearch | FilterWithSearch[],
  projection: "events" | "sync-pairs" = "events",
): {
  sql: string;
  params: any[];
} | null {
  const filterArray = Array.isArray(filters) ? filters : [filters];
  if (filterArray.length === 0) return null;

  // Build queries for each filter (OR logic between filters)
  const filterQueries: string[] = [];
  const allParams: any[] = [];
  let globalLimit: number | undefined;

  // Build the final query with proper ordering and limit
  let fromClause = "events";
  let orderBy = "events.created_at DESC, events.id ASC";
  // Rows only repeat when joined with the search table
  let joined = false;

  for (const filter of filterArray) {
    const { conditions, params, search } = buildFilterConditions(filter);

    if (search) {
      joined = true;
      // Override the from clause to join the events_search table
      fromClause = "events INNER JOIN events_search ON events.id = events_search.event_id";

      // Set the order by clause based on the filter order
      switch (filter.order) {
        case "created_at":
          orderBy = "events.created_at DESC, events.id ASC";
          break;
        case "rank":
          orderBy = "events_search.rank, events.created_at DESC";
          break;
      }
    }

    if (conditions.length === 0) {
      // If no conditions, this filter matches all events
      filterQueries.push("1=1");
    } else {
      // AND logic within a single filter
      filterQueries.push(`(${conditions.join(" AND ")})`);
    }

    allParams.push(...params);

    // Track the most restrictive limit across all filters
    if (filter.limit !== undefined) {
      globalLimit = globalLimit === undefined ? filter.limit : Math.min(globalLimit, filter.limit);
    }
  }

  // Combine all filter conditions with OR logic
  const whereClause = filterQueries.length > 0 ? `WHERE ${filterQueries.join(" OR ")}` : "";

  let query = `
      SELECT ${joined ? "DISTINCT " : ""}${projection === "sync-pairs" ? "events.id, events.created_at" : "events.*"} FROM ${fromClause}
      ${whereClause}
      ORDER BY ${orderBy}
    `;

  // Apply global limit if specified
  if (globalLimit !== undefined && globalLimit > 0) {
    query += ` LIMIT ?`;
    allParams.push(globalLimit);
  }

  return { sql: query, params: allParams };
}

/** Builds a WHERE clause for events that match the given filters */
export function buildDeleteFiltersQuery(filters: FilterWithSearch | FilterWithSearch[]): {
  sql: string;
  params: any[];
} | null {
  const filterArray = Array.isArray(filters) ? filters : [filters];
  if (filterArray.length === 0) return null;

  const filterQueries: string[] = [];
  const allParams: any[] = [];

  for (const filter of filterArray) {
    const { conditions, params } = buildFilterConditions(filter);

    if (conditions.length === 0) {
      // If no conditions, this filter matches all events
      filterQueries.push("1=1");
    } else {
      // AND logic within a single filter
      filterQueries.push(`(${conditions.join(" AND ")})`);
    }

    allParams.push(...params);
  }

  // Combine all filter conditions with OR logic
  const whereClause = filterQueries.length > 0 ? `WHERE ${filterQueries.join(" OR ")}` : "";

  return {
    sql: whereClause, // Just return the WHERE clause
    params: allParams,
  };
}
