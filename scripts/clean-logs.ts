// 一次性腳本：把歷史日誌 detail 中的控制字元壓平
import { Database } from "bun:sqlite";

const db = new Database("logs.db");
const all = db.query("SELECT id, detail FROM logs WHERE detail IS NOT NULL").all() as {
  id: number;
  detail: string;
}[];
let fixed = 0;
for (const r of all) {
  const clean = r.detail.replace(/[\u0000-\u001f\u007f]/g, " ");
  if (clean !== r.detail) {
    db.run("UPDATE logs SET detail = ? WHERE id = ?", [clean, r.id]);
    fixed++;
  }
}
console.log("cleaned:", fixed);
