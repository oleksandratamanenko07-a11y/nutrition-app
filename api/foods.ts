import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getUser } from './_lib/auth.js';
import { db } from './_lib/supabase.js';
import {
  flagSuspicious,
  OFF_FIELDS,
  OFF_USER_AGENT,
  parseOffProduct,
  parseSalResponse,
  SAL_BASE,
  SAL_FIELDS,
  SAL_LANGS,
  type FoodProduct,
} from './_lib/off.js';
import { correctTokens, normalizeQuery, rankByTokens, tokenize } from './_lib/search.js';
import { aggregateFrequent, type EntryRow } from './_lib/quick.js';
import { dictionaryWords, parseUsdaFoods, parseUsdaQuery } from './_lib/usda.js';
import { parseExtras } from './_lib/extras.js';
import { cleanPortion } from './_lib/portion.js';

const OFF_BASE = 'https://world.openfoodfacts.org';
const USDA_BASE = 'https://api.nal.usda.gov/fdc/v1';

interface FoodRow {
  id: string;
  barcode: string | null;
  name: string;
  brand: string | null;
  country: string | null;
  image_url: string | null;
  kcal_100: number | string | null;
  protein_100: number | string | null;
  fat_100: number | string | null;
  carbs_100: number | string | null;
  fiber_100?: number | string | null;
  sugar_100?: number | string | null;
  salt_100?: number | string | null;
  portion_g?: number | string | null;
  portion_name?: string | null;
  source?: string | null;
}

const num = (v: number | string | null): number | null => (v === null ? null : Number(v));

function fromRow(r: FoodRow): FoodProduct {
  const values = {
    kcal_100: num(r.kcal_100),
    protein_100: num(r.protein_100),
    fat_100: num(r.fat_100),
    carbs_100: num(r.carbs_100),
  };
  return {
    id: r.id,
    barcode: r.barcode,
    name: r.name,
    brand: r.brand,
    country: r.country,
    image_url: r.image_url,
    ...values,
    ...parseExtras(r),
    ...cleanPortion(r.portion_g, r.portion_name),
    source: 'saved',
    origin: r.source ?? null,
    kcal_from_kj: false,
    suspicious: flagSuspicious(values),
  };
}

async function offGet(url: string): Promise<Response> {
  return fetch(url, {
    headers: { 'User-Agent': OFF_USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(7000),
  });
}

/**
 * GET /api/foods?barcode=...  — продукт за штрихкодом (спершу свої, потім Open Food Facts)
 * GET /api/foods?q=...        — пошук за назвою (свої + Open Food Facts)
 * GET /api/foods?recent=1     — нещодавно використані продукти
 * GET /api/foods?frequent=1   — продукти, які користувач додає найчастіше (з останньою кількістю)
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  try {
    const supabase = db();
    const uid = user.id;
    const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : '');

    const barcode = one(req.query.barcode);
    if (barcode) {
      if (!/^\d{8,14}$/.test(barcode)) return res.status(400).json({ error: 'invalid_data' });

      const { data: saved, error } = await supabase
        .from('foods')
        .select('*')
        .eq('owner_id', uid)
        .eq('barcode', barcode)
        .order('last_used_at', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (saved) return res.status(200).json({ status: 'found', product: fromRow(saved as FoodRow) });

      let r: Response;
      try {
        r = await offGet(`${OFF_BASE}/api/v2/product/${barcode}?fields=${OFF_FIELDS}`);
      } catch {
        return res.status(200).json({ status: 'unavailable' });
      }
      if (r.status === 404) return res.status(200).json({ status: 'not_found' });
      if (!r.ok) return res.status(200).json({ status: 'unavailable' });

      const json = (await r.json()) as { status?: number; product?: unknown };
      const product = json.status === 0 ? null : parseOffProduct(json.product, barcode);
      if (!product) return res.status(200).json({ status: 'not_found' });
      return res.status(200).json({ status: 'found', product });
    }

    if (typeof req.query.q === 'string') {
      const q = normalizeQuery(req.query.q);
      const tokens = tokenize(q);
      // Порожній запит (або лише пробіли) нічого не шукає
      if (tokens.length === 0) return res.status(200).json({ saved: [], usda: [], off: [], off_error: false, usda_status: 'skipped' });
      if (q.length < 2) return res.status(400).json({ error: 'invalid_data' });

      // part=local — швидка частина (свої продукти + USDA), part=off — повільна (Open Food Facts).
      // Без part — усе разом (сумісність зі старим клієнтом).
      const part = one(req.query.part);
      const wantLocal = part !== 'off';
      const wantOff = part !== 'local';

      // Власні продукти: беремо продукти користувача й відбираємо за словами
      // (будь-який порядок слів, без регістру й діакритики, з урахуванням опечаток)
      const loadSaved = async (): Promise<FoodRow[]> => {
        const { data, error } = await supabase
          .from('foods')
          .select('*')
          .eq('owner_id', uid)
          .order('last_used_at', { ascending: false, nullsFirst: false })
          .limit(1000);
        if (error) throw error;
        return (data ?? []) as FoodRow[];
      };
      const savedText = (p: FoodProduct) => `${p.name} ${p.brand ?? ''}`;
      const vocabOf = (rows: FoodRow[]): Set<string> => {
        const v = new Set<string>(dictionaryWords());
        for (const r of rows) for (const w of tokenize(`${r.name} ${r.brand ?? ''}`)) v.add(w);
        return v;
      };

      // ---- Швидка частина ----
      const localPart = async () => {
        const rows = await loadSaved();
        const savedItems = rankByTokens(rows.map(fromRow), savedText, tokens, true, true).slice(0, 10);

        const usdaRes = await (async (): Promise<{ items: FoodProduct[]; status: 'ok' | 'error' | 'no_key' | 'skipped' }> => {
          const uq = parseUsdaQuery(q);
          if (!uq) return { items: [], status: 'skipped' };
          const key = process.env.USDA_API_KEY;
          if (!key) return { items: [], status: 'no_key' };
          try {
            const url =
              `${USDA_BASE}/foods/search?api_key=${encodeURIComponent(key)}` +
              `&query=${encodeURIComponent(uq.terms.join(' '))}` +
              `&dataType=Foundation,SR%20Legacy&pageSize=50`;
            const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
            if (!r.ok) return { items: [], status: 'error' };
            return { items: parseUsdaFoods(await r.json(), uq, flagSuspicious), status: 'ok' };
          } catch {
            return { items: [], status: 'error' };
          }
        })();

        // Не дублюємо: те, що вже є в особистій базі (та сама назва й значення), з USDA не показуємо
        const sig = (p: FoodProduct) => [p.name, p.kcal_100, p.protein_100, p.fat_100, p.carbs_100].join('|');
        const have = new Set(savedItems.map(sig));
        const usdaItems = usdaRes.items.filter((p) => !have.has(sig(p)));

        // Нічого не знайшли — пробуємо підказати виправлення («sliedz» → «sledz»)
        let suggest: string | null = null;
        if (savedItems.length === 0 && usdaItems.length === 0) {
          const fixed = correctTokens(tokens, vocabOf(rows));
          if (fixed) suggest = fixed.join(' ');
        }
        return { saved: savedItems, usda: usdaItems, usda_status: usdaRes.status, suggest };
      };

      // ---- Повільна частина: Open Food Facts ----
      const offPart = async (): Promise<{ off: FoodProduct[]; off_error: boolean }> => {
        const started = Date.now();
        // Новий пошук (Search-a-licious): швидший, розуміє uk/pl/ru/en
        const salSearch = async (terms: string[]): Promise<FoodProduct[]> => {
          const url =
            `${SAL_BASE}/search?q=${encodeURIComponent(terms.join(' '))}` +
            `&langs=${SAL_LANGS}&page_size=24&fields=${SAL_FIELDS}`;
          const r = await fetch(url, { headers: { 'User-Agent': OFF_USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
          if (!r.ok) throw new Error(`sal ${r.status}`);
          return parseSalResponse(await r.json());
        };
        // Старий пошук — запасний
        const legacySearch = async (terms: string[]): Promise<FoodProduct[]> => {
          const url =
            `${OFF_BASE}/cgi/search.pl?search_terms=${encodeURIComponent(terms.join(' '))}` +
            `&search_simple=1&action=process&json=1&page_size=24&fields=${OFF_FIELDS}`;
          const r = await fetch(url, {
            headers: { 'User-Agent': OFF_USER_AGENT, Accept: 'application/json' },
            signal: AbortSignal.timeout(5500),
          });
          if (!r.ok) throw new Error(`off ${r.status}`);
          const json = (await r.json()) as { products?: unknown[] };
          return (json.products ?? []).map((p) => parseOffProduct(p)).filter((p): p is FoodProduct => p !== null);
        };

        let failed = 0;
        // Обидва пошуки йдуть одночасно (щоб не чекати таймауту першого); перевага — за новим
        const find = async (terms: string[]): Promise<FoodProduct[]> => {
          const [sal, legacy] = await Promise.allSettled([salSearch(terms), legacySearch(terms)]);
          if (sal.status === 'rejected' && legacy.status === 'rejected') failed += 1;
          const pick = (r: PromiseSettledResult<FoodProduct[]>, strict: boolean) =>
            r.status === 'fulfilled' ? rankByTokens(r.value, savedText, terms, strict, true) : [];
          let items = pick(sal, true);
          if (items.length === 0) items = pick(legacy, true);
          // Якщо за всіма словами нічого немає — беремо ті, де збігається хоча б одне слово
          if (items.length === 0 && terms.length > 1) {
            items = [...pick(sal, false), ...pick(legacy, false)].slice(0, 15);
          }
          return items;
        };

        try {
          let items = await find(tokens);
          // Порожньо: пробуємо виправлену версію запиту, якщо лишається час (ліміт функції 10 с)
          if (items.length === 0 && Date.now() - started < 4500) {
            const fixed = correctTokens(tokens, vocabOf(await loadSaved()));
            if (fixed) items = await find(fixed);
          }
          // Помилка лише тоді, коли обидва джерела не відповіли на всі спроби
          return { off: items.slice(0, 15), off_error: items.length === 0 && failed > 0 };
        } catch {
          return { off: [], off_error: true };
        }
      };

      const [local, off] = await Promise.all([
        wantLocal ? localPart() : Promise.resolve(null),
        wantOff ? offPart() : Promise.resolve(null),
      ]);
      return res.status(200).json({
        ...(local ?? {}),
        ...(off ?? {}),
      });
    }

    if (one(req.query.frequent)) {
      const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const { data: rows, error } = await supabase
        .from('diary_entries')
        .select('food_id,name,meal,amount_g,kcal_100,protein_100,fat_100,carbs_100,fiber_100,sugar_100,salt_100,entry_date,created_at,recipe_snapshot')
        .eq('owner_id', uid)
        .gte('entry_date', since)
        .order('entry_date', { ascending: false })
        .limit(3000);
      if (error) throw error;
      const top = aggregateFrequent((rows ?? []) as EntryRow[], 10, 2);

      const ids = top.map((t) => t.food_id).filter((x): x is string => !!x);
      const foods = new Map<string, FoodRow>();
      if (ids.length > 0) {
        const { data: fr, error: fe } = await supabase.from('foods').select('*').eq('owner_id', uid).in('id', ids);
        if (fe) throw fe;
        for (const f of (fr ?? []) as FoodRow[]) foods.set(f.id, f);
      }
      const items = top.map((t) => {
        const row = t.food_id ? foods.get(t.food_id) : undefined;
        const values = {
          kcal_100: t.kcal_100,
          protein_100: t.protein_100,
          fat_100: t.fat_100,
          carbs_100: t.carbs_100,
        };
        const base: FoodProduct = row
          ? fromRow(row)
          : {
              id: null, barcode: null, name: t.name, brand: null, country: null, image_url: null,
              ...values, fiber_100: t.fiber_100, sugar_100: t.sugar_100, salt_100: t.salt_100,
              source: 'saved', kcal_from_kj: false, suspicious: flagSuspicious(values),
            };
        return { ...base, last_amount_g: t.last_amount_g, days: t.days };
      });
      return res.status(200).json({ items });
    }

    if (one(req.query.recent)) {
      const { data, error } = await supabase
        .from('foods')
        .select('*')
        .eq('owner_id', uid)
        .not('last_used_at', 'is', null)
        .order('last_used_at', { ascending: false })
        .limit(10);
      if (error) throw error;
      return res.status(200).json({ saved: (data ?? []).map((r) => fromRow(r as FoodRow)) });
    }

    return res.status(400).json({ error: 'invalid_data' });
  } catch (e) {
    console.error('foods api error', e);
    return res.status(500).json({ error: 'server_error' });
  }
}
