-- FIS DISI STOK DEGISIKLIGI IZI — 14 Aralik 2026 (v1.24.0)
--
-- Excel yuklemesi, elle stok duzeltme, yeni kart baslangic stogu ve depo
-- transferi artik her degisiklikte bir satir yazar: kim, ne zaman, hangi
-- dosya, kac adetten kac adede. Gecmise donuk kayit yoktur.

CREATE TABLE `StockMovement` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `productId` INTEGER NOT NULL,
  `branchId` INTEGER NOT NULL,
  `type` VARCHAR(191) NOT NULL,
  `before` DOUBLE NOT NULL,
  `after` DOUBLE NOT NULL,
  `delta` DOUBLE NOT NULL,
  `userId` INTEGER NULL,
  `userName` VARCHAR(191) NOT NULL,
  `source` VARCHAR(191) NULL,
  `sourceId` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `StockMovement_productId_createdAt_idx`(`productId`, `createdAt`),
  INDEX `StockMovement_createdAt_idx`(`createdAt`),
  INDEX `StockMovement_sourceId_idx`(`sourceId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `StockMovement` ADD CONSTRAINT `StockMovement_productId_fkey`
  FOREIGN KEY (`productId`) REFERENCES `Product`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `StockMovement` ADD CONSTRAINT `StockMovement_branchId_fkey`
  FOREIGN KEY (`branchId`) REFERENCES `Branch`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `StockMovement` ADD CONSTRAINT `StockMovement_userId_fkey`
  FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
