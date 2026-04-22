/**
 * Seeds vehicle header + history rows for license plate CWV1070 from
 * backend/data/cwv1070-history-seed.json (Corporate Vehicle Management Ledger).
 *
 * Usage (from backend/):
 *   node scripts/seed-cwv1070-history.mjs
 *
 * Requires: vehicles row with matching license_plate. Deletes existing
 * vehicle_history_entries for that vehicle, then inserts seed rows.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { open } from "sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.join(__dirname, "..");
const seedPath = path.join(backendRoot, "data", "cwv1070-history-seed.json");

const dbPath = process.env.DB_PATH || path.join(backendRoot, "assets.db");

function parseBody(entry) {
  const nextOilEmphasis =
    entry.nextOilEmphasis === true || entry.nextOilEmphasis === 1 || entry.nextOilEmphasis === "1"
      ? 1
      : 0;
  const rh = (entry.rowHighlight || "").trim();
  const rowHighlight = rh === "yellow" ? "yellow" : "";
  const opt = (v) => {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    return s || null;
  };
  return {
    repair_date: opt(entry.repairDate),
    repair_details: opt(entry.repairDetails),
    repair_shop: opt(entry.repairShop),
    amount: opt(entry.amount),
    current_mileage: opt(entry.currentMileage),
    oil_change_mileage: opt(entry.oilChangeMileage),
    next_oil_due: opt(entry.nextOilDue),
    next_oil_emphasis: nextOilEmphasis,
    insurance_start: opt(entry.insuranceStart),
    insurance_end: opt(entry.insuranceEnd),
    insurance_company: opt(entry.insuranceCompany),
    remind_in: opt(entry.remindIn),
    pic: opt(entry.pic),
    remarks: opt(entry.remarks),
    row_highlight: rowHighlight,
  };
}

async function main() {
  if (!fs.existsSync(seedPath)) {
    console.error("Missing seed file:", seedPath);
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
  const plate = String(raw.licensePlate || "").trim();
  if (!plate) {
    console.error("Seed JSON must include licensePlate");
    process.exit(1);
  }

  const db = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });
  await db.exec("PRAGMA foreign_keys = ON;");

  const hasVehicles = await db.get(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='vehicles'"
  );
  if (!hasVehicles) {
    console.error(
      "Table `vehicles` not found. Start the backend once (node server.js) so the database is initialized, then add vehicle CWV1070 in GAAMS and run this script again."
    );
    await db.close();
    process.exit(1);
  }

  let vehicle = await db.get(
    "SELECT id FROM vehicles WHERE UPPER(TRIM(license_plate)) = UPPER(TRIM(?))",
    [plate]
  );
  const h = raw.vehicleHeader || {};
  if (!vehicle && raw.createVehicleIfMissing) {
    const name =
      [h.make, h.model].filter((x) => String(x || "").trim()).join(" ").trim() || plate;
    const ins = await db.run(
      `INSERT INTO vehicles (
        name, license_plate, make, model, wiper_blade_size, purchase_mileage, purchase_date, tire_size
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name,
        plate,
        (h.make ?? "").trim() || null,
        (h.model ?? "").trim() || null,
        (h.wiperBladeSize ?? "").trim() || null,
        (h.purchaseMileage ?? "").trim() || null,
        (h.purchaseDate ?? "").trim() || null,
        (h.tireSize ?? "").trim() || null,
      ]
    );
    vehicle = { id: ins.lastID };
    console.log(`Created vehicle id=${vehicle.id} for plate ${plate}`);
  } else if (!vehicle) {
    console.error(
      `No vehicle with license plate "${plate}". Add the vehicle in GAAMS, or set createVehicleIfMissing to true in the seed JSON.`
    );
    await db.close();
    process.exit(1);
  }
  const vehicleId = vehicle.id;
  console.log(`Using vehicle id=${vehicleId} for plate ${plate}`);

  await db.run(
    `UPDATE vehicles SET
      make = ?,
      model = ?,
      wiper_blade_size = ?,
      purchase_mileage = ?,
      purchase_date = ?,
      tire_size = ?
    WHERE id = ?`,
    [
      (h.make ?? "").trim(),
      (h.model ?? "").trim(),
      (h.wiperBladeSize ?? "").trim(),
      (h.purchaseMileage ?? "").trim(),
      (h.purchaseDate ?? "").trim(),
      (h.tireSize ?? "").trim(),
      vehicleId,
    ]
  );
  console.log("Updated vehicle header fields (make, model, wiper, purchase, tire).");

  await db.run("DELETE FROM vehicle_history_entries WHERE vehicle_id = ?", [vehicleId]);

  const entries = raw.entries || [];
  let sortOrder = 0;
  for (const entry of entries) {
    const p = parseBody(entry);
    await db.run(
      `INSERT INTO vehicle_history_entries (
        vehicle_id, sort_order, repair_date, repair_details, repair_shop, amount, current_mileage,
        oil_change_mileage, next_oil_due, next_oil_emphasis, insurance_start, insurance_end, insurance_company,
        remind_in, pic, remarks, row_highlight
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        vehicleId,
        sortOrder++,
        p.repair_date,
        p.repair_details,
        p.repair_shop,
        p.amount,
        p.current_mileage,
        p.oil_change_mileage,
        p.next_oil_due,
        p.next_oil_emphasis,
        p.insurance_start,
        p.insurance_end,
        p.insurance_company,
        p.remind_in,
        p.pic,
        p.remarks,
        p.row_highlight,
      ]
    );
  }

  console.log(`Inserted ${entries.length} history rows for ${plate}.`);
  await db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
