import fs from "fs/promises";
import path from "path";
import mongoose from "mongoose";
import { GoogleGenAI } from "@google/genai";
import TaxChunk from "../models/taxChunk.js";

const OUTPUT_DIR = "./output";
const EMBED_MODEL = "gemini-embedding-001";

// Conservative settings: max ~45-50 items/min (well below 100 RPM & 30K TPM)
const MAX_ITEMS_PER_BATCH = 5;
const MAX_TOKENS_PER_BATCH = 3000;
const DELAY_BETWEEN_BATCHES_MS = 6500; // 5 items every 6.5s ≈ 46 items/min
const SKIP_EXISTING = true;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const estimateTokens = (text) => Math.ceil(text.trim().split(/\s+/).length * 1.35);

function buildTokenSafeBatches(chunks) {
  const batches = [];
  let currentBatch = [];
  let currentTokens = 0;

  for (const chunk of chunks) {
    const text = chunk.embedText || chunk.text;
    const tokens = estimateTokens(text);

    if (
      currentBatch.length > 0 &&
      (currentTokens + tokens > MAX_TOKENS_PER_BATCH ||
        currentBatch.length >= MAX_ITEMS_PER_BATCH)
    ) {
      batches.push({ items: currentBatch, tokens: currentTokens });
      currentBatch = [];
      currentTokens = 0;
    }

    currentBatch.push(chunk);
    currentTokens += tokens;
  }

  if (currentBatch.length > 0) {
    batches.push({ items: currentBatch, tokens: currentTokens });
  }

  return batches;
}

/**
 * Extracts exact retry delay in ms from Gemini 429 error message/details if present.
 */
function extractRetryDelayMs(err) {
  const msg = String(err?.message || "");
  const secMatch =
    msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i) ||
    msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i);

  if (secMatch) {
    return Math.ceil(Number(secMatch[1]) * 1000) + 5000; // API delay + 5s buffer
  }
  return 65_000; // Default 65s full-minute reset
}

async function embedWithRetry(texts, maxRetries = 5) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await ai.models.embedContent({
        model: EMBED_MODEL,
        contents: texts,
      });

      if (!response?.embeddings || response.embeddings.length !== texts.length) {
        throw new Error("Embedding count mismatch from Gemini API.");
      }

      return response.embeddings.map((item) => item.values);
    } catch (err) {
      const raw = `${err?.status || ""} ${err?.code || ""} ${err?.message || ""}`;
      const isRateLimit = /429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(raw);

      if (isRateLimit && attempt < maxRetries) {
        const waitMs = extractRetryDelayMs(err);
        console.warn(
          `Rate limit hit (attempt ${attempt}/${maxRetries}). Waiting ${(waitMs / 1000).toFixed(0)}s before retrying...`
        );
        await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
}

async function getBatchFiles(filterArg) {
  const entries = await fs.readdir(OUTPUT_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .filter((name) => (!filterArg ? true : name.includes(filterArg)))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((name) => path.join(OUTPUT_DIR, name));
}

async function processFile(filePath) {
  const raw = await fs.readFile(filePath, "utf-8");
  const allChunks = JSON.parse(raw);

  if (!Array.isArray(allChunks) || allChunks.length === 0) {
    console.log(`Skipping ${path.basename(filePath)} (empty JSON).`);
    return 0;
  }

  let chunksToProcess = allChunks;

  if (SKIP_EXISTING) {
    const ids = allChunks.map((c) => c.chunkId);
    const existingDocs = await TaxChunk.find(
      { chunkId: { $in: ids }, embedding: { $exists: true, $ne: [] } },
      { chunkId: 1 }
    ).lean();

    const existingSet = new Set(existingDocs.map((d) => d.chunkId));
    chunksToProcess = allChunks.filter((c) => !existingSet.has(c.chunkId));

    if (existingSet.size > 0) {
      console.log(
        `${path.basename(filePath)}: skipping ${existingSet.size} already-embedded chunks.`
      );
    }
  }

  if (chunksToProcess.length === 0) {
    console.log(`${path.basename(filePath)}: all chunks already uploaded.`);
    return 0;
  }

  const batches = buildTokenSafeBatches(chunksToProcess);
  let upsertedCount = 0;

  for (let i = 0; i < batches.length; i++) {
    const { items, tokens } = batches[i];
    const textsToEmbed = items.map((chunk) => chunk.embedText || chunk.text);
    const vectors = await embedWithRetry(textsToEmbed);

    const bulkOps = items.map((chunk, idx) => {
      const doc = {
        chunkId: chunk.chunkId,
        docType: chunk.docType,
        chapter: chunk.chapter ?? null,
        section: chunk.section ?? null,
        rule: chunk.rule ?? null,
        clause: chunk.clause ?? null,
        definedTerm: chunk.definedTerm ?? null,
        title: chunk.title,
        refs: Array.isArray(chunk.refs) ? chunk.refs : [],
        text: chunk.text,
        embedText: chunk.embedText || chunk.text,
        embedding: vectors[idx],
      };

      return {
        updateOne: {
          filter: { chunkId: doc.chunkId },
          update: { $set: doc },
          upsert: true,
        },
      };
    });

    await TaxChunk.bulkWrite(bulkOps, { ordered: false });
    upsertedCount += bulkOps.length;
    console.log(
      `  [${path.basename(filePath)}] Batch ${i + 1}/${batches.length} saved (${upsertedCount}/${chunksToProcess.length} chunks, ~${tokens} tokens)`
    );

    if (i + 1 < batches.length) {
      await sleep(DELAY_BETWEEN_BATCHES_MS);
    }
  }

  return upsertedCount;
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error("Missing MONGO_URI.");
  if (!process.env.GEMINI_API_KEY) throw new Error("Missing GEMINI_API_KEY.");

  const filterArg = process.argv[2];
  const files = await getBatchFiles(filterArg);

  if (files.length === 0) {
    console.log(`No matching JSON files found in ${OUTPUT_DIR}.`);
    return;
  }

  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to MongoDB. Processing ${files.length} file(s)...`);

  let totalChunks = 0;
  for (const file of files) {
    totalChunks += await processFile(file);
  }

  console.log(`Done. Newly embedded & upserted chunks: ${totalChunks}`);
}

main()
  .catch((err) => {
    console.error("Embed & upload failed:", err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });