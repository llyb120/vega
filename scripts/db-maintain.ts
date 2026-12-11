import { stat } from "node:fs/promises";
import { repairOrphanedGroupTasks } from "../server/core/group-task-repair";
import { Store, defaultDbPath } from "../server/core/store";

const [command, apply, ...extra] = process.argv.slice(2);
if ((command !== "upgrade-schema" && command !== "repair-group-tasks") || apply !== "--apply" || extra.length) {
  throw new Error("Usage (stop Vega and back up first): npm run db:maintain -- <upgrade-schema|repair-group-tasks> --apply");
}
const target = defaultDbPath();
if ((process.env.DB_TYPE || "sqlite") === "sqlite") {
  if (!(process.env.VEGA_DB?.trim() || process.env.VEGA_DATA_DIR?.trim()) || !(await stat(target)).isFile()) {
    throw new Error("Set VEGA_DB or VEGA_DATA_DIR to select an existing SQLite database");
  }
} else if (process.env.DB_TYPE !== "mysql" || !(process.env.MYSQL_URL || process.env.MYSQL_DATABASE)) {
  throw new Error("Select an existing MySQL database via DB_TYPE=mysql and MYSQL_URL or MYSQL_DATABASE");
}
const store = await Store.open(target, command === "upgrade-schema" ? command : "existing");
try {
  if (command === "repair-group-tasks") {
    const { scanned, repaired } = await repairOrphanedGroupTasks(store);
    console.info(`Group tasks: scanned=${scanned}, repaired=${repaired}`);
  } else {
    console.info("Schema 6 maintenance completed.");
  }
} finally {
  await store.close();
}
