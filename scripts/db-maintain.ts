import { stat } from "node:fs/promises";
import { rollbackBotGroups } from "../server/core/bot-group-migration";
import { repairOrphanedGroupTasks } from "../server/core/group-task-repair";
import { Store, defaultDbPath } from "../server/core/store";

const [command, apply, ...extra] = process.argv.slice(2);
const rollback = command === "rollback-bot-groups";
const valid = rollback
  ? apply === undefined || (apply === "--apply" && extra.length === 1 && !!extra[0])
  : (command === "upgrade-schema" || command === "repair-group-tasks") && apply === "--apply" && !extra.length;
if (!valid) {
  throw new Error("Usage (stop Vega and back up first): npm run db:maintain -- <upgrade-schema|repair-group-tasks> --apply or rollback-bot-groups [--apply <batch-id>]");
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
  if (rollback) {
    const result = await rollbackBotGroups(store, extra[0]);
    console.info(JSON.stringify(result, null, 2));
    if (result.status === "preview") {
      console.warn("Preview only. Restoring groups reopens access to the original group members. Manual BOT grants are preserved.");
    }
  } else if (command === "repair-group-tasks") {
    const { scanned, repaired } = await repairOrphanedGroupTasks(store);
    console.info(`Group tasks: scanned=${scanned}, repaired=${repaired}`);
  } else {
    console.info("Schema 6 maintenance completed.");
  }
} finally {
  await store.close();
}
