// Pure scoring for the golden set; `got` is the ranked list of result URLs from a search with limit `k`.
export function scoreQuery(query, got, k) {
  const expected = new Set(query.expected.map((e) => e.url));
  const irrelevant = new Set(query.irrelevant);
  const top = got.slice(0, k);
  const rank = top.findIndex((url) => expected.has(url)) + 1; // 0 = not returned
  const relevant = top.filter((url) => expected.has(url)).length;
  return {
    hit1: rank === 1,
    hit5: rank >= 1 && rank <= 5,
    rr: rank ? 1 / rank : 0,
    rank,
    returned: top.length,
    // Negative queries have no right answer, so these two do not apply to them.
    precision: expected.size ? relevant / k : null,
    recall: expected.size ? relevant / expected.size : null,
    // Counted as wrong until someone adds them to `expected` or `irrelevant`.
    unjudged: top.filter((url) => !expected.has(url) && !irrelevant.has(url)),
  };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + Number(b), 0) / xs.length : 0);

export function summarize(rows) {
  const scored = rows.filter((r) => r.recall !== null);
  return {
    n: rows.length,
    hit1: mean(scored.map((r) => r.hit1)),
    hit5: mean(scored.map((r) => r.hit5)),
    mrr: mean(scored.map((r) => r.rr)),
    precision: mean(scored.map((r) => r.precision)),
    recall: mean(scored.map((r) => r.recall)),
  };
}
