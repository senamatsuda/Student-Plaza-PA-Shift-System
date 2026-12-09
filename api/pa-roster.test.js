import assert from "node:assert/strict";
import test from "node:test";

test("only an explicit PA roster save writes names, and stale edits are rejected", async (t) => {
  const original = { id: 1, name: "先輩", is_active: true };
  const addedInSupabase = { id: 2, name: "追加メンバー", is_active: true };
  const tables = {
    names: [original, addedInSupabase],
    submissions: [{
      id: 10, name: original.name, date: "2027-01-05", monthKey: "2027-01",
      shiftType: "morning", start: "10:00", end: "13:00",
    }],
    confirmed_shifts: [{
      id: 20, name: original.name, date: "2027-01-05",
      shiftType: "morning", start: "10:00", end: "13:00",
      note: '__confirmed_meta__:{"slots":{"morning":"先輩"}}',
    }],
    special_days: [],
    workday_availability: [],
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://roster-test.example");
    const table = url.pathname.split("/").at(-1);
    const rows = tables[table];
    assert.ok(rows, `Unexpected table: ${table}`);
    requests.push({ table, method: options.method });

    if (options.method === "GET") {
      return Response.json(rows);
    }
    if (options.method === "POST") {
      const key = url.searchParams.get("on_conflict");
      for (const row of JSON.parse(options.body)) {
        const index = rows.findIndex((existing) => existing[key] === row[key]);
        if (index >= 0) rows[index] = row;
        else rows.push(row);
      }
      return new Response(null, { status: 201 });
    }
    if (options.method === "DELETE") {
      const ids = url.searchParams.get("id").slice(4, -1).split(",").map(Number);
      tables[table] = rows.filter((row) => !ids.includes(row.id));
      return new Response(null, { status: 204 });
    }
    assert.fail(`Unexpected method: ${options.method}`);
  });

  const originalEnvironment = { ...process.env };
  process.env.SUPABASE_URL = "https://roster-test.example";
  process.env.SUPABASE_SERVICE_KEY = "test-key";
  const { createStorage } = await import("./storage.js").finally(() => {
    for (const key of ["SUPABASE_URL", "SUPABASE_SERVICE_KEY"]) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  });
  const storage = createStorage();

  for (const legacyNames of [[original], [], undefined]) {
    await storage.write({
      names: legacyNames,
      submissions: tables.submissions,
      confirmedShifts: { "2027-01": { "2027-01-05|morning|先輩|先輩|10:00|13:00|morning": true } },
      specialDays: [{ id: 1, date: "2027-01-07", note: "特別日" }],
      workdayAvailability: [{ date: "2027-01-08", isAvailable: false }],
    });
  }
  assert.ok(requests.some(({ table, method }) => table === "special_days" && method === "POST"));
  assert.ok(requests.some(({ table, method }) => table === "workday_availability" && method === "POST"));
  assert.ok(requests.every(({ table }) => table !== "names"));
  assert.deepEqual(tables.names, [original, addedInSupabase]);

  await assert.rejects(
    storage.savePaRoster({ previousNames: [original], names: [] }),
    { statusCode: 409 }
  );
  assert.deepEqual(tables.names, [original, addedInSupabase]);

  const renamed = { ...original, name: "改名後", is_active: false };
  const newMember = { id: 3, name: "新規メンバー", is_active: true };
  await storage.savePaRoster({ previousNames: [original, addedInSupabase], names: [renamed, newMember] });
  assert.deepEqual(tables.names, [renamed, newMember]);
  assert.equal(tables.submissions[0].name, renamed.name);
  assert.equal(tables.confirmed_shifts[0].name, renamed.name);
  assert.match(tables.confirmed_shifts[0].note, /"morning":"改名後"/);
});
