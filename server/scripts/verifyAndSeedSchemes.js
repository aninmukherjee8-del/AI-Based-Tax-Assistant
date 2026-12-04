import "dotenv/config";
import fs from "fs";
import mongoose from "mongoose";
import { GoogleGenAI } from "@google/genai";
import TaxChunk from "../models/taxChunk.js";
import { runStep1And2 } from "./step1_2_schemes.js";
import { runStep3And4 } from "./step3_4_nps.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function verifyChunks(allChunks) {
  console.log(`\nTotal chunks to verify: ${allChunks.length}`);

  const ids = new Set();
  const badHeaders = [];
  const badHindi = [];
  const overTokens = [];
  const schemeParas = {};

  for (const c of allChunks) {
    if (ids.has(c.chunkId)) throw new Error(`Duplicate chunkId: ${c.chunkId}`);
    ids.add(c.chunkId);

    if (/(THE GAZETTE OF INDIA|Hkkx\s+II|jkti=)/i.test(c.text)) badHeaders.push(c.chunkId);
    if (/[\u0900-\u097F]/.test(c.text)) badHindi.push(c.chunkId);
    if (c.approxTokens > 600) overTokens.push(`${c.chunkId} (${c.approxTokens} tok)`);

    const pm = c.chunkId.match(/^([A-Z0-9]+)_PARA_(\d+)$/);
    if (pm) {
      schemeParas[pm[1]] = schemeParas[pm[1]] || [];
      schemeParas[pm[1]].push(Number(pm[2]));
    }
  }

  console.log("Leftover headers:", badHeaders);
  console.log("Leftover Devanagari:", badHindi);
  console.log("Chunks > 600 tokens:", overTokens);

  for (const [scheme, nums] of Object.entries(schemeParas)) {
    nums.sort((a, b) => a - b);
    const max = nums[nums.length - 1];
    const missing = [];
    for (let i = 1; i <= max; i++) if (!nums.includes(i)) missing.push(i);
    console.log(`${scheme}: paras 1..${max} | missing=${missing.length ? missing.join(",") : "NONE"}`);
  }

  // 10% spot-check sample
  const sampleCount = Math.max(1, Math.floor(allChunks.length * 0.1));
  console.log(`\n--- 10% SPOT CHECK (${sampleCount} chunks) ---`);
  for (let i = 0; i < sampleCount; i++) {
    const pick = allChunks[Math.floor(Math.random() * allChunks.length)];
    console.log(`• ${pick.chunkId} [tier=${pick.retrieval_tier}, status=${pick.status}, tok=${pick.approxTokens}]`);
    console.log(`  ${pick.text.slice(0, 140).replace(/\n/g, " ")}...`);
  }
}

async function main() {
  await runStep1And2();
  await runStep3And4();

  const part1 = JSON.parse(fs.readFileSync("./output/step1_2_schemes.json", "utf-8"));
  const part2 = JSON.parse(fs.readFileSync("./output/step3_4_nps.json", "utf-8"));
  const allChunks = [...part1, ...part2];

  verifyChunks(allChunks);

  // Optional full or filtered inspection in terminal:
  // node scripts/verifyAndSeedSchemes.js --inspect
  // node scripts/verifyAndSeedSchemes.js --inspect PFRDA_SCHED
  const inspectIdx = process.argv.indexOf("--inspect");
  if (inspectIdx !== -1) {
    const filterTerm = (process.argv[inspectIdx + 1] || "").toLowerCase();
    const matches =
      filterTerm && !filterTerm.startsWith("--")
        ? allChunks.filter((c) => c.chunkId.toLowerCase().includes(filterTerm))
        : allChunks;

    console.log(`\n=== FULL CHUNK INSPECTION (${matches.length} chunks) ===`);
    for (const c of matches) {
      console.log(`\n--------------------------------------------------`);
      console.log(
        `ID: ${c.chunkId} | Type: ${c.docType} | Tier: ${c.retrieval_tier} | Status: ${c.status} | Rank: ${c.authority_rank} | Tokens: ${c.approxTokens}`
      );
      if (c.amends) console.log(`Amends: ${c.amends}`);
      if (c.note) console.log(`Note: ${c.note}`);
      console.log(c.text);
    }
  }

  // Only embeds and uploads when --upload is explicitly passed
  if (!process.argv.includes("--upload")) {
    console.log(
      "\nDry run complete. Inspect ./output/step1_2_schemes.json and ./output/step3_4_nps.json, then run `node scripts/verifyAndSeedSchemes.js --upload`."
    );
    return;
  }

  await mongoose.connect(process.env.MONGO_URI);
  console.log("MongoDB connected. Embedding & upserting...");

  for (const chunk of allChunks) {
    const embedRes = await ai.models.embedContent({
      model: "gemini-embedding-001",
      contents: chunk.text,
    });
    const embedding = embedRes.embeddings[0].values;

    await TaxChunk.updateOne(
      { chunkId: chunk.chunkId },
      { $set: { ...chunk, embedding } },
      { upsert: true }
    );
    console.log(`Upserted ${chunk.chunkId}`);
    await sleep(750);
  }

  await mongoose.disconnect();
  console.log("All scheme & NPS chunks seeded successfully.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});