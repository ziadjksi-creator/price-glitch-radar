// HungerStation access layer: polite fetch + __NEXT_DATA__ parsing.
// Pages are server-rendered, so a plain HTTP GET already contains the menu JSON.

export const BASE = (process.env.BASE_URL || 'https://hungerstation.com').replace(/\/$/, '');
export const CITY = process.env.CITY || 'الرياض';
export const CITY_ENC = encodeURIComponent(CITY);

const UA = 'Mozilla/5.0 (compatible; price-glitch-radar/1.0; +https://github.com/ziadjksi-creator/price-glitch-radar)';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const stats = { requests: 0, errors: 0, retries: 0 };

/** GET html. Returns string, or null for 404/410. Throws after retries. */
export async function getHtml(url, { retries = 4, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let a = 0; a <= retries; a++) {
    try {
      stats.requests++;
      const res = await fetch(url, {
        headers: { 'user-agent': UA, 'accept-language': 'ar,en;q=0.5', accept: 'text/html' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404 || res.status === 410) return null;
      if (res.status === 429 || res.status >= 500) throw new Error('HTTP ' + res.status);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) {
      lastErr = e;
      stats.retries++;
      if (a < retries) await sleep(1500 * 2 ** a + Math.random() * 500);
    }
  }
  stats.errors++;
  throw lastErr;
}

/** Extract pageProps from the __NEXT_DATA__ script tag. */
export function pageProps(html) {
  if (!html) return null;
  const i = html.indexOf('id="__NEXT_DATA__"');
  if (i < 0) return null;
  const s = html.indexOf('>', i) + 1;
  const e = html.indexOf('</script>', s);
  if (s <= 0 || e < 0) return null;
  try {
    return JSON.parse(html.slice(s, e)).props.pageProps;
  } catch {
    return null;
  }
}

/** District slugs (as they appear, percent-encoded) linked from the city page. */
export function parseDistricts(html) {
  const re = new RegExp(
    `href="(?:https?://[^"/]+)?/sa-ar/restaurants/regions/${CITY_ENC}/([^"/?#]+)"`,
    'gi',
  );
  const seen = new Set();
  let m;
  while ((m = re.exec(html))) seen.add(m[1]);
  return [...seen];
}

export const districtUrl = (slug, page = 1) =>
  `${BASE}/sa-ar/restaurants/regions/${CITY_ENC}/${slug}${page > 1 ? `?page=${page}` : ''}`;

// The vendor page resolves by the trailing id; the slug text itself is irrelevant.
export const vendorUrl = (slug, id) => `${BASE}/sa-ar/restaurants/regions/${CITY_ENC}/${slug}/x-${id}`;

/** Vendors listed on a district page. */
export function parseVendorList(props) {
  const data = props?.vendorList?.data;
  if (!Array.isArray(data)) return [];
  return data
    .filter((v) => v && v.id && !v.isDarkstore && (v.vertical || 'restaurants') === 'restaurants')
    .map((v) => ({ id: v.id, c: v.chainId ?? null, n: v.chainName || '', s: v.status || '', l: v.location ? [v.location.latitude, v.location.longitude] : null }));
}

/** Items of a vendor page -> { id, c, n, s, i: { itemId: [price, name] } } */
export function parseVendor(props) {
  const v = props?.vendor;
  if (!v || !Array.isArray(props.vendorMenu)) return null;
  const items = {};
  for (const g of props.vendorMenu) {
    for (const it of g.items || []) {
      const price = parseFloat(it.price);
      if (!Number.isFinite(price) || !it.id || !it.name) continue;
      items[it.id] = [price, String(it.name).trim()];
    }
  }
  return { id: v.id, c: v.chain_id ?? null, n: v.chain_name || '', s: v.status || '', i: items };
}
