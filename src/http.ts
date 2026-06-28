#!/usr/bin/env node

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadEnvLocal } from "./env.js";
import { createNotesMcpServer } from "./server.js";

loadEnvLocal(import.meta.url);

const mcpPath = process.env.MCP_HTTP_PATH || "/mcp";
const port = Number(process.env.PORT || process.env.MCP_HTTP_PORT || 8788);
const host = process.env.HOST || process.env.MCP_HTTP_HOST || "0.0.0.0";
const allowedOrigin = process.env.MCP_ALLOWED_ORIGIN || "";
const bearerToken = process.env.MCP_SERVER_TOKEN || "";

if (!bearerToken) {
  console.error("MCP_SERVER_TOKEN is required for HTTP mode.");
  process.exit(1);
}

function createCorsHeaders(req: IncomingMessage) {
  const requestOrigin = req.headers.origin;
  const origin = pickAllowedCorsOrigin(allowedOrigin, requestOrigin);

  return {
    ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Headers": "authorization,content-type,accept,mcp-protocol-version,mcp-session-id",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Expose-Headers": "mcp-session-id",
    Vary: "Origin"
  };
}

function pickAllowedCorsOrigin(configuredOrigin: string, requestOrigin: string | undefined) {
  if (!requestOrigin) {
    return "";
  }

  const allowedOrigins = configuredOrigin
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (allowedOrigins.includes("*") || allowedOrigins.includes(requestOrigin) || isLocalDevOrigin(requestOrigin)) {
    return requestOrigin;
  }

  return "";
}

function isLocalDevOrigin(origin: string) {
  try {
    const url = new URL(origin);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    ...headers
  });
  res.end(JSON.stringify(body));
}

function writeMcpError(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  message: string,
  code = -32000
) {
  writeJson(
    res,
    statusCode,
    {
      jsonrpc: "2.0",
      error: {
        code,
        message
      },
      id: null
    },
    createCorsHeaders(req)
  );
}

function isAuthorized(req: IncomingMessage) {
  return req.headers.authorization === `Bearer ${bearerToken}`;
}

async function readRequestBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) {
    return undefined;
  }

  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown) {
  const server = createNotesMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  try {
    for (const [key, value] of Object.entries(createCorsHeaders(req))) {
      res.setHeader(key, value);
    }

    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } finally {
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
  }
}

const httpServer = createServer(async (req, res) => {
  if (!req.url) {
    writeMcpError(req, res, 400, "Missing request URL.");
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health") {
    writeJson(res, 200, { status: "ok", service: "notes-mcp" }, createCorsHeaders(req));
    return;
  }

  if (url.pathname !== mcpPath) {
    writeMcpError(req, res, 404, "Not found.");
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, createCorsHeaders(req));
    res.end();
    return;
  }

  if (!isAuthorized(req)) {
    writeMcpError(req, res, 401, "Unauthorized.");
    return;
  }

  try {
    if (req.method === "POST") {
      await handleMcpRequest(req, res, await readRequestBody(req));
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      await handleMcpRequest(req, res);
      return;
    }

    writeMcpError(req, res, 405, "Method not allowed.");
  } catch (error) {
    console.error("Error handling MCP request:", error);

    if (!res.headersSent) {
      writeMcpError(req, res, 500, "Internal server error.", -32603);
    }
  }
});

httpServer.listen(port, host, () => {
  console.log(`Notes MCP HTTP server listening on http://${host}:${port}${mcpPath}`);
});

process.on("SIGINT", () => {
  httpServer.close(() => process.exit(0));
});
