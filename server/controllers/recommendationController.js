import Recommendation from "../models/Recommendation.js";
import TaxProfile from "../models/taxProfile.js";
import { generateRecommendations as generateRecommendationsForProfile } from "../services/recommendationService.js";

export const getRecommendations = async (req, res) => {
    try {
        const recommendation = await Recommendation.findOne({
            user: req.user.id
        });

        res.status(200).json({
            success: true,
            recommendation
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: "Failed to fetch recommendations"
        });
    }
};

export const generateRecommendations = async (req, res) => {
    try {
        const profile = await TaxProfile.findOne({
            user: req.user.id,
            financialYear: "2026-27"
        });

        if (!profile) {
            return res.status(404).json({
                success: false,
                message: "Tax profile not found"
            });
        }

        const recommendation = await generateRecommendationsForProfile(profile);

        if (!recommendation) {
            return res.status(500).json({
                success: false,
                message: "Failed to generate recommendations"
            });
        }

        return res.status(200).json({
            success: true,
            recommendation
        });
    } catch (err) {
        console.error(err);
        return res.status(500).json({
            success: false,
            message: "Failed to generate recommendations"
        });
    }
};