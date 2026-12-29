import { createWorker } from "@commerce-mcp/shared";
import { createServer, type Env } from "./server.js";

export { ConfirmLedger } from "./ledger.js";

export default createWorker<Env>({ name: "amazon-mcp", createServer });
