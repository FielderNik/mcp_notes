import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function parseEnvValue(rawValue: string) {
  const value = rawValue.trim();
  const quote = value[0];

  if ((quote === "\"" || quote === "'") && value.at(-1) === quote) {
    return value.slice(1, -1);
  }

  return value;
}

export function loadEnvLocal(importMetaUrl: string) {
  const moduleDirectory = dirname(fileURLToPath(importMetaUrl));
  const envPaths = [resolve(process.cwd(), ".env.local"), resolve(moduleDirectory, "..", ".env.local")];

  for (const envPath of [...new Set(envPaths)]) {
    if (!existsSync(envPath)) {
      continue;
    }

    const content = readFileSync(envPath, "utf8");

    for (const line of content.split(/\r?\n/)) {
      const trimmedLine = line.trim();

      if (!trimmedLine || trimmedLine.startsWith("#")) {
        continue;
      }

      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmedLine);

      if (!match) {
        continue;
      }

      const [, key, rawValue] = match;

      if (process.env[key] === undefined) {
        process.env[key] = parseEnvValue(rawValue);
      }
    }
  }
}
