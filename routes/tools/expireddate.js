const express = require("express");
const { PrismaClient: PrismaClient2026, Prisma: Prisma2026 } = require("../../generated/dbtrans2026");

const router = express.Router();
// Batch corrections are made in the current operational database only.
const prisma = new PrismaClient2026({ log: ['warn', 'error'] });
const P = Prisma2026;

const MIN_SEARCH_LENGTH = 3;
const MAX_BATCHES = 200;

const searchFilter = (search) => {
  const like = `%${search}%`;
  return P.sql`(i.KodeItem LIKE ${like} OR i.NamaBarang LIKE ${like} OR bnt.BatchNumber LIKE ${like})`;
};

const readSearch = (req, res) => {
  const search = req.query.search?.trim() || '';
  if (search.length < MIN_SEARCH_LENGTH) {
    res.status(400).json({ error: `Ketik minimal ${MIN_SEARCH_LENGTH} karakter kode barang, nama barang, atau batch number` });
    return null;
  }
  return search;
};

// Batch transactions matching an item code, item name or batch number.
router.get("/", async (req, res) => {
  try {
    const search = readSearch(req, res);
    if (search === null) return;

    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.per_page) || 10;
    const skip = (page - 1) * pageSize;

    const fromWhere = P.sql`
      FROM BatchNumberTransactions bnt
      JOIN InventoryStocks ist ON ist.InventoryStockId = bnt.InventoryStockId
      JOIN Inventories i ON i.InventoryId = ist.InventoryId
      WHERE ${searchFilter(search)}
    `;

    const [rows, totalResult] = await Promise.all([
      prisma.$queryRaw`
        SELECT
          bnt.BatchNumberTransactionId,
          bnt.ParentTransaction AS NoTransaksi,
          FORMAT(bnt.TanggalTransaksi, 'yyyy-MM-dd') AS TglTransaksi,
          i.KodeItem,
          i.NamaBarang,
          bnt.BatchNumber,
          FORMAT(bnt.TglExpired, 'yyyy-MM-dd') AS TglExpired
        ${fromWhere}
        ORDER BY i.KodeItem, bnt.BatchNumber, bnt.TanggalTransaksi, bnt.ParentTransaction
        OFFSET ${skip} ROWS FETCH NEXT ${pageSize} ROWS ONLY
      `,
      prisma.$queryRaw`SELECT COUNT(*) AS total ${fromWhere}`,
    ]);

    res.json({ data: rows, pagination: { page, pageSize, total: Number(totalResult[0]?.total || 0) } });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to fetch batch transactions", details: error.message });
  }
});

// Item + batch combinations in the search result, each with its distinct expiry dates
// and how many transactions carry each date. These are the only dates a batch can be set to.
router.get("/batches", async (req, res) => {
  try {
    const search = readSearch(req, res);
    if (search === null) return;

    const rows = await prisma.$queryRaw`
      SELECT
        i.KodeItem,
        i.NamaBarang,
        bnt.BatchNumber,
        FORMAT(bnt.TglExpired, 'yyyy-MM-dd') AS TglExpired,
        COUNT(*) AS JmlTransaksi
      FROM BatchNumberTransactions bnt
      JOIN InventoryStocks ist ON ist.InventoryStockId = bnt.InventoryStockId
      JOIN Inventories i ON i.InventoryId = ist.InventoryId
      WHERE ${searchFilter(search)}
      GROUP BY i.KodeItem, i.NamaBarang, bnt.BatchNumber, FORMAT(bnt.TglExpired, 'yyyy-MM-dd')
      ORDER BY i.KodeItem, bnt.BatchNumber, TglExpired
    `;

    const batches = new Map();
    for (const row of rows) {
      const key = `${row.KodeItem}\u0000${row.BatchNumber}`;
      if (!batches.has(key)) {
        batches.set(key, {
          KodeItem: row.KodeItem,
          NamaBarang: row.NamaBarang,
          BatchNumber: row.BatchNumber,
          expiredDates: [],
        });
      }
      batches.get(key).expiredDates.push({ TglExpired: row.TglExpired, JmlTransaksi: Number(row.JmlTransaksi) });
    }

    const data = [...batches.values()];
    res.json({ data: data.slice(0, MAX_BATCHES), truncated: data.length > MAX_BATCHES });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to fetch batches", details: error.message });
  }
});

// Every item + batch (across all items, no search needed) whose transactions carry more than
// one expiry date, listed once per distinct date. An empty expiry date counts as a date of its own.
router.get("/double", async (req, res) => {
  try {
    const rows = await prisma.$queryRaw`
      WITH batches AS (
        SELECT ist.InventoryId, bnt.BatchNumber, CONVERT(date, bnt.TglExpired) AS TglExpired
        FROM BatchNumberTransactions bnt
        JOIN InventoryStocks ist ON ist.InventoryStockId = bnt.InventoryStockId
      ),
      doubles AS (
        SELECT InventoryId, BatchNumber
        FROM batches
        GROUP BY InventoryId, BatchNumber
        HAVING COUNT(DISTINCT TglExpired) + MAX(CASE WHEN TglExpired IS NULL THEN 1 ELSE 0 END) > 1
      )
      SELECT DISTINCT
        i.KodeItem,
        i.NamaBarang,
        b.BatchNumber,
        FORMAT(b.TglExpired, 'yyyy-MM-dd') AS TglExpired
      FROM batches b
      JOIN doubles d ON d.InventoryId = b.InventoryId AND d.BatchNumber = b.BatchNumber
      JOIN Inventories i ON i.InventoryId = b.InventoryId
      ORDER BY i.KodeItem, b.BatchNumber, TglExpired
    `;

    res.json({ data: rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to fetch double expired dates", details: error.message });
  }
});

// Set one expiry date on every record of an item + batch: the batch ledger and the source
// documents (receipts, purchase bills, inventory transactions). ADM only.
router.post("/update", async (req, res) => {
  try {
    if (req.user.role !== 'ADM') {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { kodeItem, batchNumber, tglExpired } = req.body;
    if (!kodeItem || !batchNumber || !/^\d{4}-\d{2}-\d{2}$/.test(tglExpired || '')) {
      return res.status(400).json({ error: "kodeItem, batchNumber dan tglExpired (yyyy-MM-dd) wajib diisi" });
    }

    const items = await prisma.$queryRaw`SELECT InventoryId FROM Inventories WHERE KodeItem = ${kodeItem}`;
    if (items.length !== 1) {
      return res.status(404).json({ error: `Barang ${kodeItem} tidak ditemukan` });
    }
    const inventoryId = items[0].InventoryId;

    const stockOfItem = P.sql`SELECT InventoryStockId FROM InventoryStocks WHERE InventoryId = ${inventoryId}`;

    const existing = await prisma.$queryRaw`
      SELECT FORMAT(TglExpired, 'yyyy-MM-dd') AS TglExpired, COUNT(*) AS JmlTransaksi
      FROM BatchNumberTransactions
      WHERE BatchNumber = ${batchNumber} AND InventoryStockId IN (${stockOfItem})
      GROUP BY FORMAT(TglExpired, 'yyyy-MM-dd')
    `;
    if (existing.length === 0) {
      return res.status(404).json({ error: `Batch ${batchNumber} untuk barang ${kodeItem} tidak ditemukan` });
    }
    if (!existing.some((e) => e.TglExpired === tglExpired)) {
      return res.status(400).json({ error: `ED ${tglExpired} bukan salah satu ED yang ada di batch ${batchNumber}` });
    }

    const newExpired = `${tglExpired} 00:00:00`;
    const sameBatch = P.sql`BatchNumber = ${batchNumber} AND InventoryStockId IN (${stockOfItem})`;

    const [batchTransactions, proofOfReceipts, purchaseBills, inventoryTransactions] = await prisma.$transaction([
      prisma.$executeRaw`UPDATE BatchNumberTransactions SET TglExpired = ${newExpired} WHERE ${sameBatch}`,
      prisma.$executeRaw`UPDATE ProofOfReceiptItems SET TglExpired = ${newExpired} WHERE ${sameBatch}`,
      prisma.$executeRaw`UPDATE PurchaseBillItems SET TglExpired = ${newExpired} WHERE ${sameBatch}`,
      prisma.$executeRaw`UPDATE InventoryTransactionItems SET TglExpired = ${newExpired} WHERE ${sameBatch}`,
    ]);

    const updated = { batchTransactions, proofOfReceipts, purchaseBills, inventoryTransactions };
    const previous = existing.map((e) => `${e.TglExpired ?? 'kosong'} (${Number(e.JmlTransaksi)})`).join(', ');
    console.log(
      `ED ${kodeItem} batch ${batchNumber} -> ${tglExpired} by ${req.user.username}; sebelumnya ${previous}; diubah`,
      updated,
    );

    res.json({ message: "ED berhasil diubah", tglExpired, updated });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to update expired date", details: error.message });
  }
});

module.exports = router;
