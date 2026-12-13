-- GIDERLER — 14 Aralik 2026 (v1.25.0, Orhan)
--
-- Gider kalemleri (stok karti gibi acilir) ve gider kayitlari. Gider
-- kasadan bir kez duser, cariye yazilmaz; kasa hareketi Transaction'da
-- customerId bos olarak durur. Raporlar Expense.date'e gore sayar.
--
-- "Doviz cikisi" kalemi net kardan DUSULMEZ (netKardanDus = false): o para
-- mal odemesine gidiyor, malin maliyeti zaten satista kardan dusuluyor.

-- CreateTable
CREATE TABLE `ExpenseCategory` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(191) NOT NULL,
    `netKardanDus` BOOLEAN NOT NULL DEFAULT true,
    `aktif` BOOLEAN NOT NULL DEFAULT true,
    `sira` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ExpenseCategory_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Expense` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `categoryId` INTEGER NOT NULL,
    `amount` DOUBLE NOT NULL,
    `amountTl` DOUBLE NULL,
    `tryRate` DOUBLE NULL,
    `safeId` INTEGER NULL,
    `transactionId` INTEGER NULL,
    `description` VARCHAR(1000) NOT NULL DEFAULT '',
    `date` DATETIME(3) NOT NULL,
    `userId` INTEGER NULL,
    `userName` VARCHAR(191) NOT NULL DEFAULT '',
    `deletedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Expense_transactionId_key`(`transactionId`),
    INDEX `Expense_date_idx`(`date`),
    INDEX `Expense_categoryId_idx`(`categoryId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Expense` ADD CONSTRAINT `Expense_categoryId_fkey` FOREIGN KEY (`categoryId`) REFERENCES `ExpenseCategory`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Expense` ADD CONSTRAINT `Expense_safeId_fkey` FOREIGN KEY (`safeId`) REFERENCES `Safe`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Expense` ADD CONSTRAINT `Expense_transactionId_fkey` FOREIGN KEY (`transactionId`) REFERENCES `Transaction`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Expense` ADD CONSTRAINT `Expense_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- Varsayilan kalemler (her musteri icin; kullanici ekleyip degistirebilir)
INSERT INTO `ExpenseCategory` (`name`, `netKardanDus`, `sira`, `updatedAt`) VALUES
  ('Yemek ve İçecek', true, 10, CURRENT_TIMESTAMP(3)),
  ('Çay Ocağı', true, 20, CURRENT_TIMESTAMP(3)),
  ('Temizlik', true, 30, CURRENT_TIMESTAMP(3)),
  ('Kira', true, 40, CURRENT_TIMESTAMP(3)),
  ('Fatura (Elektrik, İnternet, Telefon)', true, 50, CURRENT_TIMESTAMP(3)),
  ('Nakliye ve Kargo', true, 60, CURRENT_TIMESTAMP(3)),
  ('Ambalaj', true, 70, CURRENT_TIMESTAMP(3)),
  ('Demirbaş', true, 80, CURRENT_TIMESTAMP(3)),
  ('Araç', true, 90, CURRENT_TIMESTAMP(3)),
  ('Diğer', true, 100, CURRENT_TIMESTAMP(3)),
  ('Döviz Çıkışı', false, 200, CURRENT_TIMESTAMP(3));
