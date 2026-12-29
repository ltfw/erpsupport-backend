const fs = require("fs/promises");
const path = require("path");

// Outlets flagged as problematic on the dashboard, kept in a JSON file next to the targets:
//   { "outlets": [ { "kodeLgn": "C0001", "namaLgn": "...", "cabang": "02",
//                    "faktur": ["02/SI/2026/00012", ...], "catatan": "...",
//                    "updatedBy": "user", "updatedAt": "2026-12-28T08:00:00.000Z" }, ... ] }
// It lives in the same data/ directory as dashboard-targets.json, so the Docker volume that
// keeps the targets across rebuilds keeps this list too.
const OUTLET_FILE =
  process.env.DASHBOARD_PROBLEM_OUTLET_FILE ||
  path.join(__dirname, "..", "data", "dashboard-problem-outlets.json");

const getAll = async () => {
  try {
    const parsed = JSON.parse(await fs.readFile(OUTLET_FILE, "utf8"));
    return Array.isArray(parsed.outlets) ? parsed.outlets : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};

// Serialise writes so two saves in flight can't interleave
let writeQueue = Promise.resolve();

const saveAll = (outlets) => {
  const run = writeQueue.then(async () => {
    await fs.mkdir(path.dirname(OUTLET_FILE), { recursive: true });
    // Write then rename, so a crash mid-write never leaves a truncated file
    const tmp = `${OUTLET_FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ outlets }, null, 2));
    await fs.rename(tmp, OUTLET_FILE);
  });
  writeQueue = run.catch(() => {});
  return run;
};

module.exports = { getAll, saveAll };
