import { stdin, stdout } from "node:process";
// src/guard/main.ts
for await (const _chunk of stdin);
stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
export {};
