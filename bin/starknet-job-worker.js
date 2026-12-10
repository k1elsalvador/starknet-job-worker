#!/usr/bin/env node
// node:sqlite is stable enough for this use but still flagged experimental in Node 22: keep logs clean.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning?.message ?? warning).includes("SQLite")) return;
  return emit.call(process, warning, ...rest);
};

const { main } = await import("../core/cli.js");
main().then(
  (code) => {
    if (typeof code === "number") process.exitCode = code;
  },
  (err) => {
    console.error(err?.message ?? err);
    process.exitCode = 1;
  },
);
