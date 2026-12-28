import { existsSync, readFileSync } from "node:fs";

// Load a local .env into process.env WITHOUT overriding variables already set in
// the ambient environment (so `PORT=x npm start` still wins). Imported first in
// server.ts so vars are set before other modules read them. Zero dependency.
try {
  if (existsSync(".env")) {
    for (const line of readFileSync(".env", "utf8").split("\n")) {
      if (/^\s*(#|$)/.test(line)) continue;
      const match = line.match(/^\s*([\w.]+)\s*=\s*(.*)$/);
      if (!match) continue;
      const key = match[1];
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      // Treat an empty value (e.g. `SOLANA_RPC_WS=`) as unset, so code using
      // `?? default` still gets its default.
      if (value !== "" && process.env[key] === undefined) process.env[key] = value;
    }
  }
} catch {
  // No .env or unreadable: rely on the ambient environment.
}
