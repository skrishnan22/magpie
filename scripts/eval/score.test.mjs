import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreQuery, summarize } from "./score.mjs";

const q = (expected, irrelevant) => ({ expected: expected.map((url) => ({ url })), irrelevant });

test("ranks the first right answer", () => {
  const s = scoreQuery(q(["b", "c"]), ["a", "b", "c", "d"], 8);
  assert.deepEqual([s.rank, s.hit1, s.hit5, s.rr], [2, false, true, 0.5]);
});

test("precision divides by k, so empty slots count against it", () => {
  assert.equal(scoreQuery(q(["a", "b"]), ["a", "b"], 8).precision, 0.25);
});

test("recall counts right answers within the top k", () => {
  assert.equal(scoreQuery(q(["a", "c", "e", "z"]), ["a", "x", "c", "e"], 3).recall, 0.5);
});

test("unjudged lists top-k results that have no verdict either way", () => {
  assert.deepEqual(scoreQuery(q(["a"], ["b"]), ["a", "b", "c", "d"], 3).unjudged, ["c"]);
});

test("reports how many results came back", () => {
  assert.equal(scoreQuery(q(["a"]), ["a", "b"], 8).returned, 2);
});

test("summarize averages rows and leaves out queries with no right answer", () => {
  const out = summarize([scoreQuery(q(["a"]), ["a"], 1), scoreQuery(q(["z"]), ["a"], 1), scoreQuery(q([]), ["a"], 1)]);
  assert.deepEqual([out.n, out.hit1, out.mrr, out.precision, out.recall], [3, 0.5, 0.5, 0.5, 0.5]);
});
