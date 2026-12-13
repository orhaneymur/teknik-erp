import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { API_BASE, ensureArray } from '../../lib/api';
import type { Donem, Gider, Kalem, Kasa, Ozet } from './ortak';

/** Gider kalemleri ve kasalar (tum gider sayfalari) */
export function useGiderTanimlari() {
  const [kalemler, setKalemler] = useState<Kalem[]>([]);
  const [kasalar, setKasalar] = useState<Kasa[]>([]);
  const [hazir, setHazir] = useState(false);

  const kalemleriYenile = useCallback(
    () =>
      axios
        .get<{ success: boolean; data: Kalem[] }>(`${API_BASE}/api/expenses/categories`)
        .then((r) => setKalemler(ensureArray(r.data.data)))
        .catch(() => undefined),
    []
  );

  useEffect(() => {
    void Promise.all([
      kalemleriYenile(),
      axios
        .get<{ success: boolean; data: Kasa[] }>(`${API_BASE}/api/settings/safes`)
        .then((r) => setKasalar(ensureArray(r.data.data)))
        .catch(() => undefined),
    ]).then(() => setHazir(true));
  }, [kalemleriYenile]);

  return { kalemler, kasalar, hazir, kalemleriYenile };
}

/** Secilen donemin giderleri ve ozeti */
export function useGiderler(donem: Donem | null, onHata?: (mesaj: string) => void) {
  const [kayitlar, setKayitlar] = useState<Gider[]>([]);
  const [ozet, setOzet] = useState<Ozet | null>(null);
  const [yukleniyor, setYukleniyor] = useState(true);
  const from = donem?.from;
  const to = donem?.to;

  const yenile = useCallback(
    () =>
      axios
        .get<{ success: boolean; data: { kayitlar: Gider[]; ozet: Ozet } }>(`${API_BASE}/api/expenses`, {
          params: { from, to },
        })
        .then((r) => {
          setKayitlar(ensureArray(r.data.data.kayitlar));
          setOzet(r.data.data.ozet);
        })
        .catch(() => onHata?.('Giderler yüklenemedi.'))
        .finally(() => setYukleniyor(false)),
    [from, to, onHata]
  );

  useEffect(() => {
    void yenile();
  }, [yenile]);

  return { kayitlar, ozet, yukleniyor, yenile };
}
