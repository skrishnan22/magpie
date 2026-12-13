export interface Fused {
  id: string;
  score: number;
}

// Reciprocal Rank Fusion: each list contributes 1 / (k + rank), so items several retrievers agree on rise to the top.
// Only ranks matter, which is why keyword (bm25) and vector (cosine) results can be merged without normalizing scores.
export function reciprocalRankFusion(rankings: string[][], k = 60): Fused[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    for (const [rank, id] of [...new Set(ranking)].entries()) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
    }
  }
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Every term is quoted, so user input can never be parsed as FTS5 operators or column filters.
export function toFtsQuery(query: string, operator: "OR" | "AND" = "OR"): string | null {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])];
  return terms.length ? terms.map((t) => `"${t}"`).join(` ${operator} `) : null;
}
