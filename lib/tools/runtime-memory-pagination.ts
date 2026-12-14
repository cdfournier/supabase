import type { SupabaseClient } from "@supabase/supabase-js";

const MEMORY_ORDER = ["is_core", "weight", "created_at", "id"] as const;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Keep the database's fractional seconds so rows in the same millisecond stay ordered.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

type MemoryPosition = {
  is_core: boolean | null;
  weight: number | null;
  created_at: string;
  id: string;
};

type MemoryCursor = MemoryPosition & { include_inactive: boolean };

export async function listRuntimeMemoryPage(
  supabase: SupabaseClient,
  agent: string,
  { limit, includeInactive, cursor }: { limit: number; includeInactive: boolean; cursor?: unknown }
) {
  const position = readCursor(cursor, includeInactive);
  let query = supabase
    .from("memories")
    .select("id, content, memory_type, weight, is_core, is_active, tags, created_at")
    .eq("agent", agent);

  if (!includeInactive) {
    query = query.eq("is_active", true);
  }

  // DESC already put nulls first in the original listing.
  for (const column of MEMORY_ORDER) {
    query = query.order(column, { ascending: false, nullsFirst: true });
  }

  if (position) {
    query = query.or(afterPosition(position));
  }

  const { data, error } = await query.limit(limit + 1);
  if (error) {
    throw new Error(`Could not list memories: ${error.message}`);
  }

  const rows = data ?? [];
  const memories = rows.slice(0, limit);
  return {
    memories,
    next_cursor: rows.length > limit ? writeCursor(memories[memories.length - 1], includeInactive) : null
  };
}

function afterPosition(position: MemoryPosition) {
  return MEMORY_ORDER.map((column, index) => {
    const value = position[column];
    const after = value === null ? `${column}.not.is.null` : `${column}.lt.${value}`;
    if (index === 0) return after;

    const prefix = MEMORY_ORDER.slice(0, index).map((key) => {
      const equal = position[key];
      return equal === null ? `${key}.is.null` : `${key}.eq.${equal}`;
    });
    return `and(${prefix.join(",")},${after})`;
  }).join(",");
}

function writeCursor(position: MemoryPosition, includeInactive: boolean) {
  const { is_core, weight, created_at, id } = position;
  const cursor: MemoryCursor = { is_core, weight, created_at, id, include_inactive: includeInactive };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function readCursor(value: unknown, includeInactive: boolean): MemoryCursor | null {
  if (value === undefined) return null;

  const invalid = new Error("Invalid memory cursor. Use the returned next_cursor with the same include_inactive setting.");
  if (typeof value !== "string" || value.length > 512 || !/^[\w-]+$/.test(value)) {
    throw invalid;
  }

  let cursor: Partial<MemoryCursor> | null;
  try {
    cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }

  if (
    !cursor ||
    cursor.include_inactive !== includeInactive ||
    (cursor.is_core !== null && typeof cursor.is_core !== "boolean") ||
    (cursor.weight !== null &&
      (typeof cursor.weight !== "number" ||
        !Number.isInteger(cursor.weight) ||
        cursor.weight < -2147483648 ||
        cursor.weight > 2147483647)) ||
    typeof cursor.created_at !== "string" ||
    !TIMESTAMP.test(cursor.created_at) ||
    !Number.isFinite(Date.parse(cursor.created_at)) ||
    typeof cursor.id !== "string" ||
    !UUID.test(cursor.id)
  ) {
    throw invalid;
  }

  return cursor as MemoryCursor;
}
