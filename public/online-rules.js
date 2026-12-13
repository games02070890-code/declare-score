// Declare house rules, shared by the server and the phones.
// A card is { id, r, s }: r = 1..13 (A..K), s = "S" | "H" | "D" | "C".

export const RANK_LABEL = { 1: "A", 11: "J", 12: "Q", 13: "K" };
export const SUIT_SYMBOL = { S: "♠", H: "♥", D: "♦", C: "♣" };
export const rankLabel = (r) => RANK_LABEL[r] || String(r);
export const cardText = (c) => rankLabel(c.r) + SUIT_SYMBOL[c.s];
export const cardValue = (c) => c.r; // A 1, 2..10 face value, J 11, Q 12, K 13
export const handValue = (cards) => cards.reduce((t, c) => t + cardValue(c), 0);

// true if the ranks form one unbroken run, allowing K-A-2 to wrap around
function isRun(ranks) {
  const set = new Set(ranks);
  if (set.size !== ranks.length) return false; // no repeated ranks in a sequence
  const n = ranks.length;
  for (const start of set) {
    let ok = true;
    for (let k = 0; k < n; k++) {
      if (!set.has(((start - 1 + k) % 13) + 1)) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

// What a group of cards is, and whether it may be discarded together.
export function classifyDiscard(cards) {
  const n = cards.length;
  if (!n) return { ok: false, reason: "Pick at least one card to discard." };
  if (n === 1) return { ok: true, kind: "single", label: "1 card" };
  if (cards.every((c) => c.r === cards[0].r)) {
    return { ok: true, kind: "set", label: `${n} × ${rankLabel(cards[0].r)}` };
  }
  const ranks = cards.map((c) => c.r);
  if (isRun(ranks)) {
    const pure = cards.every((c) => c.s === cards[0].s);
    if (pure) {
      if (n >= 3) return { ok: true, kind: "pure", label: "pure sequence" };
      return { ok: false, reason: "A same-suit sequence needs at least 3 cards." };
    }
    if (n >= 5) return { ok: true, kind: "impure", label: "mixed-suit sequence" };
    return { ok: false, reason: "A mixed-suit sequence needs at least 5 cards." };
  }
  return { ok: false, reason: "These cards can't be discarded together." };
}

// sort for display: by rank, then suit
const SUIT_ORDER = { S: 0, H: 1, C: 2, D: 3 };
export const sortHand = (cards) =>
  [...cards].sort((a, b) => a.r - b.r || SUIT_ORDER[a.s] - SUIT_ORDER[b.s] || a.id - b.id);

// Wrong declare: the lowest of the other players scores 0.
// A tie on points goes to whoever holds fewer cards; still tied (or counts unknown) = all of them score 0.
export function lowestWinners(raw, declarer, counts = {}) {
  const others = Object.keys(raw).filter((id) => id !== declarer);
  if (!others.length) return [];
  const low = Math.min(...others.map((id) => raw[id]));
  let tied = others.filter((id) => raw[id] === low);
  if (tied.length > 1 && tied.every((id) => Number.isFinite(counts[id]))) {
    const fewest = Math.min(...tied.map((id) => counts[id]));
    tied = tied.filter((id) => counts[id] === fewest);
  }
  return tied;
}
