import { BlockList, isIP } from 'node:net';

/*
 * Gercek istemci IP'si — giris denemesi siniri ve denetim kaydi icin.
 *
 * Istek yolu: tarayici -> Cloudflare -> traefik -> frontend nginx -> backend.
 * Sunucunun IP'si acik oldugu icin Cloudflare atlanip dogrudan da
 * gelinebilir; o zaman X-Forwarded-For ve CF-Connecting-IP basliklarini
 * saldirgan istedigi gibi yazar.
 *
 * Bu yuzden basliklara korlemesine guvenilmez:
 *   1. Fastify yalnizca IC AG atlamalarina guvenir (trustProxy asagida).
 *      request.ip, X-Forwarded-For zincirinde sagdan ilk ic-ag-disi
 *      adrestir: traefik'e baglanan makine. Bu adresi zincirin solunu
 *      yazan saldirgan degistiremez.
 *   2. O makine Cloudflare'a aitse Cloudflare'in yazdigi CF-Connecting-IP
 *      gercek istemcidir (Cloudflare bu basligi her istekte ezer).
 *   3. Degilse istek Cloudflare'i atlamistir; baglanan adres kullanilir.
 *
 * 13 Aralik 2026: v1.22.43'te trustProxy yoktu, backend herkesi nginx
 * pod'unun adresinden goruyordu; giris siniri (dakikada 10) tum
 * kullanicilar icin ORTAKTI. v1.23.0'daki "trustProxy: true" ise zincirin
 * EN SOLUNU aliyordu; X-Forwarded-For yazan herkes sinirsiz deneme
 * yapabilirdi.
 */

/** Fastify trustProxy: yalnizca ozel ag ve geri donus adresleri */
export const IC_AG_ARALIKLARI = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
  'fc00::/7',
];

/* https://www.cloudflare.com/ips/ — degisirse buraya eklenir */
const CLOUDFLARE_V4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];
const CLOUDFLARE_V6 = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

const cloudflare = new BlockList();
for (const aralik of CLOUDFLARE_V4) {
  const [adres, onek] = aralik.split('/');
  cloudflare.addSubnet(adres, Number(onek), 'ipv4');
}
for (const aralik of CLOUDFLARE_V6) {
  const [adres, onek] = aralik.split('/');
  cloudflare.addSubnet(adres, Number(onek), 'ipv6');
}

/** "::ffff:1.2.3.4" gibi IPv4-eslemeli adresi duz IPv4'e cevirir */
function sadelestir(ip: string): string {
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

export function cloudflareAdresiMi(ip: string): boolean {
  const sade = sadelestir(ip);
  const tur = isIP(sade);
  if (tur === 4) return cloudflare.check(sade, 'ipv4');
  if (tur === 6) return cloudflare.check(sade, 'ipv6');
  return false;
}

export function istemciIp(request: {
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
}): string {
  const baglanan = sadelestir(request.ip ?? '');
  if (baglanan && cloudflareAdresiMi(baglanan)) {
    const cf = request.headers['cf-connecting-ip'];
    const deger = (Array.isArray(cf) ? cf[0] : cf)?.trim();
    if (deger && isIP(sadelestir(deger))) return sadelestir(deger);
  }
  return baglanan || 'bilinmiyor';
}
