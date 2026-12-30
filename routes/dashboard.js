const express = require("express");
const moment = require("moment-timezone");
const { PrismaClient, Prisma } = require("../generated/dbtrans");
const { PrismaClient: PrismaClient2026, Prisma: Prisma2026 } = require("../generated/dbtrans2026");
const targets = require("../services/dashboardTargets");
const problemOutlets = require("../services/dashboardProblemOutlets");
const { customers: HO_CUSTOMER_LIST } = require("../config/ho-customers.json");
const { customers: SATORIA_CUSTOMER_LIST } = require("../config/satoria-group.json");
const { groups: SUBDIST_GROUP_LIST } = require("../config/subdist-groups.json");

const router = express.Router();
const prisma = new PrismaClient({ log: ["warn", "error"] });
const prisma2026 = new PrismaClient2026({ log: ["warn", "error"] });

const TZ = "Asia/Jakarta";
// Roles that may view every cabang (same list as umur piutang)
const ALL_CABANG_ROLES = ["ADM", "FAS", "MKT-SANI"];
// Roles that may change the monthly sales/collection targets
const TARGET_EDIT_ROLES = ["ADM", "FAS"];

// Transactions from 2026 onward live in SDLdb002; earlier years in SDLdb001.
const dbForYear = (year) =>
  year >= 2026 ? { client: prisma2026, P: Prisma2026 } : { client: prisma, P: Prisma };

// The ERP books Sidoarjo's business under Head Office (00). Only the customers listed in
// config/ho-customers.json are really Head Office; every other 00 transaction is Sidoarjo.
const HO = "00";
const SIDOARJO = "01";
const HO_CUSTOMERS = [...new Set(HO_CUSTOMER_LIST.map((c) => c.kode))];
// Group companies whose receivable gets its own row in the dashboard aging card
const SATORIA_CUSTOMERS = [...new Set(SATORIA_CUSTOMER_LIST.map((c) => c.kode))];
// Customer groups counted as subdist, same as the Summary per Subdist report
const SUBDIST_GROUPS = SUBDIST_GROUP_LIST.map((g) => g.kode);

// SQL for the cabang a row belongs to on the dashboard. kodeCc and kodeLgn are trusted column names.
const effectiveCabang = (P, kodeCc, kodeLgn) => {
  const cc = P.raw(kodeCc);
  const notHoCustomer =
    HO_CUSTOMERS.length > 0
      ? P.sql`AND ISNULL(${P.raw(kodeLgn)}, '') NOT IN (${P.join(HO_CUSTOMERS)})`
      : P.sql``;
  return P.sql`CASE WHEN ${cc} = ${HO} ${notHoCustomer} THEN ${SIDOARJO} ELSE ${cc} END`;
};

const toNumber = (v) => (v === null || v === undefined ? 0 : Number(v));

const resolveCabang = (user, requested) => {
  if (ALL_CABANG_ROLES.includes(user.role)) {
    return requested ? requested.split(",").map((s) => s.trim()).filter(Boolean) : [];
  }
  return user.cabang ? [user.cabang] : [];
};

// Item-level sales lines, valued to match the PNL report (GL):
//   Penjualan = HargaJual x Qty of non-return invoices -> "Total Penjualan" (410101)
//   Retur     = HargaJual x Qty of RS invoices         -> 420201
//   Nett      = signed, less the distributor discount  -> "Penjualan Bersih"
// The principal discount is borne by the principal, so the PNL never deducts it.
// Distributor discount claim invoices (YY/DSI/HO/MM/nnnnn, BB- items) post to 710099
// Pendapatan Lain-lain, which the PNL excludes, so they are left out here too.
// flag: optional SQL from doarExcluded, returned per line as Dikecualikan,
// with ItemDisPsn (principal + distributor discount)
const salesLines = (P, { start, end, cabang, vendor, flag }) => {
  const cabangOf = effectiveCabang(P, "sih.KodeCc", "cu.KodeLgn");
  return P.sql`
  SELECT
    sih.SalesInvoiceHeaderId,
    sih.TglFaktur,
    ${cabangOf} AS KodeCc,
    sih.CustomerId,
    sih.TipeJual,
    i.KodeItem,
    i.NamaBarang,
    CASE WHEN SUBSTRING(sih.NoBukti, CHARINDEX('/', sih.NoBukti) + 1, 2) = 'RS' THEN 1 ELSE 0 END AS IsRetur,
    CASE WHEN SUBSTRING(sih.NoBukti, CHARINDEX('/', sih.NoBukti) + 1, 2) = 'RS' THEN 0
      ELSE ABS(sii.Qty) * sii.HargaJual END AS Penjualan,
    CASE WHEN SUBSTRING(sih.NoBukti, CHARINDEX('/', sih.NoBukti) + 1, 2) = 'RS'
      THEN ABS(sii.Qty) * sii.HargaJual ELSE 0 END AS Retur,
    CASE WHEN SUBSTRING(sih.NoBukti, CHARINDEX('/', sih.NoBukti) + 1, 2) = 'RS' THEN -1 ELSE 1 END
      * ABS(sii.Qty) * sii.HargaJual
      * (1 - sii.DiscountDistributorPsn / 100) AS Nett
    ${flag ? P.sql`, sii.ItemDisPsn, ${flag} AS Dikecualikan` : P.sql``}
  FROM SalesInvoiceHeaders sih
  JOIN Customers cu ON cu.CustomerId = sih.CustomerId
  JOIN SalesInvoiceItems sii ON sii.SalesInvoiceHeaderId = sih.SalesInvoiceHeaderId
  JOIN InventoryStocks is2 ON is2.InventoryStockId = sii.InventoryStockId
  JOIN Inventories i ON i.InventoryId = is2.InventoryId
  ${vendor ? P.sql`JOIN InventorySuppliers is3 ON is3.InventoryId = i.InventoryId AND is3.IsForSalesInvoice = 1` : P.sql``}
  WHERE sih.TglFaktur >= ${start} AND sih.TglFaktur < ${end}
    AND i.KodeItem NOT LIKE 'BB-%'
    AND sih.NoBukti NOT LIKE '__/DSI/%'
    ${cabang.length > 0 ? P.sql`AND ${cabangOf} IN (${P.join(cabang)})` : P.sql``}
    ${vendor ? P.sql`AND is3.KodeLgn = ${vendor}` : P.sql``}
`;
};

const fmt = (m) => m.format("YYYY-MM-DD");

const monthTotal = async (monthStart, cabang, vendor) => {
  const { client, P } = dbForYear(monthStart.year());
  const lines = salesLines(P, {
    start: fmt(monthStart),
    end: fmt(monthStart.clone().add(1, "month")),
    cabang,
    vendor,
  });
  const rows = await client.$queryRaw`SELECT SUM(l.Penjualan) AS Penjualan FROM (${lines}) l`;
  return toNumber(rows[0]?.Penjualan);
};

// Cash collected in the month, same definition as the Pelunasan Piutang report (incl. SSP).
// Payments on discount claim invoices (DSI) come from the principal, not customers, so
// they don't count toward collection.
const collectionTotal = async (monthStart, cabang) => {
  const { client, P } = dbForYear(monthStart.year());
  const rows = await client.$queryRaw`
    SELECT
      SUM(CASE WHEN i.TypeTrn IN ('K', 'M') THEN -i.JumlahTrn ELSE 0 END)
        - SUM(CASE WHEN i.TypeTrn = 'D' THEN i.JumlahTrn ELSE 0 END)
        + SUM(CASE WHEN i.TypeTrn = 'O' AND i.IsArSsp = 1 THEN -i.JumlahTrn ELSE 0 END) AS Collection
    FROM ArTransactionItems i
    LEFT JOIN Customers cu ON cu.CustomerId = i.CustomerId
    WHERE i.TglTrn >= ${fmt(monthStart)} AND i.TglTrn < ${fmt(monthStart.clone().add(1, "month"))}
      AND (i.TypeTrn IN ('K', 'M', 'D') OR (i.TypeTrn = 'O' AND i.IsArSsp = 1))
      AND i.ParentTransaction <> i.NoBukti
      AND i.ParentTransaction NOT LIKE '__/DSI/%'
      ${cabang.length > 0 ? P.sql`AND ${effectiveCabang(P, "i.KodeCc", "cu.KodeLgn")} IN (${P.join(cabang)})` : P.sql``}
  `;
  return toNumber(rows[0]?.Collection);
};

// The AR ledger starts here: before it only opening balances exist, without their payments
const AR_LEDGER_START = "2025-03-01";

// Effective PPN rate, for DOAR's NET+PPN. Also splits opening-balance invoices, which carry one gross
// amount without DPP and PPN.
const PPN_RATE = 0.11;

// 1 for rows of the Satoria group or of an invoice flagged under Outlet bermasalah, else 0. The
// DOAR card can include or exclude them, in both the receivable and the sales.
// kodeLgn and noFaktur are trusted column names.
const doarExcluded = (P, outlets, kodeLgn, noFaktur) => {
  const fakturs = [...new Set(outlets.flatMap((o) => o.faktur))];
  return P.sql`CASE
    ${SATORIA_CUSTOMERS.length > 0
      ? P.sql`WHEN ${P.raw(kodeLgn)} IN (${P.join(SATORIA_CUSTOMERS)}) THEN 1`
      : P.sql``}
    ${fakturs.length > 0
      ? P.sql`WHEN ${P.raw(noFaktur)} IN (${P.join(fakturs)}) THEN 1`
      : P.sql``}
    WHEN 1 = 0 THEN 1 ELSE 0 END`;
};

// Value HNA and Value NET of the Laporan Penjualan (invoices less returns; NET is after principal and
// distributor discount) per month from January to monthStart, as a Map of month number ->
// { include, exclude }, each { hna, net }; exclude is without the rows of doarExcluded
const doarSalesByMonth = async (monthStart, cabang, outlets) => {
  const { client, P } = dbForYear(monthStart.year());
  const lines = salesLines(P, {
    start: fmt(monthStart.clone().startOf("year")),
    end: fmt(monthStart.clone().add(1, "month")),
    cabang,
    flag: doarExcluded(P, outlets, "cu.KodeLgn", "sih.NoBukti"),
  });
  const rows = await client.$queryRaw`
    SELECT MONTH(l.TglFaktur) AS Bulan, l.Dikecualikan,
      SUM(l.Penjualan - l.Retur) AS Hna,
      SUM((l.Penjualan - l.Retur) * (1 - l.ItemDisPsn / 100)) AS Net
    FROM (${lines}) l
    GROUP BY MONTH(l.TglFaktur), l.Dikecualikan
  `;
  const months = new Map();
  for (const r of rows) {
    const bulan = Number(r.Bulan);
    if (!months.has(bulan)) {
      months.set(bulan, { include: { hna: 0, net: 0 }, exclude: { hna: 0, net: 0 } });
    }
    const scopes = Number(r.Dikecualikan) === 1 ? ["include"] : ["include", "exclude"];
    for (const scope of scopes) {
      months.get(bulan)[scope].hna += toNumber(r.Hna);
      months.get(bulan)[scope].net += toNumber(r.Net);
    }
  }
  return months;
};

// Outstanding DPP at the end of every month from January to monthStart, as a Map of month number ->
// { include, exclude }; exclude is without the rows of doarExcluded. DPP is Pendapatan Usaha less the
// item discounts of the invoices still unpaid, for the part not paid yet. Each position counts only
// ledger rows dated up to that month end, so later payments don't lower it. Same rule as the aging
// card: invoices with a remainder above 0.
// PPN still waiting for its SSP (nota debit less SSP received) comes off the remainder first, the
// rest is split by the invoice's own DPP and PPN.
//
// The ledger is read once: each invoice gets its running remainder per month it moved in, and the
// query returns only how much the total changed that month. Adding those up gives the positions.
const outstandingDppByMonth = async (monthStart, cabang, outlets) => {
  const { client, P } = dbForYear(monthStart.year());
  const cabangOf = effectiveCabang(P, "c.KodeDept", "c.KodeLgn");
  const running = (col) =>
    P.sql`SUM(SUM(${P.raw(col)})) OVER (PARTITION BY x.KodeDept, x.ParentTransaction, x.Dikecualikan ORDER BY x.Bulan ROWS UNBOUNDED PRECEDING)`;
  const rows = await client.$queryRaw`
    WITH movement AS (
      SELECT ${cabangOf} AS KodeDept, ati.ParentTransaction, ati.JumlahTrn,
        ${doarExcluded(P, outlets, "c.KodeLgn", "ati.ParentTransaction")} AS Dikecualikan,
        CASE WHEN ati.TypeTrn IN ('C', 'N') THEN ati.JumlahTrn ELSE 0 END AS Dpp,
        CASE WHEN ati.TypeTrn = 'F' THEN ati.JumlahTrn ELSE 0 END AS Ppn,
        CASE WHEN ati.JenisSsp = 'PPN' AND (ati.TypeTrn = 'D' OR (ati.TypeTrn = 'O' AND ati.IsArSsp = 1))
          THEN ati.JumlahTrn ELSE 0 END AS PpnSsp,
        CASE WHEN ati.TglTrn < ${fmt(monthStart.clone().startOf("year"))} THEN 0
          ELSE MONTH(ati.TglTrn) END AS Bulan
      FROM ArTransactionItems ati
      JOIN Customers c ON c.CustomerId = ati.CustomerId
      WHERE ati.TglTrn < ${fmt(monthStart.clone().add(1, "month"))}
        ${cabang.length > 0 ? P.sql`AND ${cabangOf} IN (${P.join(cabang)})` : P.sql``}
    ),
    position AS (
      SELECT x.KodeDept, x.ParentTransaction, x.Dikecualikan, x.Bulan,
        ${running("x.JumlahTrn")} AS Sisa,
        ${running("x.Dpp")} AS Dpp,
        ${running("x.Ppn")} AS Ppn,
        ${running("x.PpnSsp")} AS PpnSsp
      FROM movement x
      GROUP BY x.KodeDept, x.ParentTransaction, x.Dikecualikan, x.Bulan
    ),
    outstanding AS (
      SELECT o.KodeDept, o.ParentTransaction, o.Dikecualikan, o.Bulan,
        CASE WHEN o.Sisa > 0 THEN
          CAST(o.Sisa - CASE WHEN o.PpnSsp <= 0 THEN 0
            WHEN o.PpnSsp > o.Sisa THEN o.Sisa ELSE o.PpnSsp END AS float)
          * CASE WHEN o.Dpp > 0 THEN CAST(o.Dpp AS float) / CAST(o.Dpp + o.Ppn AS float)
            ELSE ${P.raw(String(1 / (1 + PPN_RATE)))} END
          ELSE 0 END AS Dpp
      FROM position o
    ),
    change AS (
      SELECT o.Bulan, o.Dikecualikan,
        o.Dpp - LAG(o.Dpp, 1, 0) OVER (PARTITION BY o.KodeDept, o.ParentTransaction, o.Dikecualikan ORDER BY o.Bulan) AS Dpp
      FROM outstanding o
    )
    SELECT Bulan, SUM(Dpp) AS Semua,
      SUM(CASE WHEN Dikecualikan = 0 THEN Dpp ELSE 0 END) AS TanpaDikecualikan
    FROM change GROUP BY Bulan
  `;
  const changeOf = new Map(rows.map((r) => [Number(r.Bulan), r]));
  const positions = new Map();
  let include = 0;
  let exclude = 0;
  for (let bulan = 0; bulan <= monthStart.month() + 1; bulan++) {
    include += toNumber(changeOf.get(bulan)?.Semua);
    exclude += toNumber(changeOf.get(bulan)?.TanpaDikecualikan);
    if (bulan > 0) positions.set(bulan, { include, exclude });
  }
  return positions;
};

// Sum the cabang targets in scope; null when none of them has a target set
const sumTargets = (monthTargets, cabang) => {
  const codes = cabang.length > 0 ? cabang : Object.keys(monthTargets);
  const total = { sales: null, collection: null };
  for (const code of codes) {
    for (const key of ["sales", "collection"]) {
      const v = monthTargets[code]?.[key];
      if (typeof v === "number") total[key] = (total[key] || 0) + v;
    }
  }
  return total;
};

const parseMonth = (raw) => moment.tz(raw || "", "YYYY-MM", true, TZ);

router.get("/targets", async (req, res) => {
  if (!TARGET_EDIT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "Tidak punya akses mengatur target" });
  }
  const month = parseMonth(req.query.month);
  if (!month.isValid()) {
    return res.status(400).json({ error: "month must use the YYYY-MM format" });
  }
  try {
    const key = month.format("YYYY-MM");
    const [departments, monthTargets] = await Promise.all([
      prisma2026.$queryRaw`SELECT KodeDept, NamaDept FROM Departments ORDER BY KodeDept`,
      targets.getMonth(key),
    ]);
    res.json({
      month: key,
      cabang: departments.map((d) => ({
        kode: d.KodeDept,
        nama: d.NamaDept,
        sales: monthTargets[d.KodeDept]?.sales ?? null,
        collection: monthTargets[d.KodeDept]?.collection ?? null,
      })),
    });
  } catch (error) {
    console.error("Failed to read dashboard targets:", error);
    res.status(500).json({ error: "Failed to read dashboard targets" });
  }
});

router.put("/targets", async (req, res) => {
  if (!TARGET_EDIT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "Tidak punya akses mengatur target" });
  }
  const month = parseMonth(req.body?.month);
  if (!month.isValid()) {
    return res.status(400).json({ error: "month must use the YYYY-MM format" });
  }
  const rows = req.body?.targets;
  if (!Array.isArray(rows)) {
    return res.status(400).json({ error: "targets must be an array" });
  }
  const valid = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
  try {
    const departments = await prisma2026.$queryRaw`SELECT KodeDept FROM Departments`;
    const known = new Set(departments.map((d) => d.KodeDept));
    const perCabang = {};
    for (const r of rows) {
      const sales = r?.sales ?? null;
      const collection = r?.collection ?? null;
      if (!known.has(r?.kode) || !valid(sales) || !valid(collection)) {
        return res.status(400).json({ error: `Target cabang ${r?.kode ?? "?"} tidak valid` });
      }
      if (sales !== null || collection !== null) perCabang[r.kode] = { sales, collection };
    }
    await targets.saveMonth(month.format("YYYY-MM"), perCabang);
    console.log("dashboard targets saved =>", month.format("YYYY-MM"), "by", req.user.username);
    res.json({ month: month.format("YYYY-MM"), saved: Object.keys(perCabang).length });
  } catch (error) {
    console.error("Failed to save dashboard targets:", error);
    res.status(500).json({ error: "Failed to save dashboard targets" });
  }
});

// ---- Outlet bermasalah: customers flagged by hand, with the invoices that are the problem ----

// Keeps the IN lists well under SQL Server's 2100-parameter limit
const MAX_PROBLEM_FAKTUR = 500;
const MAX_CATATAN = 500;
// Rounding leaves sub-rupiah remainders on paid invoices; below this an invoice counts as paid
const MIN_SISA = 1;
const dateOnly = (d) => (d ? moment.utc(d).format("YYYY-MM-DD") : null);

const departmentNames = async () => {
  const rows = await prisma2026.$queryRaw`SELECT KodeDept, NamaDept FROM Departments`;
  return new Map(rows.map((d) => [d.KodeDept, d.NamaDept]));
};

// Live outstanding of the stored invoices; an invoice paid since it was flagged shows sisa 0
const problemOutletStatus = async (outlets, names) => {
  const kodes = [...new Set(outlets.map((o) => o.kodeLgn))];
  const fakturs = [...new Set(outlets.flatMap((o) => o.faktur))];
  if (kodes.length === 0) return [];
  const { join } = Prisma2026;
  const cabangOf = effectiveCabang(Prisma2026, "c.KodeDept", "c.KodeLgn");
  const [customers, invoices] = await Promise.all([
    prisma2026.$queryRaw`
      SELECT c.KodeLgn, c.NamaLgn, ${cabangOf} AS KodeDept
      FROM Customers c
      WHERE c.KodeLgn IN (${join(kodes)})
    `,
    fakturs.length === 0
      ? []
      : prisma2026.$queryRaw`
          SELECT c.KodeLgn, ati.ParentTransaction AS NoFaktur,
            MIN(ati.TglTrnFaktur) AS TglFaktur, MIN(ati.TglJtpFaktur) AS TglJtp,
            SUM(ati.JumlahTrn) AS Sisa,
            DATEDIFF(DAY, MIN(CAST(ati.TglJtpFaktur AS date)), CAST(GETDATE() AS date)) AS HariLewat
          FROM ArTransactionItems ati
          JOIN Customers c ON c.CustomerId = ati.CustomerId
          WHERE c.KodeLgn IN (${join(kodes)}) AND ati.ParentTransaction IN (${join(fakturs)})
          GROUP BY c.KodeLgn, ati.ParentTransaction
        `,
  ]);
  const customerOf = new Map(customers.map((c) => [c.KodeLgn, c]));
  const invoiceOf = new Map(invoices.map((r) => [`${r.KodeLgn}|${r.NoFaktur}`, r]));
  return outlets.map((o) => {
    const c = customerOf.get(o.kodeLgn);
    const cabang = c?.KodeDept ?? o.cabang ?? null;
    const faktur = o.faktur.map((no) => {
      const r = invoiceOf.get(`${o.kodeLgn}|${no}`);
      const raw = toNumber(r?.Sisa);
      const sisa = raw >= MIN_SISA ? raw : 0;
      return {
        noFaktur: no,
        tglFaktur: dateOnly(r?.TglFaktur),
        tglJatuhTempo: dateOnly(r?.TglJtp),
        sisa,
        hariLewat: sisa > 0 && r ? toNumber(r.HariLewat) : null,
      };
    });
    const open = faktur.filter((f) => f.sisa > 0);
    return {
      kodeLgn: o.kodeLgn,
      namaLgn: c?.NamaLgn || o.namaLgn || o.kodeLgn,
      cabang,
      cabangNama: names.get(cabang) || cabang,
      catatan: o.catatan || "",
      updatedBy: o.updatedBy || null,
      updatedAt: o.updatedAt || null,
      faktur,
      sisa: open.reduce((s, f) => s + f.sisa, 0),
      fakturOutstanding: open.length,
      hariLewatMax: open.length > 0 ? Math.max(...open.map((f) => f.hariLewat ?? 0)) : null,
    };
  });
};

// Customers that still have outstanding invoices, for the picker in the settings dialog
router.get("/problem-outlets/customers", async (req, res) => {
  if (!TARGET_EDIT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "Tidak punya akses mengatur outlet bermasalah" });
  }
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json({ customers: [] });
  const like = `%${q}%`;
  try {
    const cabangOf = effectiveCabang(Prisma2026, "c.KodeDept", "c.KodeLgn");
    const [rows, names] = await Promise.all([
      prisma2026.$queryRaw`
        SELECT TOP 20 o.KodeLgn, o.NamaLgn, o.KodeDept, COUNT(*) AS Faktur, SUM(o.Sisa) AS Sisa
        FROM (
          SELECT c.KodeLgn, c.NamaLgn, ${cabangOf} AS KodeDept, ati.ParentTransaction,
            SUM(ati.JumlahTrn) AS Sisa
          FROM ArTransactionItems ati
          JOIN Customers c ON c.CustomerId = ati.CustomerId
          WHERE c.KodeLgn LIKE ${like} OR c.NamaLgn LIKE ${like}
          GROUP BY c.KodeLgn, c.NamaLgn, c.KodeDept, ati.ParentTransaction
          HAVING SUM(ati.JumlahTrn) >= ${MIN_SISA}
        ) o
        GROUP BY o.KodeLgn, o.NamaLgn, o.KodeDept
        ORDER BY o.NamaLgn
      `,
      departmentNames(),
    ]);
    res.json({
      customers: rows.map((r) => ({
        kodeLgn: r.KodeLgn,
        namaLgn: r.NamaLgn,
        cabang: r.KodeDept,
        cabangNama: names.get(r.KodeDept) || r.KodeDept,
        faktur: toNumber(r.Faktur),
        sisa: toNumber(r.Sisa),
      })),
    });
  } catch (error) {
    console.error("Failed to search problem-outlet customers:", error);
    res.status(500).json({ error: "Pencarian customer gagal" });
  }
});

// Outstanding invoices of one customer
router.get("/problem-outlets/invoices", async (req, res) => {
  if (!TARGET_EDIT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "Tidak punya akses mengatur outlet bermasalah" });
  }
  const kodeLgn = String(req.query.customer || "").trim();
  if (!kodeLgn) return res.status(400).json({ error: "customer wajib diisi" });
  try {
    const rows = await prisma2026.$queryRaw`
      SELECT ati.ParentTransaction AS NoFaktur,
        MIN(ati.TglTrnFaktur) AS TglFaktur, MIN(ati.TglJtpFaktur) AS TglJtp,
        SUM(ati.JumlahTrn) AS Sisa,
        DATEDIFF(DAY, MIN(CAST(ati.TglJtpFaktur AS date)), CAST(GETDATE() AS date)) AS HariLewat
      FROM ArTransactionItems ati
      JOIN Customers c ON c.CustomerId = ati.CustomerId
      WHERE c.KodeLgn = ${kodeLgn}
      GROUP BY ati.ParentTransaction
      HAVING SUM(ati.JumlahTrn) >= ${MIN_SISA}
      ORDER BY MIN(ati.TglJtpFaktur), ati.ParentTransaction
    `;
    res.json({
      invoices: rows.map((r) => ({
        noFaktur: r.NoFaktur,
        tglFaktur: dateOnly(r.TglFaktur),
        tglJatuhTempo: dateOnly(r.TglJtp),
        sisa: toNumber(r.Sisa),
        hariLewat: toNumber(r.HariLewat),
      })),
    });
  } catch (error) {
    console.error("Failed to read problem-outlet invoices:", error);
    res.status(500).json({ error: "Faktur outstanding tidak dapat dimuat" });
  }
});

router.get("/problem-outlets", async (req, res) => {
  if (!TARGET_EDIT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "Tidak punya akses mengatur outlet bermasalah" });
  }
  try {
    const [stored, names] = await Promise.all([problemOutlets.getAll(), departmentNames()]);
    res.json({ outlets: await problemOutletStatus(stored, names) });
  } catch (error) {
    console.error("Failed to read problem outlets:", error);
    res.status(500).json({ error: "Daftar outlet bermasalah tidak dapat dimuat" });
  }
});

// Replaces the whole list, like the targets
router.put("/problem-outlets", async (req, res) => {
  if (!TARGET_EDIT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "Tidak punya akses mengatur outlet bermasalah" });
  }
  const rows = req.body?.outlets;
  if (!Array.isArray(rows)) {
    return res.status(400).json({ error: "outlets must be an array" });
  }
  const seen = new Set();
  const clean = [];
  for (const r of rows) {
    const kodeLgn = typeof r?.kodeLgn === "string" ? r.kodeLgn.trim() : "";
    const faktur = Array.isArray(r?.faktur)
      ? [...new Set(r.faktur.filter((f) => typeof f === "string" && f.trim()).map((f) => f.trim()))]
      : [];
    const catatan = typeof r?.catatan === "string" ? r.catatan.trim() : "";
    if (!kodeLgn || faktur.length === 0) {
      return res.status(400).json({ error: `Outlet ${kodeLgn || "?"} harus punya minimal satu faktur` });
    }
    if (seen.has(kodeLgn)) {
      return res.status(400).json({ error: `Outlet ${kodeLgn} tercantum dua kali` });
    }
    if (catatan.length > MAX_CATATAN) {
      return res.status(400).json({ error: `Catatan outlet ${kodeLgn} maksimal ${MAX_CATATAN} karakter` });
    }
    seen.add(kodeLgn);
    clean.push({ kodeLgn, faktur, catatan });
  }
  const totalFaktur = clean.reduce((s, o) => s + o.faktur.length, 0);
  if (totalFaktur > MAX_PROBLEM_FAKTUR) {
    return res.status(400).json({ error: `Maksimal ${MAX_PROBLEM_FAKTUR} faktur untuk semua outlet` });
  }

  try {
    const existing = new Map((await problemOutlets.getAll()).map((o) => [o.kodeLgn, o]));
    let customerOf = new Map();
    const owned = new Set();
    if (clean.length > 0) {
      const { join } = Prisma2026;
      const kodes = clean.map((o) => o.kodeLgn);
      const fakturs = [...new Set(clean.flatMap((o) => o.faktur))];
      const cabangOf = effectiveCabang(Prisma2026, "c.KodeDept", "c.KodeLgn");
      const [customers, pairs] = await Promise.all([
        prisma2026.$queryRaw`
          SELECT c.KodeLgn, c.NamaLgn, ${cabangOf} AS KodeDept
          FROM Customers c WHERE c.KodeLgn IN (${join(kodes)})
        `,
        prisma2026.$queryRaw`
          SELECT DISTINCT c.KodeLgn, ati.ParentTransaction AS NoFaktur
          FROM ArTransactionItems ati
          JOIN Customers c ON c.CustomerId = ati.CustomerId
          WHERE c.KodeLgn IN (${join(kodes)}) AND ati.ParentTransaction IN (${join(fakturs)})
        `,
      ]);
      customerOf = new Map(customers.map((c) => [c.KodeLgn, c]));
      pairs.forEach((p) => owned.add(`${p.KodeLgn}|${p.NoFaktur}`));
    }

    const now = new Date().toISOString();
    const outlets = [];
    for (const o of clean) {
      const c = customerOf.get(o.kodeLgn);
      if (!c) return res.status(400).json({ error: `Customer ${o.kodeLgn} tidak ditemukan` });
      const foreign = o.faktur.find((f) => !owned.has(`${o.kodeLgn}|${f}`));
      if (foreign) {
        return res.status(400).json({ error: `Faktur ${foreign} bukan milik customer ${o.kodeLgn}` });
      }
      const prev = existing.get(o.kodeLgn);
      const unchanged =
        prev &&
        prev.catatan === o.catatan &&
        prev.faktur.length === o.faktur.length &&
        prev.faktur.every((f) => o.faktur.includes(f));
      outlets.push({
        kodeLgn: o.kodeLgn,
        namaLgn: c.NamaLgn,
        cabang: c.KodeDept,
        faktur: o.faktur,
        catatan: o.catatan,
        updatedBy: unchanged ? prev.updatedBy : req.user.username,
        updatedAt: unchanged ? prev.updatedAt : now,
      });
    }

    await problemOutlets.saveAll(outlets);
    console.log("dashboard problem outlets saved =>", outlets.length, "by", req.user.username);
    res.json({ saved: outlets.length });
  } catch (error) {
    console.error("Failed to save problem outlets:", error);
    res.status(500).json({ error: "Daftar outlet bermasalah gagal disimpan" });
  }
});

router.get("/summary", async (req, res) => {
  try {
    const now = moment.tz(TZ);
    const month = moment.tz(req.query.month || now.format("YYYY-MM"), "YYYY-MM", true, TZ);
    if (!month.isValid()) {
      return res.status(400).json({ error: "month must use the YYYY-MM format" });
    }
    if (month.isAfter(now, "month")) {
      return res.status(400).json({ error: "month cannot be in the future" });
    }

    const monthStart = month.clone().startOf("month");
    const monthEnd = monthStart.clone().add(1, "month");
    const yearStart = monthStart.clone().startOf("year");
    const cabang = resolveCabang(req.user, req.query.cabang?.trim());
    const vendor = req.user.vendor || null;

    const { client, P } = dbForYear(monthStart.year());
    const yearLines = salesLines(P, {
      start: fmt(yearStart),
      end: fmt(monthEnd),
      cabang,
      vendor,
    });
    const monthLines = salesLines(P, {
      start: fmt(monthStart),
      end: fmt(monthEnd),
      cabang,
      vendor,
    });

    const canChooseCabang = ALL_CABANG_ROLES.includes(req.user.role);
    // Customer-level like piutang, so vendor (principal) users don't see it
    const storedOutlets = vendor ? null : await problemOutlets.getAll();
    const [trend, kpi, byCabang, byGroup, topProducts, topCustomers, prevMonthPenjualan, collection, monthTargets, cabangList, arByMonth, doarSales] = await Promise.all([
      client.$queryRaw`
        SELECT MONTH(l.TglFaktur) AS Bulan,
          SUM(CASE WHEN l.TipeJual = 'E' THEN l.Penjualan ELSE 0 END) AS EKatalog,
          SUM(CASE WHEN l.TipeJual = 'E' THEN 0 ELSE l.Penjualan END) AS Reguler,
          SUM(CASE WHEN cg.CustomerGroupCode IN (${P.join(SUBDIST_GROUPS)}) THEN l.Penjualan ELSE 0 END) AS Subdist,
          SUM(CASE WHEN cg.CustomerGroupCode IN (${P.join(SUBDIST_GROUPS)}) THEN 0 ELSE l.Penjualan END) AS NonSubdist
        FROM (${yearLines}) l
        JOIN Customers c ON c.CustomerId = l.CustomerId
        LEFT JOIN CustomerGroups cg ON cg.CustomerGroupId = c.CustomerGroupId
        GROUP BY MONTH(l.TglFaktur)
        ORDER BY Bulan
      `,
      client.$queryRaw`
        SELECT
          SUM(l.Penjualan) AS Penjualan,
          SUM(l.Retur) AS Retur,
          SUM(l.Penjualan) - SUM(l.Retur) - SUM(l.Nett) AS DiskonDistributor,
          SUM(l.Nett) AS Bersih,
          COUNT(DISTINCT CASE WHEN l.IsRetur = 0 THEN l.SalesInvoiceHeaderId END) AS Faktur,
          COUNT(DISTINCT CASE WHEN l.IsRetur = 0 THEN l.CustomerId END) AS Pelanggan
        FROM (${monthLines}) l
      `,
      client.$queryRaw`
        SELECT l.KodeCc, d.NamaDept, SUM(l.Penjualan) AS Penjualan
        FROM (${monthLines}) l
        LEFT JOIN Departments d ON d.KodeDept = l.KodeCc
        GROUP BY l.KodeCc, d.NamaDept
        ORDER BY Penjualan DESC
      `,
      client.$queryRaw`
        SELECT cg.CustomerGroupName AS Grup, SUM(l.Penjualan) AS Penjualan, COUNT(DISTINCT l.CustomerId) AS Pelanggan
        FROM (${monthLines}) l
        JOIN Customers c ON c.CustomerId = l.CustomerId
        JOIN CustomerGroups cg ON cg.CustomerGroupId = c.CustomerGroupId
        GROUP BY cg.CustomerGroupName
        ORDER BY Penjualan DESC
      `,
      client.$queryRaw`
        SELECT TOP 10 l.KodeItem, l.NamaBarang, SUM(l.Penjualan) AS Penjualan
        FROM (${monthLines}) l
        GROUP BY l.KodeItem, l.NamaBarang
        ORDER BY Penjualan DESC
      `,
      client.$queryRaw`
        SELECT TOP 10 c.KodeLgn, c.NamaLgn, l.KodeCc, SUM(l.Penjualan) AS Penjualan
        FROM (${monthLines}) l
        JOIN Customers c ON c.CustomerId = l.CustomerId
        GROUP BY c.KodeLgn, c.NamaLgn, l.KodeCc
        ORDER BY Penjualan DESC
      `,
      monthTotal(monthStart.clone().subtract(1, "month"), cabang, vendor),
      // Targets are distributor-wide, so vendor (principal) users don't see them
      vendor ? null : collectionTotal(monthStart, cabang),
      vendor ? null : targets.getMonth(monthStart.format("YYYY-MM")),
      // Cabang names come from SDLdb002, the current master (SDLdb001 lacks newer cabang like Sidoarjo)
      prisma2026.$queryRaw`SELECT KodeDept, NamaDept FROM Departments ORDER BY KodeDept`,
      vendor ? null : outstandingDppByMonth(monthStart, cabang, storedOutlets),
      vendor ? null : doarSalesByMonth(monthStart, cabang, storedOutlets),
    ]);

    // Receivables are customer-level, so vendor (principal) users don't see them.
    let piutang = null;
    if (!vendor) {
      const { sql, join } = Prisma2026;
      const cabangOf = effectiveCabang(Prisma2026, "c.KodeDept", "c.KodeLgn");
      const cabangFilter = cabang.length > 0 ? sql`AND ${cabangOf} IN (${join(cabang)})` : sql``;
      const outstanding = sql`
        SELECT x.KodeDept, SUM(x.JumlahTrn) AS Outstanding,
          DATEDIFF(DAY, MIN(CAST(x.TglJtpFaktur AS date)), CAST(GETDATE() AS date)) AS HariLewat
        FROM (
          SELECT ${cabangOf} AS KodeDept, ati.ParentTransaction, ati.JumlahTrn, ati.TglJtpFaktur
          FROM ArTransactionItems ati
          JOIN Customers c ON c.CustomerId = ati.CustomerId
          WHERE 1 = 1 ${cabangFilter}
        ) x
        GROUP BY x.KodeDept, x.ParentTransaction
        HAVING SUM(x.JumlahTrn) > 0
      `;
      // Same outstanding invoices, limited to the Satoria group customers
      const satoriaOutstanding =
        SATORIA_CUSTOMERS.length > 0
          ? sql`
              SELECT ati.ParentTransaction, SUM(ati.JumlahTrn) AS Outstanding,
                DATEDIFF(DAY, MIN(CAST(ati.TglJtpFaktur AS date)), CAST(GETDATE() AS date)) AS HariLewat
              FROM ArTransactionItems ati
              JOIN Customers c ON c.CustomerId = ati.CustomerId
              WHERE c.KodeLgn IN (${join(SATORIA_CUSTOMERS)}) ${cabangFilter}
              GROUP BY ati.ParentTransaction
              HAVING SUM(ati.JumlahTrn) > 0
            `
          : null;
      const [aging, perCabang, satoriaAging] = await Promise.all([
        prisma2026.$queryRaw`
          SELECT
            COUNT(*) AS Faktur,
            SUM(o.Outstanding) AS Total,
            SUM(CASE WHEN o.HariLewat <= 0 THEN o.Outstanding ELSE 0 END) AS BelumJatuhTempo,
            SUM(CASE WHEN o.HariLewat BETWEEN 1 AND 30 THEN o.Outstanding ELSE 0 END) AS Lewat1_30,
            SUM(CASE WHEN o.HariLewat BETWEEN 31 AND 60 THEN o.Outstanding ELSE 0 END) AS Lewat31_60,
            SUM(CASE WHEN o.HariLewat BETWEEN 61 AND 90 THEN o.Outstanding ELSE 0 END) AS Lewat61_90,
            SUM(CASE WHEN o.HariLewat > 90 THEN o.Outstanding ELSE 0 END) AS Lewat90
          FROM (${outstanding}) o
        `,
        prisma2026.$queryRaw`
          SELECT o.KodeDept, d.NamaDept,
            SUM(o.Outstanding) AS Total,
            SUM(CASE WHEN o.HariLewat > 0 THEN o.Outstanding ELSE 0 END) AS JatuhTempo
          FROM (${outstanding}) o
          LEFT JOIN Departments d ON d.KodeDept = o.KodeDept
          GROUP BY o.KodeDept, d.NamaDept
          ORDER BY Total DESC
        `,
        satoriaOutstanding
          ? prisma2026.$queryRaw`
              SELECT
                COUNT(*) AS Faktur,
                SUM(o.Outstanding) AS Total,
                SUM(CASE WHEN o.HariLewat <= 0 THEN o.Outstanding ELSE 0 END) AS BelumJatuhTempo,
                SUM(CASE WHEN o.HariLewat BETWEEN 1 AND 30 THEN o.Outstanding ELSE 0 END) AS Lewat1_30,
                SUM(CASE WHEN o.HariLewat BETWEEN 31 AND 60 THEN o.Outstanding ELSE 0 END) AS Lewat31_60,
                SUM(CASE WHEN o.HariLewat BETWEEN 61 AND 90 THEN o.Outstanding ELSE 0 END) AS Lewat61_90,
                SUM(CASE WHEN o.HariLewat > 90 THEN o.Outstanding ELSE 0 END) AS Lewat90
              FROM (${satoriaOutstanding}) o
            `
          : [],
      ]);
      const a = aging[0] || {};
      piutang = {
        total: toNumber(a.Total),
        faktur: toNumber(a.Faktur),
        aging: [
          { bucket: "Belum jatuh tempo", value: toNumber(a.BelumJatuhTempo) },
          { bucket: "1–30 hari", value: toNumber(a.Lewat1_30) },
          { bucket: "31–60 hari", value: toNumber(a.Lewat31_60) },
          { bucket: "61–90 hari", value: toNumber(a.Lewat61_90) },
          { bucket: "> 90 hari", value: toNumber(a.Lewat90) },
        ],
        perCabang: perCabang.map((r) => ({
          kode: r.KodeDept,
          nama: r.NamaDept || r.KodeDept,
          total: toNumber(r.Total),
          jatuhTempo: toNumber(r.JatuhTempo),
        })),
        // Part of the totals above; the dashboard moves it out of the aging rows into its own row.
        // Buckets are in the same order as aging.
        grupSatoria: (() => {
          const g = satoriaAging[0] || {};
          return {
            customers: SATORIA_CUSTOMERS,
            total: toNumber(g.Total),
            faktur: toNumber(g.Faktur),
            aging: [g.BelumJatuhTempo, g.Lewat1_30, g.Lewat31_60, g.Lewat61_90, g.Lewat90].map(toNumber),
          };
        })(),
        asOf: now.format("YYYY-MM-DD"),
      };
    }

    const cabangName = new Map(cabangList.map((d) => [d.KodeDept, d.NamaDept]));

    // Customer-level like piutang, so vendor (principal) users don't see it
    let outletBermasalah = null;
    if (!vendor) {
      const status = await problemOutletStatus(storedOutlets, cabangName);
      outletBermasalah = {
        canEdit: TARGET_EDIT_ROLES.includes(req.user.role),
        outlets: status
          .filter((o) => cabang.length === 0 || cabang.includes(o.cabang))
          .sort((a, b) => b.sisa - a.sisa),
      };
    }
    const k = kpi[0] || {};
    const trendByMonth = new Map(trend.map((r) => [Number(r.Bulan), r]));
    // DOAR, with or without the Satoria group and the flagged invoices (include / exclude):
    //   dpp = outstanding DPP / Value HNA x days in the month
    //   net = (outstanding DPP + 11% PPN) / (Value NET + 11% PPN) x days in the month
    // hari is null when it can't be computed: no sales, or before the AR ledger starts.
    const doarPerBulan = arByMonth && Array.from({ length: monthStart.month() + 1 }, (_, idx) => {
      const m = yearStart.clone().month(idx);
      const inLedger = fmt(m) >= AR_LEDGER_START;
      const jumlahHari = m.daysInMonth();
      const basis = (piutang, penjualan) => ({
        piutang,
        penjualan,
        hari: piutang !== null && penjualan > 0 ? (piutang / penjualan) * jumlahHari : null,
      });
      const scope = (key) => {
        const dpp = inLedger ? arByMonth.get(idx + 1)?.[key] ?? 0 : null;
        const { hna, net } = doarSales.get(idx + 1)?.[key] || { hna: 0, net: 0 };
        return {
          dpp: basis(dpp, hna),
          net: basis(dpp === null ? null : dpp * (1 + PPN_RATE), net * (1 + PPN_RATE)),
        };
      };
      return { bulan: idx + 1, jumlahHari, include: scope("include"), exclude: scope("exclude") };
    });
    const ytd = trend.reduce((sum, r) => sum + toNumber(r.EKatalog) + toNumber(r.Reguler), 0);

    res.json({
      period: {
        month: monthStart.format("YYYY-MM"),
        isCurrentMonth: monthStart.isSame(now, "month"),
        asOfDate: now.format("YYYY-MM-DD"),
        // Server time (Asia/Jakarta) the figures were read, for the "data per" label
        asOfTime: now.format("HH:mm"),
      },
      scope: {
        cabang,
        vendor: Boolean(vendor),
        canChooseCabang,
        cabangList: canChooseCabang ? cabangList.map((d) => ({ kode: d.KodeDept, nama: d.NamaDept })) : [],
      },
      penjualan: {
        // "Total Penjualan" in the PNL; the next three reconcile it to "Penjualan Bersih"
        penjualan: toNumber(k.Penjualan),
        penjualanBulanLalu: prevMonthPenjualan,
        retur: toNumber(k.Retur),
        diskonDistributor: toNumber(k.DiskonDistributor),
        penjualanBersih: toNumber(k.Bersih),
        faktur: toNumber(k.Faktur),
        pelanggan: toNumber(k.Pelanggan),
        ytd,
        trend: Array.from({ length: monthStart.month() + 1 }, (_, idx) => {
          const r = trendByMonth.get(idx + 1);
          return {
            bulan: idx + 1,
            eKatalog: toNumber(r?.EKatalog),
            reguler: toNumber(r?.Reguler),
            subdist: toNumber(r?.Subdist),
            nonSubdist: toNumber(r?.NonSubdist),
          };
        }),
        perCabang: byCabang.map((r) => ({
          kode: r.KodeCc,
          nama: cabangName.get(r.KodeCc) || r.NamaDept || r.KodeCc,
          penjualan: toNumber(r.Penjualan),
        })),
        perGrup: byGroup.map((r) => ({
          grup: r.Grup,
          penjualan: toNumber(r.Penjualan),
          pelanggan: toNumber(r.Pelanggan),
        })),
        topProduk: topProducts.map((r) => ({ kode: r.KodeItem, nama: r.NamaBarang, penjualan: toNumber(r.Penjualan) })),
        topPelanggan: topCustomers.map((r) => ({
          kode: r.KodeLgn,
          nama: r.NamaLgn,
          cabang: cabangName.get(r.KodeCc) || r.KodeCc,
          penjualan: toNumber(r.Penjualan),
        })),
      },
      piutang,
      // One entry per month from January to the chosen month; null for vendor users
      doarPerBulan,
      outletBermasalah,
      target: vendor
        ? null
        : (() => {
            const t = sumTargets(monthTargets, cabang);
            return {
              // Net of returns, the same total as the Laporan Penjualan (ValueHNA)
              sales: { target: t.sales, pencapaian: toNumber(k.Penjualan) - toNumber(k.Retur) },
              collection: { target: t.collection, pencapaian: collection },
              canEdit: TARGET_EDIT_ROLES.includes(req.user.role),
            };
          })(),
    });
  } catch (error) {
    console.error("Failed to build dashboard summary:", error);
    res.status(500).json({ error: "Failed to build dashboard summary" });
  }
});

module.exports = router;
