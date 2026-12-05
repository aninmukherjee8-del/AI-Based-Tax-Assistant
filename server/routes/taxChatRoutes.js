import express from "express";
import { askTaxAssistant } from "../controllers/chatController.js";
import TaxChunk from "../models/taxChunk.js";

const router = express.Router();

router.post("/ask", askTaxAssistant);

router.get("/chunk/:chunkId", async (req, res) => {
  try {
    const chunk = await TaxChunk.findOne(
      { chunkId: req.params.chunkId },
      { embedding: 0 }
    ).lean();

    if (!chunk) {
      return res.status(404).json({ error: "Referenced chunk not found." });
    }
    res.json(chunk);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch statutory chunk." });
  }
});

export default router;