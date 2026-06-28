#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadEnvLocal } from "./env.js";
import { createNotesMcpServer } from "./server.js";

loadEnvLocal(import.meta.url);

async function main() {
  const server = createNotesMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
