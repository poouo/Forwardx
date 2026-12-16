import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureDatabaseSchema, retiredColumns } from "./dbSchema";
import { dbBool } from "./dbBoolean";

test("retired transport options are removed exactly once without touching business rows", async () => {
  const db = new Database(":memory:");
  try {
    await ensureDatabaseSchema(db);
    for (const [table, names] of retiredColumns) {
      for (const name of names) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" INTEGER DEFAULT 1`);
    }
    db.exec("ALTER TABLE forward_rules ADD COLUMN unrelated INTEGER DEFAULT 23");
    db.exec("INSERT INTO forward_rules (id, hostId, userId, name, sourcePort, targetIp, targetPort, tcpFastOpen) VALUES (1,2,3,'test',10000,'127.0.0.1',443,1)");
    await ensureDatabaseSchema(db);
    await ensureDatabaseSchema(db);
    for (const [table, names] of retiredColumns) {
      const columns = db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(table);
      for (const name of names) assert.ok(!columns.includes(name));
    }
    assert.deepEqual(db.prepare("SELECT name, tcpFastOpen, unrelated FROM forward_rules").get(), { name: "test", tcpFastOpen: 1, unrelated: 23 });
  } finally { db.close(); }
});

test("SQL booleans normalize driver strings and only use defaults for absent fields", () => {
  for (const value of [" 1 ", 1, true, "TRUE"]) assert.equal(dbBool(value), true);
  for (const value of ["false", "0", 0, false, "unknown"]) assert.equal(dbBool(value, true), false);
  for (const value of ["", null, undefined]) assert.equal(dbBool(value, true), true);
});
