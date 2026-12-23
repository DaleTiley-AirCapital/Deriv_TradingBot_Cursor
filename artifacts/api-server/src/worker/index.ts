import { portfolio } from "./paperForward.js";
import { research } from "./paperStudy.js";
import { ensureWorkerJobsTable } from "../core/worker/jobs.js";
import { runWorkerLoop } from "../core/worker/runner.js";

async function main() {
  console.log("[worker] booting generic worker service...");
  await ensureWorkerJobsTable();
  console.log("[worker] worker_jobs schema ready");
  void portfolio();
  void research().catch(err=>console.warn("[Study] error",err instanceof Error ? err.message.slice(0,180) : "failed"));
  await runWorkerLoop();
}

main().catch((error) => {
  console.error("[worker] fatal startup error:", error instanceof Error ? error.message : error);
  process.exit(1);
});
