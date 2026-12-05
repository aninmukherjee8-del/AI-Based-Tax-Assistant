import Recommendation from "../models/Recommendation.js";
import TaxProfile from "../models/taxProfile.js";
import { generateRecommendations } from "../services/recommendationService.js";

export const getRecommendations = async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === "true";
    let recommendation = forceRefresh ? null : await Recommendation.findOne({ user: req.user.id });

    if (!recommendation) {
      const profile = await TaxProfile.findOne({
        user: req.user.id,
        financialYear: "2026-27",
      });
      if (!profile) {
        return res.status(404).json({ success: false, message: "Tax profile not found" });
      }
      recommendation = await generateRecommendations(profile.toObject());
    }

    return res.status(200).json({ success: true, recommendation });
  } catch (err) {
    console.error("getRecommendations error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch recommendations" });
  }
};

export const rerunRecommendations = async (req, res) => {
  try {
    const profile = await TaxProfile.findOne({
      user: req.user.id,
      financialYear: "2026-27",
    });

    if (!profile) {
      return res.status(404).json({
        success: false,
        message: "Tax profile not found",
      });
    }

    const recommendation = await generateRecommendations(profile.toObject());

    return res.status(200).json({
      success: true,
      recommendation,
    });
  } catch (err) {
    console.error("rerunRecommendations error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to regenerate recommendations",
    });
  }
};