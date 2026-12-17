'use strict';
const crypto = require('crypto');

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Compute a random valid assignment (giver -> receiver) for the given participant ids.
 * Valid means: a bijection where nobody maps to themselves and no forbidden pair
 * (exclusions, treated as symmetric) is used. Any such bijection is a derangement made of
 * one or more cycles, so it can never end with "the last person only has themselves left".
 *
 * @param {number[]} ids
 * @param {Array<[number, number]>} pairs  excluded pairs (either direction is forbidden)
 * @returns {Map<number, number>|null}  null when no valid assignment exists
 */
function computeAssignment(ids, pairs = []) {
  const n = ids.length;
  if (n < 2) return null;

  const forbidden = new Set();
  for (const [a, b] of pairs) {
    forbidden.add(a + ':' + b);
    forbidden.add(b + ':' + a);
  }
  const allowed = (giver, receiver) => giver !== receiver && !forbidden.has(giver + ':' + receiver);

  // 1) Rejection sampling: uniform over all valid assignments. Succeeds quickly in practice
  //    (a random permutation is a derangement ~37% of the time).
  for (let attempt = 0; attempt < 300; attempt++) {
    const perm = shuffle(ids.slice());
    let ok = true;
    for (let i = 0; i < n; i++) {
      if (!allowed(ids[i], perm[i])) { ok = false; break; }
    }
    if (ok) return new Map(ids.map((g, i) => [g, perm[i]]));
  }

  // 2) Exact fallback for heavily constrained inputs: randomised bipartite perfect matching
  //    (Kuhn's algorithm). Returns null if and only if no valid assignment exists.
  const adj = new Map(ids.map((g) => [g, shuffle(ids.filter((r) => allowed(g, r)))]));
  const giverOf = new Map(); // receiver -> giver
  const augment = (giver, seen) => {
    for (const receiver of adj.get(giver)) {
      if (seen.has(receiver)) continue;
      seen.add(receiver);
      const current = giverOf.get(receiver);
      if (current === undefined || augment(current, seen)) {
        giverOf.set(receiver, giver);
        return true;
      }
    }
    return false;
  };
  for (const giver of shuffle(ids.slice())) {
    if (!augment(giver, new Set())) return null;
  }
  const result = new Map();
  for (const [receiver, giver] of giverOf) result.set(giver, receiver);
  return result;
}

module.exports = { computeAssignment, shuffle };
