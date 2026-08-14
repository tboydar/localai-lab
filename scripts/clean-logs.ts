// \u4e00\u6b21\u6027\u8173\u672c\uff1a\u628a\u6b77\u53f2\u65e5\u8a8c detail \u4e2d\u7684\u63a7\u5236\u5b57\u5143\u58d3\u5e73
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
