import mongoose from "mongoose";

const TaxChunkSchema = new mongoose.Schema(
  {
    chunkId: { type: String, required: true, unique: true, index: true },
    docType: { type: String, enum: ["ACT_2025", "RULES_2026"], required: true, index: true },
    chapter: { type: String, default: null, index: true },
    section: { type: String, default: null, index: true },
    rule: { type: String, default: null, index: true },
    clause: { type: String, default: null },
    definedTerm: { type: String, default: null },
    title: { type: String, required: true },
    refs: { type: [String], default: [] },
    text: { type: String, required: true },
    embedText: { type: String, required: true },
    embedding: { type: [Number], required: true },
  },
  { timestamps: true }
);

export default mongoose.models.TaxChunk || mongoose.model("TaxChunk", TaxChunkSchema);