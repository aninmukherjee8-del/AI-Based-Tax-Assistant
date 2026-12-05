import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  getRecommendations,
  rerunRecommendations,
} from "../controllers/recommendationController.js";

const router = express.Router();

router.get("/", protect, getRecommendations);
router.post("/", protect, rerunRecommendations);
router.post("/generate", protect, rerunRecommendations);

export default router;