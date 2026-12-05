import express from "express";

import { protect } from "../middleware/authMiddleware.js";

import {
    generateRecommendations,
    getRecommendations
}
from "../controllers/recommendationController.js";

const router=express.Router();

router.get(

"/",

protect,

getRecommendations

);

router.post(

"/generate",

protect,

generateRecommendations

);

export default router;