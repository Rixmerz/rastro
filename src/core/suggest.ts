// "Did you mean …?" for a mistyped command or argument name.

/** Edit distance where swapping two neighbours counts as one slip. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** The known word closest to `given`, when it is close enough to be a slip. */
export function closest(given: string, known: readonly string[]): string | undefined {
  const word = given.toLowerCase();
  let best: { name: string; d: number } | undefined;
  for (const name of known) {
    const d = distance(word, name.toLowerCase());
    if (best === undefined || d < best.d) best = { name, d };
  }
  // One slip in a short word, two in a longer one: beyond that it is a guess.
  return best !== undefined && best.d <= (word.length <= 4 ? 1 : 2) ? best.name : undefined;
}
