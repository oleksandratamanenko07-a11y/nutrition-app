import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getUser } from './_lib/auth.js';
import { db } from './_lib/supabase.js';

/** GET /api/days — усі дні, у які користувач вів щоденник (для медалей і серій). */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  }
  try {
    const supabase = db();
    const { data, error } = await supabase
      .from('logged_days')
      .select('day')
      .eq('owner_id', user.id)
      .order('day', { ascending: true })
      .limit(5000);
    if (error) throw error;

    // Дні, у які записи є ЗАРАЗ: від них рахується поточна серія. Якщо користувач видалив усі записи дня,
    // серія коротшає, а «усього днів» і медалі лишаються (вони беруться з logged_days).
    // PostgREST віддає не більше 1000 рядків за запит, тому читаємо сторінками, свіжіші записи першими.
    const since = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
    const active = new Set<string>();
    for (let page = 0; page < 6; page++) {
      const { data: rows, error: e2 } = await supabase
        .from('diary_entries')
        .select('entry_date')
        .eq('owner_id', user.id)
        .gte('entry_date', since)
        .order('entry_date', { ascending: false })
        .range(page * 1000, page * 1000 + 999);
      if (e2) throw e2;
      for (const r of rows ?? []) active.add(r.entry_date as string);
      if (!rows || rows.length < 1000) break;
    }
    return res.status(200).json({
      days: (data ?? []).map((r: { day: string }) => r.day),
      active: [...active].sort(),
    });
  } catch (e) {
    console.error('days api error', e);
    return res.status(500).json({ error: 'server_error' });
  }
}
