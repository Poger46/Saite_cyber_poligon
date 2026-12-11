import { readFile } from "node:fs/promises";
import { pool } from "./db.mjs";

const sql = await readFile(new URL("../sql/001_init.sql", import.meta.url), "utf8");
await pool.query(sql);
console.log("Migration 001_init applied");
await pool.query(await readFile(new URL("../sql/002_performance.sql", import.meta.url), "utf8"));
console.log("Migration 002_performance applied");
await pool.query(await readFile(new URL("../sql/003_cleanup_indexes.sql", import.meta.url), "utf8"));
console.log("Migration 003_cleanup_indexes applied");
await pool.query(await readFile(new URL("../sql/005_payroll.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/006_wallet_precision.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/007_wave1.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/008_training.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/009_storage_lots.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/010_personal_holdings.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/011_departure_sales.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/012_company_data.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/013_deputy_role.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/014_gateway_recovery.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/015_auction_publication.sql", import.meta.url), "utf8"));
await pool.query(await readFile(new URL("../sql/016_auction_bids.sql", import.meta.url), "utf8"));
for (const name of ['017_storage_funding.sql','018_kit_saving.sql','019_voluntary_sale.sql','020_sale_settlement.sql','021_first_storage_start.sql','022_raid_defense.sql','023_transfer_receipts.sql','024_raid_rewards.sql','025_game_backdoors.sql']) {
  await pool.query(await readFile(new URL('../sql/'+name, import.meta.url), 'utf8'));
}
await pool.end();
