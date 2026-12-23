const express = require("express");
const { PrismaClient, Prisma } = require("../generated/dbtrans2026");

const router = express.Router();
const prisma = new PrismaClient({ log: ['warn', 'error'], });

// Gudang yang tidak dihitung sebagai stok jual (sama dengan laporan Daftar Barang)
const EXCLUDED_GUDANG = ['00-GUU-03', '00-GUU-02', '03-GUU-03', '02-GUU-02', '02-GUU-03', 'GDS-00-SMG'];

// Stok per gudang untuk daftar InventoryId: fisik = sum batch, available = fisik - BO SO
async function getStocksPerGudang(inventoryIds, cabangList) {
  if (inventoryIds.length === 0) return [];
  const cabangFilter = cabangList.length > 0
    ? Prisma.sql`AND w.KodeDept IN (${Prisma.join(cabangList)})`
    : Prisma.empty;

  return prisma.$queryRaw`
    SELECT
      f.InventoryId,
      f.KodeGudang,
      w.NamaGudang,
      f.QtyFisik,
      ABS(ISNULL(b.QtyBoSo, 0)) AS QtyBoSo,
      f.QtyFisik - ABS(ISNULL(b.QtyBoSo, 0)) AS QtyAvailable
    FROM (
      SELECT is2.InventoryId, is2.KodeGudang, SUM(bnt.Qty) AS QtyFisik
      FROM InventoryStocks is2
      JOIN BatchNumberTransactions bnt ON bnt.InventoryStockId = is2.InventoryStockId
      WHERE is2.InventoryId IN (${Prisma.join(inventoryIds)})
      GROUP BY is2.InventoryId, is2.KodeGudang
      HAVING SUM(bnt.Qty) > 0
    ) f
    LEFT JOIN (
      SELECT InventoryId, KodeGudang, SUM(QtyBoSo) AS QtyBoSo
      FROM InventoryStocks
      WHERE InventoryId IN (${Prisma.join(inventoryIds)})
      GROUP BY InventoryId, KodeGudang
    ) b ON b.InventoryId = f.InventoryId AND b.KodeGudang = f.KodeGudang
    JOIN Warehouses w ON w.KodeGudang = f.KodeGudang
    WHERE f.KodeGudang NOT IN (${Prisma.join(EXCLUDED_GUDANG)})
    ${cabangFilter}
    ORDER BY f.KodeGudang
  `;
}

// Get all products using pagination
async function listProducts(req, res) {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.per_page) || 200;
    const skip = (page - 1) * pageSize;
    const search = req.query.search?.trim() || ''
    const vendorParam = req.query.vendor || req.user.vendor || '';
    // Stok per gudang: non-ADM dibatasi ke cabang akun bila cabang tidak diisi
    const cabangParam = req.query.cabang || (req.user.role !== 'ADM' ? req.user.cabang : '') || '';
    const cabangList = cabangParam.split(/[,;]/).map(s => s.trim()).filter(Boolean);
    console.log("User Vendor:", req.user.vendor, "Vendor Param:", vendorParam);

    const searchQuery = `%${search}%`
    const isKonsinyasiSearch = search.toLowerCase().includes('kon')
    const isRegulerSearch = search.toLowerCase().includes('reg')
    const isBonusSearch = search.toLowerCase().includes('bon')

    let whereClause = Prisma.sql``;

    const searchConditions = [];
    searchConditions.push(Prisma.sql`i.KodeItem like ${searchQuery}`);
    searchConditions.push(Prisma.sql`i.NamaBarang like ${searchQuery}`);

    if (isKonsinyasiSearch) searchConditions.push(Prisma.sql`i.IsConsignmentIn = 1`);
    if (isRegulerSearch) searchConditions.push(Prisma.sql`(i.IsConsignmentIn = 0 and i.isbonus = 0)`);
    if (isBonusSearch) searchConditions.push(Prisma.sql`(i.isbonus = 1)`);

    // Build search conditions
    let searchSection = searchConditions[0];
    for (let i = 1; i < searchConditions.length; i++) {
      searchSection = Prisma.sql`${searchSection} OR ${searchConditions[i]}`;
    }

    // Add vendor filter if provided
    if (vendorParam) {
      whereClause = Prisma.sql`WHERE (${searchSection}) AND is3.KodeLgn = ${vendorParam}`;
    } else {
      whereClause = Prisma.sql`WHERE (${searchSection})`;
    }

    const [products, totalResult] = await Promise.all([
      prisma.$queryRaw`
      select
        i.InventoryId,
        i.KodeItem,
        i.NamaBarang,
        is3.KodeLgn as KodePrincipal,
        is3.NamaLgn as NamaPrincipal,
        case when i.IsConsignmentIn = 1 then 'Konsinyasi'
        when i.isbonus = 1 then 'Bonus'
        else 'Reguler' end as Keterangan,
        i.KodeSatuan,
        i.KonversiSatuanDasar,
        i.Satuan2,
        i.Konversi2,
        i.Satuan3,
        i.Konversi3,
        i.Satuan4,
        i.Konversi4,
        i.Satuan5,
        i.Konversi5,
        i.Satuan6,
        i.Konversi6,
        i.Satuan7,
        i.Konversi7,
        i.Satuan8,
        i.Konversi8,
        i.Satuan9,
        i.Konversi9,
        i.Satuan10,
        i.Konversi10
      from
        Inventories i
      join inventorysuppliers is3 on is3.InventoryId = i.InventoryId
      ${whereClause}
      order by i.kodeitem,i.NamaBarang
      offset ${skip} rows
      fetch next ${pageSize} rows only;
    `,
      prisma.$queryRaw`
        select count(*) as total
        from Inventories i
        join inventorysuppliers is3 on is3.InventoryId = i.InventoryId
        ${whereClause}
      `,
    ]);

    const total = Number(totalResult[0]?.total || 0)

    const stocks = await getStocksPerGudang(
      [...new Set(products.map(p => p.InventoryId))],
      cabangList
    );
    const stocksByInventory = new Map();
    for (const { InventoryId, ...stock } of stocks) {
      if (!stocksByInventory.has(InventoryId)) stocksByInventory.set(InventoryId, []);
      stocksByInventory.get(InventoryId).push({
        ...stock,
        QtyFisik: Number(stock.QtyFisik),
        QtyBoSo: Number(stock.QtyBoSo),
        QtyAvailable: Number(stock.QtyAvailable),
      });
    }

    // Flatten Satuan2..10 / Konversi2..10 into a Konversi list, skipping empty slots
    const data = products.map((row) => {
      const { InventoryId, KodeSatuan, KonversiSatuanDasar, ...rest } = row;
      const Konversi = [];
      for (let n = 2; n <= 10; n++) {
        const satuan = rest[`Satuan${n}`]?.trim();
        const konversi = Number(rest[`Konversi${n}`]);
        delete rest[`Satuan${n}`];
        delete rest[`Konversi${n}`];
        if (satuan && konversi) Konversi.push({ Satuan: satuan, Konversi: konversi });
      }
      return {
        ...rest,
        Satuan: KodeSatuan,
        KonversiSatuanDasar: Number(KonversiSatuanDasar),
        Konversi,
        Stok: stocksByInventory.get(InventoryId) || [],
      };
    });

    return res.json({
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    });
  } catch (error) {
    return res.status(500).json({ error});
  }
}

router.get("/", listProducts);

module.exports = router;
module.exports.listProducts = listProducts;
