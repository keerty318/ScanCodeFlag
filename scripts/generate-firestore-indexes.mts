#!/usr/bin/env node
/**
 * Regenerates firebase/firestore.indexes.json from domain/data/query-shapes.ts.
 * Run after adding or changing a query shape:  npm run indexes:generate
 */
import { writeFileSync } from "node:fs";
import { buildIndexConfig } from "../domain/data/query-shapes.ts";

const config = buildIndexConfig();
writeFileSync("firebase/firestore.indexes.json", `${JSON.stringify(config, null, 2)}\n`);
console.log(`Wrote ${config.indexes.length} composite indexes and ${config.fieldOverrides.length} field overrides.`);
