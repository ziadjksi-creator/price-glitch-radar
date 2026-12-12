// Tiny HungerStation look-alike (same __NEXT_DATA__ shapes) used for offline end-to-end tests.
import http from 'node:http';

const CITY = encodeURIComponent('الرياض');
const DISTRICTS = ['الياسمين', 'العليا'].map(encodeURIComponent);

// 3 chains x several branches; every vendor has 12 items with the same ids/prices per chain
export function buildData() {
  const chains = [
    { id: 1, name: 'برجر هاوس', base: [78, 45, 30, 22, 18, 16, 15, 12, 9, 8, 6, 3] },
    { id: 2, name: 'مطعم الشرق', base: [120, 95, 60, 40, 35, 25, 20, 18, 10, 8, 5, 4] },
    { id: 3, name: 'بيتزا ستار', base: [55, 49, 39, 35, 29, 25, 19, 15, 12, 9, 7, 5] },
  ];
  const vendors = {};
  let id = 1000;
  for (const c of chains) {
    for (let b = 0; b < 8; b++) {
      id++;
      vendors[id] = {
        id, chain_id: c.id, chain_name: c.name, status: b % 5 === 0 ? 'CLOSE' : 'OPEN',
        district: DISTRICTS[b % 2],
        items: c.base.map((p, k) => ({ id: c.id * 100000 + k, name: `${c.name} صنف ${k + 1}`, price: String(p) })),
      };
    }
  }
  return vendors;
}

export function startMock(port = 0) {
  const vendors = buildData();
  const page = (props) =>
    `<!DOCTYPE html><html><body><main></main><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: props } })}</script></body></html>`;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const parts = u.pathname.split('/').filter(Boolean); // sa-ar restaurants regions CITY [district [x-id]]
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };

    if (u.pathname === '/__set') { // test control: /__set?v=1001&item=100000&price=8
      const v = vendors[u.searchParams.get('v')];
      const it = v.items.find((x) => String(x.id) === u.searchParams.get('item'));
      it.price = u.searchParams.get('price');
      return send(200, 'ok');
    }
    if (parts[0] === '_next' && parts[1] === 'data') { // /_next/data/BUILD/sa-ar/restaurants/regions/CITY/DISTRICT[/x-ID].json
      const jsend = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const segs = parts.slice(3).map((x) => x.replace(/\.json$/, ''));
      const district = segs[4];
      const m = /^x-(\d+)$/.exec(segs[5] || '');
      if (!m) {
        const pageNo = Number(u.searchParams.get('page') || 1);
        const all = Object.values(vendors).filter((v) => v.district === district);
        const data = all.slice((pageNo - 1) * 10, pageNo * 10).map((v) => ({ id: v.id, chainId: v.chain_id, chainName: v.chain_name, status: v.status, vertical: 'restaurants', isDarkstore: false, location: { latitude: 24.8 + v.id / 1e5, longitude: 46.6 } }));
        return jsend(200, { pageProps: { vendorList: { data, pagination: { currentPage: pageNo, pageCount: Math.ceil(all.length / 10) } } } });
      }
      const v = vendors[m[1]];
      if (!v) return jsend(404, {});
      return jsend(200, { pageProps: { vendor: { id: v.id, chain_id: v.chain_id, chain_name: v.chain_name, status: v.status }, vendorMenu: [{ id: 1, name: 'قائمة', items: v.items }] } });
    }
    if (parts[0] !== 'sa-ar' || parts[2] !== 'regions') return send(404, 'nf');
    if (parts.length === 4) {
      return send(200, `<html><body><script id="__NEXT_DATA__" type="application/json">{"buildId":"TESTBUILD","props":{"pageProps":{}}}</script>${DISTRICTS.map((d) => `<a href="/sa-ar/restaurants/regions/${CITY}/${d}">${d}</a>`).join('')}</body></html>`);
    }
    const district = parts[4];
    if (parts.length === 5) {
      const pageNo = Number(u.searchParams.get('page') || 1);
      const all = Object.values(vendors).filter((v) => v.district === district);
      const data = all.slice((pageNo - 1) * 10, pageNo * 10).map((v) => ({
        id: v.id, chainId: v.chain_id, chainName: v.chain_name, status: v.status, vertical: 'restaurants', isDarkstore: false,
      }));
      return send(200, page({ vendorList: { data, pagination: { currentPage: pageNo, pageCount: Math.ceil(all.length / 10) } } }));
    }
    const m = /^x-(\d+)$/.exec(parts[5] || '');
    const v = m && vendors[m[1]];
    if (!v) return send(404, 'nf');
    return send(200, page({
      vendor: { id: v.id, chain_id: v.chain_id, chain_name: v.chain_name, status: v.status },
      vendorMenu: [{ id: 1, name: 'قائمة', items: v.items.map((i) => ({ ...i, calories: 0 })) }],
    }));
  });

  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port, vendors })));
}
