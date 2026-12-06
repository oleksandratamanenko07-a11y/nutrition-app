/**
 * Нормалізація пошукового запиту та зіставлення слів.
 * Файл без імпортів — його можна перевіряти окремо (scripts/selftest.mjs).
 */

export const MAX_QUERY_LEN = 60;
export const MAX_TOKENS = 6;

/** Прибирає зайві пробіли (в тому числі нерозривні та в середині), приводить до NFC */
export function normalizeQuery(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\s ​]+/g, ' ')
    .trim()
    .slice(0, MAX_QUERY_LEN)
    .trim();
}

/**
 * Згортання для порівняння: нижній регістр, без діакритики (ą→a, ł→l, ó→o …).
 * «МОЛОКО», «Молоко» і «молоко» дають однаковий результат.
 */
export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/đ/g, 'd')
    .replace(/ø/g, 'o')
    .replace(/ß/g, 'ss')
    .replace(/ё/g, 'е');
}

/** Слова запиту: без службових символів, без повторів, не більше MAX_TOKENS */
export function tokenize(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of fold(normalizeQuery(raw)).split(/[^\p{L}\p{N}-]+/u)) {
    const tok = part.replace(/^-+|-+$/g, '');
    if (tok === '' || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

/** Слово збігається, якщо воно є в тексті; закінчення відкидаємо («лактозы» ≈ «лактози») */
export function tokenMatches(hay: string, tok: string): boolean {
  if (hay.includes(tok)) return true;
  return tok.length >= 5 && hay.includes(tok.slice(0, -1));
}

// ---------------- Опечатки ----------------

/** Скільки помилок у слові допустимо: до 3 літер — жодної, 4–6 — одна, довші — до двох */
export function maxTypos(len: number): number {
  return len <= 3 ? 0 : len <= 6 ? 1 : 2;
}

/**
 * Відстань редагування (вставка, видалення, заміна, перестановка сусідніх літер).
 * Якщо вона більша за limit — повертає limit + 1 (далі не рахуємо).
 */
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const n = a.length;
  const m = b.length;
  let prev2: number[] = [];
  let prev: number[] = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return limit + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[m] > limit ? limit + 1 : prev[m];
}

/**
 * Слово запиту схоже на слово тексту з урахуванням опечаток («sliedz» ≈ «sledz»).
 * Користувач міг ще не дописати слово, тому порівнюємо і з початком слова тексту.
 */
export function fuzzyWordHit(word: string, tok: string): boolean {
  const d = maxTypos(tok.length);
  if (d === 0 || word.length < 3) return false;
  if (editDistance(word, tok, d) <= d) return true;
  if (word.length > tok.length) {
    for (const k of [tok.length - 1, tok.length, tok.length + 1]) {
      if (k >= 3 && k <= word.length && editDistance(word.slice(0, k), tok, d) <= d) return true;
    }
  }
  return false;
}

const hayWords = (hay: string): string[] => hay.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Слово є в тексті точно (як і раніше) або з опечаткою */
export function tokenMatchesFuzzy(hay: string, tok: string): boolean {
  return tokenMatches(hay, tok) || hayWords(hay).some((w) => fuzzyWordHit(w, tok));
}

/**
 * Підказка «можливо, ви шукали»: слова запиту, яких немає у словнику, замінюються найближчими словами словника.
 * Повертає null, якщо виправляти нічого.
 */
export function correctTokens(tokens: string[], vocab: Iterable<string>): string[] | null {
  const words = [...new Set(vocab)];
  let changed = false;
  const out = tokens.map((tok) => {
    const d = maxTypos(tok.length);
    if (d === 0) return tok;
    if (words.some((w) => w === tok || (tok.length >= 4 && w.startsWith(tok)))) return tok; // слово відоме
    let best: { w: string; dist: number } | null = null;
    for (const w of words) {
      if (w.length < 3) continue;
      const dist = Math.min(editDistance(w, tok, d), w.length > tok.length ? editDistance(w.slice(0, tok.length), tok, d) + 0.5 : 9);
      if (dist <= d && (!best || dist < best.dist)) best = { w, dist };
    }
    if (best) {
      changed = true;
      return best.w;
    }
    return tok;
  });
  return changed ? out : null;
}

/** Скільки слів запиту знайдено у назві/бренді (порядок слів не важливий) */
export function matchCount(text: string, tokens: string[]): number {
  const hay = fold(text);
  return tokens.reduce((n, tok) => n + (tokenMatches(hay, tok) ? 1 : 0), 0);
}

/**
 * Відбирає й впорядковує елементи за кількістю знайдених слів.
 * strict — потрібні всі слова; інакше — хоча б одне.
 */
export function rankByTokens<T>(
  items: T[],
  textOf: (x: T) => string,
  tokens: string[],
  strict: boolean,
  fuzzy = false,
): T[] {
  const need = strict ? tokens.length : 1;
  return items
    .map((item, i) => {
      const hay = fold(textOf(item));
      let n = 0;
      let exact = 0;
      for (const tok of tokens) {
        if (tokenMatches(hay, tok)) {
          n += 1;
          exact += 1;
        } else if (fuzzy && tokenMatchesFuzzy(hay, tok)) n += 1;
      }
      return { item, i, n, exact };
    })
    .filter((x) => x.n >= need)
    .sort((a, b) => b.n - a.n || b.exact - a.exact || a.i - b.i)
    .map((x) => x.item);
}
