/* lib/istemciIp.ts senaryolari: npx tsx prisma/istemci-ip-test.ts */
import Fastify from 'fastify';
import { IC_AG_ARALIKLARI, istemciIp } from '../src/lib/istemciIp.js';

const app = Fastify({ trustProxy: IC_AG_ARALIKLARI });
app.get('/ip', async (req) => ({ ip: istemciIp(req) }));

const senaryolar: Array<[string, Record<string, string>, string]> = [
  ['Cloudflare uzerinden normal kullanici',
    { 'x-forwarded-for': '88.1.2.3, 172.70.1.1, 10.42.0.5', 'cf-connecting-ip': '88.1.2.3' }, '88.1.2.3'],
  ['Cloudflare uzerinden, XFF sahte sol ekli',
    { 'x-forwarded-for': '1.1.1.99, 88.1.2.3, 172.70.1.1, 10.42.0.5', 'cf-connecting-ip': '88.1.2.3' }, '88.1.2.3'],
  ['Dogrudan sunucuya, sahte XFF ve sahte CF basligi',
    { 'x-forwarded-for': '9.9.9.9, 77.7.7.7, 10.42.0.5', 'cf-connecting-ip': '9.9.9.9' }, '77.7.7.7'],
  ['Traefik basliklari silerse, Cloudflare uzerinden',
    { 'x-forwarded-for': '172.70.1.1, 10.42.0.5', 'cf-connecting-ip': '88.1.2.3' }, '88.1.2.3'],
  ['Traefik basliklari silerse, dogrudan',
    { 'x-forwarded-for': '77.7.7.7, 10.42.0.5', 'cf-connecting-ip': '9.9.9.9' }, '77.7.7.7'],
];

async function calistir() {
let hata = 0;
for (const [ad, basliklar, beklenen] of senaryolar) {
  const yanit = await app.inject({ method: 'GET', url: '/ip', headers: basliklar, remoteAddress: '10.42.0.244' });
  const ip = yanit.json().ip;
  const tamam = ip === beklenen;
  if (!tamam) hata++;
  console.log(`${tamam ? 'TAMAM' : 'HATA '} ${ad}: ${ip} (beklenen ${beklenen})`);
}
process.exit(hata ? 1 : 0);
}
void calistir();
