import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";

import { listRuntimeMemoryPage } from "../lib/tools/runtime-memory-pagination.ts";

const createdAt = "2026-12-14T12:00:00.123456+00:00";

function memory(number: number, fields: { is_core?: boolean | null; weight?: number | null } = {}) {
  return {
    id: `00000000-0000-0000-0000-${String(number).padStart(12, "0")}`,
    content: `Memory ${number}`,
    memory_type: "observation",
    weight: fields.weight === undefined ? 5 : fields.weight,
    is_core: fields.is_core === undefined ? false : fields.is_core,
    is_active: true,
    tags: [],
    created_at: createdAt
  };
}

function clientFor(read: (params: URLSearchParams) => ReturnType<typeof memory>[]) {
  return createClient("https://supabase.test", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        assert.equal(url.pathname, "/rest/v1/memories");
        return Response.json(read(url.searchParams));
      }
    }
  });
}

test("a memory page resumes past an archived boundary without skipping lower-ranked rows", async () => {
  const rows = Array.from({ length: 53 }, (_, index) => memory(53 - index));
  const boundary = rows[49];
  let requests = 0;
  const client = clientFor((params) => {
    requests += 1;
    assert.equal(params.get("agent"), "eq.soren");
    assert.equal(params.get("is_active"), "eq.true");
    assert.equal(params.get("limit"), "51");
    assert.equal(params.get("order"), "is_core.desc.nullsfirst,weight.desc.nullsfirst,created_at.desc.nullsfirst,id.desc.nullsfirst");
    assert.equal(params.has("offset"), false);

    const active = rows.filter((row) => row.is_active);
    if (requests === 1) {
      assert.equal(params.has("or"), false);
      return active.slice(0, 51);
    }

    assert.equal(params.get("or"), [
      "(is_core.lt.false",
      "and(is_core.eq.false,weight.lt.5)",
      `and(is_core.eq.false,weight.eq.5,created_at.lt.${createdAt})`,
      `and(is_core.eq.false,weight.eq.5,created_at.eq.${createdAt},id.lt.${boundary.id}))`
    ].join(","));
    return active.filter((row) => row.id < boundary.id);
  });

  const first = await listRuntimeMemoryPage(client, "soren", { limit: 50, includeInactive: false });
  assert.deepEqual(first.memories, rows.slice(0, 50));
  assert.ok(first.next_cursor);

  rows[0].is_active = false;
  boundary.is_active = false;

  const next = await listRuntimeMemoryPage(client, "soren", {
    limit: 50,
    includeInactive: false,
    cursor: first.next_cursor
  });
  assert.deepEqual(next.memories, rows.slice(50));
  assert.equal(next.next_cursor, null);
  assert.equal(requests, 2);
});

test("legacy null ranks page in the original order and keep the chosen archive filter", async () => {
  const boundary = memory(2, { is_core: null, weight: null });
  boundary.is_active = false;
  const older = memory(1);
  let requests = 0;
  const client = clientFor((params) => {
    requests += 1;
    assert.equal(params.get("agent"), "eq.varro");
    assert.equal(params.has("is_active"), false);
    if (requests === 1) return [boundary, older];

    assert.equal(params.get("or"), [
      "(is_core.not.is.null",
      "and(is_core.is.null,weight.not.is.null)",
      `and(is_core.is.null,weight.is.null,created_at.lt.${createdAt})`,
      `and(is_core.is.null,weight.is.null,created_at.eq.${createdAt},id.lt.${boundary.id}))`
    ].join(","));
    return [older];
  });

  const first = await listRuntimeMemoryPage(client, "varro", { limit: 1, includeInactive: true });
  assert.deepEqual(first.memories, [boundary]);
  assert.ok(first.next_cursor);

  await assert.rejects(
    listRuntimeMemoryPage(client, "varro", { limit: 1, includeInactive: false, cursor: first.next_cursor }),
    /same include_inactive setting/
  );
  const next = await listRuntimeMemoryPage(client, "varro", {
    limit: 1,
    includeInactive: true,
    cursor: first.next_cursor
  });
  assert.deepEqual(next, { memories: [older], next_cursor: null });
  assert.equal(requests, 2);
});

test("malformed cursors fail before querying memories", async () => {
  const client = clientFor(() => assert.fail("Unexpected request"));
  for (const cursor of ["", "not a cursor", Buffer.from("{}").toString("base64url")]) {
    await assert.rejects(
      listRuntimeMemoryPage(client, "soren", { limit: 20, includeInactive: false, cursor }),
      /Invalid memory cursor/
    );
  }
});
