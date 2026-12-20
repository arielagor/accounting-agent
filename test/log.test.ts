import { test } from "node:test";
import assert from "node:assert/strict";
import { errorText } from "../src/lib/log.js";

test("errorText is never empty, even for a refused connection", () => {
  const e = new AggregateError([new Error("connect ECONNREFUSED ::1:5433"), new Error("connect ECONNREFUSED 127.0.0.1:5433")]);
  assert.equal(e.message, "");
  assert.equal(errorText(e), "connect ECONNREFUSED ::1:5433; connect ECONNREFUSED 127.0.0.1:5433");
  assert.equal(errorText(new Error("boom")), "boom");
  assert.equal(errorText("plain"), "plain");
  assert.equal(errorText(new TypeError("")), "TypeError");
});
