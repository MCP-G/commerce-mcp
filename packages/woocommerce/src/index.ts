import { createWorker, type AuthEnv } from "@commerce-mcp/shared";
import { createServer, type Env } from "./server.js";

export default createWorker<Env & AuthEnv>({ name: "woocommerce-mcp", createServer });
