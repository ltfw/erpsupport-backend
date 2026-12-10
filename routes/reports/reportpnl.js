const express = require("express");
const { PrismaClient, Prisma } = require("../../generated/dbtrans");
const { PrismaClient: PrismaClient2026, Prisma: Prisma2026 } = require("../../generated/dbtrans2026");
const { PNL_ADJUSTMENT_2025, PNL_ADJUSTMENT_YEAR } = require("./pnlAdjustment2025");

const router = express.Router();
const prisma = new PrismaClient({ log: ['warn', 'error'] });
const prisma2026 = new PrismaClient2026({ log: ['warn', 'error'], });

router.get("/report", async (req, res) => {
    const userRole = req.user.role;
    console.log("data user", req.user.role, req.user.username);

    try {
        const page = parseInt(req.query.page) || 1;
        const pageSize = parseInt(req.query.per_page) || 30;
        const skip = (page - 1) * pageSize;
        const month = parseInt(req.query.bulan) || new Date().getMonth() + 1;
        const yearNow = parseInt(req.query.tahun_now) || new Date().getFullYear();
        const yearPrev = parseInt(req.query.tahun_prev) || yearNow - 1;

        const prismaBase = yearNow === 2026 ? prisma2026 : prisma;
        const PrismaWhere = yearNow === 2026 ? Prisma2026 : Prisma;

        const cabang = req.query.cabang || 'ALL';
        const deptCondition = cabang !== 'ALL' ? PrismaWhere.sql`AND gti.KodeDept = ${cabang}` : PrismaWhere.sql``;

        // Jan-Feb 2025 Krian (00) & Semarang (02) tidak ada di database, dilengkapi manual
        const adjustmentRows = yearPrev === PNL_ADJUSTMENT_YEAR
            ? PNL_ADJUSTMENT_2025.filter((r) => cabang === 'ALL' || r.KodeDept === cabang)
            : [];

        const adjustmentSource = adjustmentRows.length > 0
            ? PrismaWhere.sql`
                SELECT CAST(v.KodeGl AS NVARCHAR(50))  COLLATE DATABASE_DEFAULT AS KodeGl,
                       CAST(v.NamaGl AS NVARCHAR(255)) COLLATE DATABASE_DEFAULT AS NamaGl,
                       v.bulan, CAST(v.total AS FLOAT) AS total
                FROM (VALUES ${PrismaWhere.join(
                    adjustmentRows.map((r) => PrismaWhere.sql`(${r.KodeGl}, ${r.NamaGl}, ${r.bulan}, ${r.total})`),
                    ', '
                )}) v(KodeGl, NamaGl, bulan, total)`
            : PrismaWhere.sql`
                SELECT CAST(NULL AS NVARCHAR(50))  AS KodeGl,
                       CAST(NULL AS NVARCHAR(255)) AS NamaGl,
                       CAST(NULL AS INT) AS bulan, CAST(NULL AS FLOAT) AS total
                WHERE 1 = 0`;

        // Tab Detail V2: Beban Operasional (601xxx & 602xxx) dirinci per akun di atas baris totalnya
        const breakdownBeban = req.query.breakdown_beban === '1';

        // Penyesuaian 2025 hanya tersedia sebagai angka gabungan, jadi ditampilkan sebagai
        // baris tersendiri supaya jumlah rincian tetap sama dengan total Beban Operasional
        const bebanDetailRows = breakdownBeban
            ? PrismaWhere.sql`
        UNION ALL

        SELECT KodeGl,
            COALESCE(MAX(CASE WHEN tahun = @tahun_now THEN NamaGl END), MAX(NamaGl)),
            SUM(CASE WHEN tahun = @tahun_now  AND bulan = @bulan THEN total ELSE 0 END),
            SUM(CASE WHEN tahun = @tahun_prev AND bulan = @bulan THEN total ELSE 0 END),
            SUM(CASE WHEN tahun = @tahun_now  THEN total ELSE 0 END),
            SUM(CASE WHEN tahun = @tahun_prev THEN total ELSE 0 END),
            12.1
        FROM AllData
        WHERE KodeGl LIKE '601%' OR KodeGl LIKE '602%'
        GROUP BY KodeGl

        UNION ALL

        SELECT '', 'Beban Operasional Jan-Feb 2025 (tanpa rincian akun)', 0, Bulanan, 0, Ytd, 12.2
        FROM AdjAgg
        WHERE KodeGl = '601099-602199'`
            : PrismaWhere.sql``;

        // CAST langsung dari FLOAT ke NVARCHAR hanya menyisakan 6 digit (mis. 1.11595e+010),
        // sehingga rincian tidak akan cocok dengan totalnya
        const amountText = (column) => breakdownBeban
            ? PrismaWhere.raw(`CAST(CAST(${column} AS DECIMAL(25, 5)) AS NVARCHAR(50))`)
            : PrismaWhere.raw(`CAST(${column} AS NVARCHAR)`);

        const baseQuery = PrismaWhere.sql`
      DECLARE @bulan      INT = ${month}
      DECLARE @tahun_now  INT = ${yearNow}
      DECLARE @tahun_prev INT = ${yearPrev}

      ;WITH AllData AS (
          -- 2026 data (Januari s/d @bulan, dipakai untuk kolom bulanan & YTD)
          SELECT
              g.KodeGl COLLATE DATABASE_DEFAULT AS KodeGl,
              g.NamaGl COLLATE DATABASE_DEFAULT AS NamaGl,
              year(gti.TglTrn) as tahun,
              month(gti.TglTrn) as bulan,
              case when g.KodeGl = '410101' or g.kodegl='710001' then abs(sum(gti.JlhDebit)-sum(gti.JlhKredit))
              else (sum(gti.JlhDebit)-sum(gti.JlhKredit)) end as total
          FROM SDLdb002.dbo.GLAccountTransactionItems gti
          JOIN SDLdb002.dbo.GLAccounts g ON gti.GeneralLedgerId = g.GeneralLedgerId
          WHERE (g.KodeGl like '4%' OR g.KodeGl like '5%' OR g.KodeGl like '6%'
              OR g.KodeGl like '7%' OR g.KodeGl like '8%' OR g.KodeGl like '9%')
              AND month(gti.TglTrn) BETWEEN 1 AND @bulan
              AND year(gti.TglTrn)  = @tahun_now
              AND g.KodeGl <> '710099'
              ${deptCondition}
          GROUP BY g.KodeGl, g.NamaGl, year(gti.TglTrn), month(gti.TglTrn)

          UNION ALL

          -- 2025 data (Januari s/d @bulan, dipakai untuk kolom bulanan & YTD)
          SELECT
              g.KodeGl COLLATE DATABASE_DEFAULT AS KodeGl,
              g.NamaGl COLLATE DATABASE_DEFAULT AS NamaGl,
              year(gti.TglTrn) as tahun,
              month(gti.TglTrn) as bulan,
              case when g.KodeGl = '410101' or g.kodegl='710001' then abs(sum(gti.JlhDebit)-sum(gti.JlhKredit))
              else (sum(gti.JlhDebit)-sum(gti.JlhKredit)) end as total
          FROM SDLdb001.dbo.GLAccountTransactionItems gti
          JOIN SDLdb001.dbo.GLAccounts g ON gti.GeneralLedgerId = g.GeneralLedgerId
          WHERE (g.KodeGl like '4%' OR g.KodeGl like '5%' OR g.KodeGl like '6%'
              OR g.KodeGl like '7%' OR g.KodeGl like '8%' OR g.KodeGl like '9%')
              AND month(gti.TglTrn) BETWEEN 1 AND @bulan
              AND year(gti.TglTrn)  = @tahun_prev
              AND g.KodeGl <> '710099'
              ${deptCondition}
          GROUP BY g.KodeGl, g.NamaGl, year(gti.TglTrn), month(gti.TglTrn)
      ),
      Grouped AS (
          SELECT
              CASE
                  WHEN KodeGl LIKE '601%' OR KodeGl LIKE '602%'         THEN '601099-602199'
                  WHEN KodeGl LIKE '720%' OR KodeGl LIKE '810%'
                       OR KodeGl LIKE '820%'                            THEN '720099-810099-820099'
                  ELSE KodeGl
              END AS KodeGl,
              CASE
                  WHEN KodeGl = '410101'                                THEN 'Total Penjualan'
                  WHEN KodeGl LIKE '601%' OR KodeGl LIKE '602%'         THEN 'Beban Operasional'
                  WHEN KodeGl LIKE '720%' OR KodeGl LIKE '810%'
                       OR KodeGl LIKE '820%'                            THEN 'Total Beban Lain-lain'
                  ELSE NamaGl
              END AS NamaGl,
              tahun,
              bulan,
              total
          FROM AllData
      ),
      Pivoted AS (
          SELECT
              KodeGl,
              NamaGl,
              -- kolom bulanan: hanya bulan terpilih
              SUM(CASE WHEN tahun = @tahun_now  AND bulan = @bulan THEN total ELSE 0 END) as TahunIni,
              SUM(CASE WHEN tahun = @tahun_prev AND bulan = @bulan THEN total ELSE 0 END) as TahunLalu,
              -- kolom YTD: akumulasi Januari s/d bulan terpilih
              SUM(CASE WHEN tahun = @tahun_now  THEN total ELSE 0 END) as YtdIni,
              SUM(CASE WHEN tahun = @tahun_prev THEN total ELSE 0 END) as YtdLalu
          FROM Grouped
          GROUP BY KodeGl, NamaGl
      ),
      AdjPrev AS (
          ${adjustmentSource}
      ),
      AdjAgg AS (
          SELECT KodeGl,
              MAX(NamaGl) as NamaGl,
              SUM(CASE WHEN bulan =  @bulan THEN total ELSE 0 END) as Bulanan,
              SUM(CASE WHEN bulan <= @bulan THEN total ELSE 0 END) as Ytd
          FROM AdjPrev
          GROUP BY KodeGl
      ),
      -- Nilai tahun lalu ditambah penyesuaian manual (Jan-Feb 2025 Krian & Semarang)
      PivotedAdj AS (
          SELECT
              COALESCE(p.KodeGl, a.KodeGl)   as KodeGl,
              COALESCE(p.NamaGl, a.NamaGl)   as NamaGl,
              ISNULL(p.TahunIni,  0)                          as TahunIni,
              ISNULL(p.TahunLalu, 0) + ISNULL(a.Bulanan, 0)   as TahunLalu,
              ISNULL(p.YtdIni,    0)                          as YtdIni,
              ISNULL(p.YtdLalu,   0) + ISNULL(a.Ytd,     0)   as YtdLalu
          FROM Pivoted p
          FULL OUTER JOIN AdjAgg a ON a.KodeGl = p.KodeGl
      ),
      Calc AS (
          SELECT
              MAX(CASE WHEN KodeGl = '410101'               THEN TahunIni  ELSE 0 END) as GrossSales_Now,
              MAX(CASE WHEN KodeGl = '410101'               THEN TahunLalu ELSE 0 END) as GrossSales_Prev,
              MAX(CASE WHEN KodeGl = '420102-01'            THEN TahunIni  ELSE 0 END) as DiscPrinc_Now,
              MAX(CASE WHEN KodeGl = '420102-01'            THEN TahunLalu ELSE 0 END) as DiscPrinc_Prev,
              MAX(CASE WHEN KodeGl = '420102-02'            THEN TahunIni  ELSE 0 END) as DiscDist_Now,
              MAX(CASE WHEN KodeGl = '420102-02'            THEN TahunLalu ELSE 0 END) as DiscDist_Prev,
              MAX(CASE WHEN KodeGl = '420201'               THEN TahunIni  ELSE 0 END) as Retur_Now,
              MAX(CASE WHEN KodeGl = '420201'               THEN TahunLalu ELSE 0 END) as Retur_Prev,
              MAX(CASE WHEN KodeGl = '510101'               THEN TahunIni  ELSE 0 END) as HPP_Now,
              MAX(CASE WHEN KodeGl = '510101'               THEN TahunLalu ELSE 0 END) as HPP_Prev,
              MAX(CASE WHEN KodeGl = '601099-602199'        THEN TahunIni  ELSE 0 END) as Expense_Now,
              MAX(CASE WHEN KodeGl = '601099-602199'        THEN TahunLalu ELSE 0 END) as Expense_Prev,
              MAX(CASE WHEN KodeGl = '710001'               THEN TahunIni  ELSE 0 END) as PendLain_Now,
              MAX(CASE WHEN KodeGl = '710001'               THEN TahunLalu ELSE 0 END) as PendLain_Prev,
              MAX(CASE WHEN KodeGl = '720099-810099-820099' THEN TahunIni  ELSE 0 END) as BebanLain_Now,
              MAX(CASE WHEN KodeGl = '720099-810099-820099' THEN TahunLalu ELSE 0 END) as BebanLain_Prev,
              MAX(CASE WHEN KodeGl = '910002'               THEN TahunIni  ELSE 0 END) as PPh_Now,
              MAX(CASE WHEN KodeGl = '910002'               THEN TahunLalu ELSE 0 END) as PPh_Prev,
              -- versi YTD
              MAX(CASE WHEN KodeGl = '410101'               THEN YtdIni  ELSE 0 END) as GrossSales_NowYtd,
              MAX(CASE WHEN KodeGl = '410101'               THEN YtdLalu ELSE 0 END) as GrossSales_PrevYtd,
              MAX(CASE WHEN KodeGl = '420102-01'            THEN YtdIni  ELSE 0 END) as DiscPrinc_NowYtd,
              MAX(CASE WHEN KodeGl = '420102-01'            THEN YtdLalu ELSE 0 END) as DiscPrinc_PrevYtd,
              MAX(CASE WHEN KodeGl = '420102-02'            THEN YtdIni  ELSE 0 END) as DiscDist_NowYtd,
              MAX(CASE WHEN KodeGl = '420102-02'            THEN YtdLalu ELSE 0 END) as DiscDist_PrevYtd,
              MAX(CASE WHEN KodeGl = '420201'               THEN YtdIni  ELSE 0 END) as Retur_NowYtd,
              MAX(CASE WHEN KodeGl = '420201'               THEN YtdLalu ELSE 0 END) as Retur_PrevYtd,
              MAX(CASE WHEN KodeGl = '510101'               THEN YtdIni  ELSE 0 END) as HPP_NowYtd,
              MAX(CASE WHEN KodeGl = '510101'               THEN YtdLalu ELSE 0 END) as HPP_PrevYtd,
              MAX(CASE WHEN KodeGl = '601099-602199'        THEN YtdIni  ELSE 0 END) as Expense_NowYtd,
              MAX(CASE WHEN KodeGl = '601099-602199'        THEN YtdLalu ELSE 0 END) as Expense_PrevYtd,
              MAX(CASE WHEN KodeGl = '710001'               THEN YtdIni  ELSE 0 END) as PendLain_NowYtd,
              MAX(CASE WHEN KodeGl = '710001'               THEN YtdLalu ELSE 0 END) as PendLain_PrevYtd,
              MAX(CASE WHEN KodeGl = '720099-810099-820099' THEN YtdIni  ELSE 0 END) as BebanLain_NowYtd,
              MAX(CASE WHEN KodeGl = '720099-810099-820099' THEN YtdLalu ELSE 0 END) as BebanLain_PrevYtd,
              MAX(CASE WHEN KodeGl = '910002'               THEN YtdIni  ELSE 0 END) as PPh_NowYtd,
              MAX(CASE WHEN KodeGl = '910002'               THEN YtdLalu ELSE 0 END) as PPh_PrevYtd
          FROM PivotedAdj
      ),
      SubTotals AS (
          SELECT
              -- carry all raw values forward
              GrossSales_Now,  GrossSales_Prev,
              DiscPrinc_Now,   DiscPrinc_Prev,
              DiscDist_Now,    DiscDist_Prev,
              Retur_Now,       Retur_Prev,
              HPP_Now,         HPP_Prev,
              Expense_Now,     Expense_Prev,
              PendLain_Now,    PendLain_Prev,
              BebanLain_Now,   BebanLain_Prev,
              PPh_Now,         PPh_Prev,
              GrossSales_NowYtd, GrossSales_PrevYtd,
              DiscPrinc_NowYtd,  DiscPrinc_PrevYtd,
              DiscDist_NowYtd,   DiscDist_PrevYtd,
              Retur_NowYtd,      Retur_PrevYtd,
              HPP_NowYtd,        HPP_PrevYtd,
              Expense_NowYtd,    Expense_PrevYtd,
              PendLain_NowYtd,   PendLain_PrevYtd,
              BebanLain_NowYtd,  BebanLain_PrevYtd,
              PPh_NowYtd,        PPh_PrevYtd,
              -- NET SALES = GrossSales - Retur - DiscDist
              (GrossSales_Now  - Retur_Now  - DiscDist_Now)  as NetSales_Now,
              (GrossSales_Prev - Retur_Prev - DiscDist_Prev) as NetSales_Prev,
              (GrossSales_NowYtd  - Retur_NowYtd  - DiscDist_NowYtd)  as NetSales_NowYtd,
              (GrossSales_PrevYtd - Retur_PrevYtd - DiscDist_PrevYtd) as NetSales_PrevYtd,
              -- GROSS PROFIT = NetSales - HPP
              (GrossSales_Now  - Retur_Now  - DiscDist_Now  - HPP_Now)  as GrossProfit_Now,
              (GrossSales_Prev - Retur_Prev - DiscDist_Prev - HPP_Prev) as GrossProfit_Prev,
              (GrossSales_NowYtd  - Retur_NowYtd  - DiscDist_NowYtd  - HPP_NowYtd)  as GrossProfit_NowYtd,
              (GrossSales_PrevYtd - Retur_PrevYtd - DiscDist_PrevYtd - HPP_PrevYtd) as GrossProfit_PrevYtd,
              -- LABA OPERASIONAL = GrossProfit - Expense
              (GrossSales_Now  - Retur_Now  - DiscDist_Now  - HPP_Now  - Expense_Now)  as LabaOps_Now,
              (GrossSales_Prev - Retur_Prev - DiscDist_Prev - HPP_Prev - Expense_Prev) as LabaOps_Prev,
              (GrossSales_NowYtd  - Retur_NowYtd  - DiscDist_NowYtd  - HPP_NowYtd  - Expense_NowYtd)  as LabaOps_NowYtd,
              (GrossSales_PrevYtd - Retur_PrevYtd - DiscDist_PrevYtd - HPP_PrevYtd - Expense_PrevYtd) as LabaOps_PrevYtd,
              -- LABA SEBELUM PAJAK = LabaOps + PendLain - BebanLain
              (GrossSales_Now  - Retur_Now  - DiscDist_Now  - HPP_Now  - Expense_Now  + PendLain_Now  - BebanLain_Now)  as LabaSebelumPajak_Now,
              (GrossSales_Prev - Retur_Prev - DiscDist_Prev - HPP_Prev - Expense_Prev + PendLain_Prev - BebanLain_Prev) as LabaSebelumPajak_Prev,
              (GrossSales_NowYtd  - Retur_NowYtd  - DiscDist_NowYtd  - HPP_NowYtd  - Expense_NowYtd  + PendLain_NowYtd  - BebanLain_NowYtd)  as LabaSebelumPajak_NowYtd,
              (GrossSales_PrevYtd - Retur_PrevYtd - DiscDist_PrevYtd - HPP_PrevYtd - Expense_PrevYtd + PendLain_PrevYtd - BebanLain_PrevYtd) as LabaSebelumPajak_PrevYtd,
              -- LABA SESUDAH PAJAK = LabaSebelumPajak - PPh
              (GrossSales_Now  - Retur_Now  - DiscDist_Now  - HPP_Now  - Expense_Now  + PendLain_Now  - BebanLain_Now  - PPh_Now)  as LabaSesudahPajak_Now,
              (GrossSales_Prev - Retur_Prev - DiscDist_Prev - HPP_Prev - Expense_Prev + PendLain_Prev - BebanLain_Prev - PPh_Prev) as LabaSesudahPajak_Prev,
              (GrossSales_NowYtd  - Retur_NowYtd  - DiscDist_NowYtd  - HPP_NowYtd  - Expense_NowYtd  + PendLain_NowYtd  - BebanLain_NowYtd  - PPh_NowYtd)  as LabaSesudahPajak_NowYtd,
              (GrossSales_PrevYtd - Retur_PrevYtd - DiscDist_PrevYtd - HPP_PrevYtd - Expense_PrevYtd + PendLain_PrevYtd - BebanLain_PrevYtd - PPh_PrevYtd) as LabaSesudahPajak_PrevYtd
          FROM Calc
      ),
      FinalReport AS (
        -- ── Data rows from Pivoted ──────────────────────────────────────
        SELECT KodeGl, NamaGl, TahunIni, TahunLalu, YtdIni, YtdLalu,
            CASE KodeGl
                WHEN '410101'               THEN 1
                WHEN '420102-01'            THEN 2
                WHEN '420102-02'            THEN 5
                WHEN '420201'               THEN 7
                WHEN '510101'               THEN 10
                WHEN '601099-602199'        THEN 13
                WHEN '710001'               THEN 16
                WHEN '720099-810099-820099' THEN 18
                WHEN '910002'               THEN 21
                ELSE 99
            END as SortOrder
        FROM PivotedAdj
        ${bebanDetailRows}

        UNION ALL

        -- % Disc Princ to Gross Sales
        SELECT '', '% Disc Princ to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(DiscPrinc_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(DiscPrinc_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(DiscPrinc_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(DiscPrinc_PrevYtd / GrossSales_PrevYtd, 2) END,
            3 FROM SubTotals

        UNION ALL

        -- KLAIM DISKON
        SELECT '', 'KLAIM DISKON', DiscPrinc_Now, DiscPrinc_Prev, DiscPrinc_NowYtd, DiscPrinc_PrevYtd, 4 FROM SubTotals

        UNION ALL

        -- % Disc Dist to Gross Sales
        SELECT '', '% Disc Dist to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(DiscDist_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(DiscDist_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(DiscDist_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(DiscDist_PrevYtd / GrossSales_PrevYtd, 2) END,
            6 FROM SubTotals

        UNION ALL

        -- % Retur to Gross Sales
        SELECT '', '% Retur to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(Retur_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(Retur_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(Retur_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(Retur_PrevYtd / GrossSales_PrevYtd, 2) END,
            8 FROM SubTotals

        UNION ALL

        -- NET SALES
        SELECT '', 'Penjualan Bersih', NetSales_Now, NetSales_Prev, NetSales_NowYtd, NetSales_PrevYtd, 9 FROM SubTotals

        UNION ALL

        -- % HPP to Gross Sales
        SELECT '', '% HPP Usaha to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(HPP_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(HPP_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(HPP_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(HPP_PrevYtd / GrossSales_PrevYtd, 2) END,
            11 FROM SubTotals

        UNION ALL

        -- GROSS PROFIT
        SELECT '', 'Laba Kotor', GrossProfit_Now, GrossProfit_Prev, GrossProfit_NowYtd, GrossProfit_PrevYtd, 12 FROM SubTotals

        UNION ALL

        -- % Expense to Gross Sales
        SELECT '', '% Beban Operasional to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(Expense_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(Expense_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(Expense_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(Expense_PrevYtd / GrossSales_PrevYtd, 2) END,
            14 FROM SubTotals

        UNION ALL

        -- LABA OPERASIONAL
        SELECT '', 'LABA OPERASIONAL', LabaOps_Now, LabaOps_Prev, LabaOps_NowYtd, LabaOps_PrevYtd, 15 FROM SubTotals

        UNION ALL

        -- % Pendapatan Lain-lain to Gross Sales
        SELECT '', '% Pendapatan Lain-lain to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(PendLain_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(PendLain_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(PendLain_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(PendLain_PrevYtd / GrossSales_PrevYtd, 2) END,
            17 FROM SubTotals

        UNION ALL

        -- % Total Beban Lain-lain to Gross Sales
        SELECT '', '% Total Beban Lain-lain to Total Penjualan',
            CASE WHEN GrossSales_Now  = 0 THEN 0 ELSE ROUND(BebanLain_Now  / GrossSales_Now,  2) END,
            CASE WHEN GrossSales_Prev = 0 THEN 0 ELSE ROUND(BebanLain_Prev / GrossSales_Prev, 2) END,
            CASE WHEN GrossSales_NowYtd  = 0 THEN 0 ELSE ROUND(BebanLain_NowYtd  / GrossSales_NowYtd,  2) END,
            CASE WHEN GrossSales_PrevYtd = 0 THEN 0 ELSE ROUND(BebanLain_PrevYtd / GrossSales_PrevYtd, 2) END,
            19 FROM SubTotals

        UNION ALL

        -- LABA BERSIH SEBELUM PAJAK
        SELECT '', 'LABA BERSIH SEBELUM PAJAK',
            LabaSebelumPajak_Now, LabaSebelumPajak_Prev,
            LabaSebelumPajak_NowYtd, LabaSebelumPajak_PrevYtd,
            20 FROM SubTotals

        UNION ALL

        -- LABA BERSIH SESUDAH PAJAK
        SELECT '', 'LABA BERSIH SESUDAH PAJAK',
            LabaSesudahPajak_Now, LabaSesudahPajak_Prev,
            LabaSesudahPajak_NowYtd, LabaSesudahPajak_PrevYtd,
            22 FROM SubTotals
    )
      SELECT
          KodeGl,
          NamaGl,
          CASE WHEN NamaGl = 'KLAIM DISKON'
                THEN '(' + ${amountText('TahunIni')} + ')'
                ELSE ${amountText('TahunIni')}
            END as TahunIni,
            CASE WHEN NamaGl = 'KLAIM DISKON'
                THEN '(' + ${amountText('TahunLalu')} + ')'
                ELSE ${amountText('TahunLalu')}
            END as TahunLalu,
            CASE
                WHEN TahunLalu = 0 THEN NULL
                ELSE FORMAT((TahunIni - TahunLalu) / ABS(TahunLalu), 'P0')
            END as Growth,
            -- YTD tahun berjalan (Januari s/d bulan terpilih)
            CASE WHEN NamaGl = 'KLAIM DISKON'
                THEN '(' + ${amountText('YtdIni')} + ')'
                ELSE ${amountText('YtdIni')}
            END as Ytd,
            -- YTD tahun lalu (periode yang sama)
            CASE WHEN NamaGl = 'KLAIM DISKON'
                THEN '(' + ${amountText('YtdLalu')} + ')'
                ELSE ${amountText('YtdLalu')}
            END as YtdLalu,
            -- Pertumbuhan YTD dibanding YTD periode yang sama tahun lalu
            CASE
                WHEN YtdLalu = 0 THEN NULL
                ELSE FORMAT((YtdIni - YtdLalu) / ABS(YtdLalu), 'P0')
            END as GrowthYtd
      FROM FinalReport
      ORDER BY SortOrder, KodeGl
    `;

        const data = await prismaBase.$queryRaw`${baseQuery}`;
        const total = data.length > 0 ? data.length : 0;

        res.json({
            data: data,
            pagination: {
                page,
                pageSize,
                total,
                totalPages: Math.ceil(total / pageSize),
            },
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to fetch data", errors: error });
    }
});

// Ringkasan PNL per bulan (Januari - Desember) untuk satu tahun:
// Sales = Total Penjualan, Biaya = Beban Operasional + Beban 720xxx, Laba = Laba Bersih Sesudah Pajak
router.get("/summary", async (req, res) => {
    try {
        const year = parseInt(req.query.tahun) || new Date().getFullYear();

        // data 2026 ada di SDLdb002, tahun sebelumnya di SDLdb001
        const prismaBase = year >= 2026 ? prisma2026 : prisma;
        const PrismaWhere = year >= 2026 ? Prisma2026 : Prisma;
        const dbName = PrismaWhere.raw(year >= 2026 ? 'SDLdb002' : 'SDLdb001');

        const cabang = req.query.cabang || 'ALL';
        const deptCondition = cabang !== 'ALL' ? PrismaWhere.sql`AND gti.KodeDept = ${cabang}` : PrismaWhere.sql``;

        // Jan-Feb 2025 Krian (00) & Semarang (02) tidak ada di database, dilengkapi manual
        const adjustmentRows = year === PNL_ADJUSTMENT_YEAR
            ? PNL_ADJUSTMENT_2025.filter((r) => cabang === 'ALL' || r.KodeDept === cabang)
            : [];

        const adjustmentSource = adjustmentRows.length > 0
            ? PrismaWhere.sql`
                UNION ALL
                SELECT CAST(v.KodeGl AS NVARCHAR(50)) COLLATE DATABASE_DEFAULT AS KodeGl,
                       v.bulan, CAST(v.total AS FLOAT) AS total
                FROM (VALUES ${PrismaWhere.join(
                    adjustmentRows.map((r) => PrismaWhere.sql`(${r.KodeGl}, ${r.bulan}, ${r.total})`),
                    ', '
                )}) v(KodeGl, bulan, total)`
            : PrismaWhere.sql``;

        const rows = await prismaBase.$queryRaw`
      DECLARE @tahun INT = ${year}

      ;WITH AllData AS (
          SELECT
              g.KodeGl COLLATE DATABASE_DEFAULT AS KodeGl,
              month(gti.TglTrn) as bulan,
              CAST(case when g.KodeGl = '410101' or g.kodegl='710001' then abs(sum(gti.JlhDebit)-sum(gti.JlhKredit))
              else (sum(gti.JlhDebit)-sum(gti.JlhKredit)) end AS FLOAT) as total
          FROM ${dbName}.dbo.GLAccountTransactionItems gti
          JOIN ${dbName}.dbo.GLAccounts g ON gti.GeneralLedgerId = g.GeneralLedgerId
          WHERE (g.KodeGl like '4%' OR g.KodeGl like '5%' OR g.KodeGl like '6%'
              OR g.KodeGl like '7%' OR g.KodeGl like '8%' OR g.KodeGl like '9%')
              AND year(gti.TglTrn) = @tahun
              AND g.KodeGl <> '710099'
              ${deptCondition}
          GROUP BY g.KodeGl, month(gti.TglTrn)
          ${adjustmentSource}
      )
      SELECT
          bulan,
          SUM(CASE WHEN KodeGl = '410101'    THEN total ELSE 0 END) as GrossSales,
          SUM(CASE WHEN KodeGl = '420102-02' THEN total ELSE 0 END) as DiscDist,
          SUM(CASE WHEN KodeGl = '420201'    THEN total ELSE 0 END) as Retur,
          SUM(CASE WHEN KodeGl = '510101'    THEN total ELSE 0 END) as HPP,
          SUM(CASE WHEN KodeGl LIKE '601%' OR KodeGl LIKE '602%' THEN total ELSE 0 END) as Expense,
          -- akun 720xxx saja; kode gabungan penyesuaian 2025 juga berisi 810/820, jadi tidak ikut
          SUM(CASE WHEN KodeGl LIKE '720%' AND KodeGl <> '720099-810099-820099' THEN total ELSE 0 END) as Beban720,
          SUM(CASE WHEN KodeGl = '710001'    THEN total ELSE 0 END) as PendLain,
          SUM(CASE WHEN KodeGl LIKE '720%' OR KodeGl LIKE '810%'
                    OR KodeGl LIKE '820%'    THEN total ELSE 0 END) as BebanLain,
          SUM(CASE WHEN KodeGl = '910002'    THEN total ELSE 0 END) as PPh
      FROM AllData
      GROUP BY bulan
    `;

        const data = Array.from({ length: 12 }, (_, i) => {
            const r = rows.find((row) => Number(row.bulan) === i + 1) || {};
            const n = (v) => Number(v) || 0;
            const sales = n(r.GrossSales);
            const biaya = n(r.Expense) + n(r.Beban720);
            // sama dengan LABA BERSIH SESUDAH PAJAK di laporan PNL
            const laba = sales - n(r.Retur) - n(r.DiscDist) - n(r.HPP) - n(r.Expense)
                + n(r.PendLain) - n(r.BebanLain) - n(r.PPh);

            return {
                bulan: i + 1,
                Sales: sales,
                Biaya: biaya,
                PersenBiaya: sales === 0 ? null : (biaya / sales) * 100,
                Laba: laba,
                PersenLaba: sales === 0 ? null : (laba / sales) * 100,
            };
        });

        res.json({ data });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to fetch data", errors: error });
    }
});

module.exports = router;
