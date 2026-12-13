-- FISIN ILK VE SON DUZENLENME ANI — 14 Aralik 2026 (v1.24.1)
--
-- Yalnizca fis duzenleme ekranindan kaydedilince yazilir. Eski fislerde
-- bos kalir: o bilgi daha once tutulmuyordu.

ALTER TABLE `Invoice` ADD COLUMN `firstEditedAt` DATETIME(3) NULL,
  ADD COLUMN `lastEditedAt` DATETIME(3) NULL;
