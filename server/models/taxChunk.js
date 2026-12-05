import mongoose from "mongoose";

const TaxChunkSchema = new mongoose.Schema(
  {
    chunkId: { type: String, required: true, unique: true, index: true },
    docType: {
      type: String,
      enum: [
        "ACT_2025",
        "RULES_2026",
        "SMALL_SAVINGS_SCHEME",
        "SMALL_SAVINGS_AMENDMENT",
        "SMALL_SAVINGS_TABLE",
        "form",
        "PFRDA_REGULATION",
        "PFRDA_SCHEDULE",
        "PFRDA_FOOTNOTE",
        "NPS_FAQ",
      ],
      required: true,
      index: true,
    },
    sourceFile: { type: String, default: null },
    sourceHash: { type: String, default: null },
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

    // Governance, Authority & Recommendation Filter Fields
    authority_rank: { type: Number, default: 2, index: true },
    status: {
      type: String,
      enum: ["current", "superseded", "draft"],
      default: "current",
      index: true,
    },
    superseded: { type: Boolean, default: false, index: true },
    volatile: { type: Boolean, default: false, index: true },
    contains_rate: { type: Boolean, default: false, index: true },
    retrieval_tier: {
      type: String,
      enum: ["A", "B", "C", "EXCLUDE"],
      default: "A",
      index: true,
    },
    amends: { type: String, default: null, index: true },
    law: { type: String, default: "2025_2026_ECOSYSTEM", index: true },
    structured_data: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

// Compound index for fast governance + authority sorting during RAG & Recommendations
TaxChunkSchema.index({ retrieval_tier: 1, superseded: 1, volatile: 1, authority_rank: 1 });

export default mongoose.models.TaxChunk || mongoose.model("TaxChunk", TaxChunkSchema);