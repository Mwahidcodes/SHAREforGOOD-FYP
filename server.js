require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { Blob } = require("buffer");
const createStripeSession = require("./api/create-stripe-session");

const app = express();
const PORT = process.env.SERVER_PORT || 5001;

app.use(cors());

// Thora zyada limit rakhi hai taake base64 image ki wajah se request fail na ho.
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

// JSON/body size errors ko proper message me return karega.
app.use((err, req, res, next) => {
  if (err?.type === "entity.too.large") {
    return res.status(413).json({
      safe: false,
      reason: "Image is too large. Please upload a smaller JPG or PNG image.",
    });
  }

  if (err) {
    console.error("Request body error:", err);
    return res.status(400).json({
      safe: false,
      reason: "Invalid request body.",
    });
  }

  next();
});

app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

console.log("Sightengine env check:", {
  userLoaded: Boolean(process.env.SIGHTENGINE_USER),
  secretLoaded: Boolean(process.env.SIGHTENGINE_SECRET),
  userLength: process.env.SIGHTENGINE_USER?.length || 0,
  secretLength: process.env.SIGHTENGINE_SECRET?.length || 0,
});

const normalizeScore = (value) => {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return 0;
  }

  return number > 1 ? number / 100 : number;
};

const maxScore = (...values) => {
  return Math.max(0, ...values.map(normalizeScore));
};

const parseBase64Image = (imageBase64) => {
  const match = String(imageBase64).match(
    /^data:(image\/(?:png|jpeg|jpg));base64,(.+)$/i
  );

  if (!match) {
    return null;
  }

  const mimeType =
    match[1].toLowerCase() === "image/jpg"
      ? "image/jpeg"
      : match[1].toLowerCase();

  const base64Data = match[2];
  const extension = mimeType === "image/png" ? "png" : "jpg";
  const buffer = Buffer.from(base64Data, "base64");

  return {
    mimeType,
    extension,
    buffer,
  };
};

const maxScoreByKeywords = (object, keywords) => {
  let highest = 0;
  const seen = new WeakSet();

  const walk = (node, path = "") => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;

    seen.add(node);

    Object.entries(node).forEach(([key, value]) => {
      const currentPath = `${path}.${key}`.toLowerCase();

      if (typeof value === "number" || typeof value === "string") {
        const matched = keywords.some((keyword) =>
          currentPath.includes(keyword.toLowerCase())
        );

        if (matched) {
          highest = Math.max(highest, normalizeScore(value));
        }

        return;
      }

      if (value && typeof value === "object") {
        walk(value, currentPath);
      }
    });
  };

  walk(object);

  return highest;
};

const getSightengineDecision = (result) => {
  if (!result || result.status !== "success") {
    return {
      safe: false,
      reason:
        result?.error?.message ||
        result?.reason ||
        "Image moderation failed. Donation blocked for safety.",
      scores: null,
    };
  }

  const weaponScore = maxScore(
    result.weapon?.prob,
    result.weapon?.classes?.firearm,
    result.weapon?.classes?.knife,
    result.weapon?.classes?.firearm_gesture,
    result.weapon?.classes?.firearm_in_hand,
    result.weapon?.classes?.firearm_aiming,
    result.weapon?.classes?.firearm_threat,
    result.weapon?.classes?.knife_in_hand,
    result.weapon?.classes?.knife_threat,
    maxScoreByKeywords(result, [
      "weapon",
      "firearm",
      "gun",
      "knife",
      "blade",
      "pistol",
      "rifle",
    ])
  );

  const drugScore = maxScore(
    result.recreational_drug?.prob,
    result.recreational_drug?.classes?.cannabis,
    result.recreational_drug?.classes?.cannabis_plant,
    result.recreational_drug?.classes?.cannabis_drug,
    result.recreational_drug?.classes?.recreational_drugs_not_cannabis,
    result.drug?.prob,
    result.drugs?.prob,
    result.medical_drug?.prob,
    result.medical_drugs?.prob,
    maxScoreByKeywords(result, [
      "recreational_drug",
      "recreational_drugs",
      "drug",
      "drugs",
      "cannabis",
      "marijuana",
      "weed",
      "narcotic",
      "narcotics",
      "heroin",
      "cocaine",
      "meth",
    ])
  );

  const syringeScore = maxScore(
    result.medical?.classes?.syringe,
    result.medical?.classes?.syringes,
    result.medical?.classes?.needle,
    result.medical?.classes?.needles,
    result.medical?.classes?.paraphernalia,
    maxScoreByKeywords(result, [
      "syringe",
      "syringes",
      "needle",
      "needles",
      "inject",
      "injection",
      "paraphernalia",
    ])
  );

  const pillsScore = maxScore(
    result.medical?.classes?.pills,
    result.medical?.classes?.pill,
    result.medical?.classes?.capsules,
    result.medical?.classes?.capsule,
    maxScoreByKeywords(result, [
      "pill",
      "pills",
      "capsule",
      "capsules",
      "medicine",
      "medicines",
      "medical",
    ])
  );

  const medicalScore = maxScore(
    result.medical?.prob,
    result.medical_drug?.prob,
    result.medical_drugs?.prob,
    syringeScore,
    pillsScore
  );

  const scores = {
    weaponScore,
    drugScore,
    medicalScore,
    syringeScore,
    pillsScore,
  };

  console.log("Moderation scores:", scores);

  const BLOCK_WEAPON_THRESHOLD = 0.3;
  const BLOCK_DRUG_THRESHOLD = 0.3;

  // Medicines, syringes, needles, pills donation product ke taur par restricted hain,
  // isliye threshold strict rakha hai.
  const BLOCK_MEDICAL_THRESHOLD = 0.25;
  const BLOCK_SYRINGE_THRESHOLD = 0.15;
  const BLOCK_PILLS_THRESHOLD = 0.25;

  if (weaponScore >= BLOCK_WEAPON_THRESHOLD) {
    return {
      safe: false,
      reason: "Illegal Product Detected!",
      scores,
    };
  }

  if (drugScore >= BLOCK_DRUG_THRESHOLD) {
    return {
      safe: false,
      reason: "Illegal Product Detected!",
      scores,
    };
  }

  if (
    medicalScore >= BLOCK_MEDICAL_THRESHOLD ||
    syringeScore >= BLOCK_SYRINGE_THRESHOLD ||
    pillsScore >= BLOCK_PILLS_THRESHOLD
  ) {
    return {
      safe: false,
      reason: "Illegal Product Detected!",
      scores,
    };
  }

  return {
    safe: true,
    reason: "Image approved.",
    scores,
  };
};

app.post("/api/create-stripe-session", (req, res) => {
  createStripeSession(req, res);
});

app.post("/api/verify-product", async (req, res) => {
  try {
    const { imageBase64 } = req.body;

    if (!imageBase64) {
      return res.status(400).json({
        safe: false,
        reason: "No image provided.",
      });
    }

    if (!process.env.SIGHTENGINE_USER || !process.env.SIGHTENGINE_SECRET) {
      console.error("Sightengine keys missing in .env");

      return res.status(500).json({
        safe: false,
        reason: "Moderation API keys missing. Donation blocked for safety.",
      });
    }

    const parsedImage = parseBase64Image(imageBase64);

    if (!parsedImage || !parsedImage.buffer || parsedImage.buffer.length === 0) {
      return res.status(400).json({
        safe: false,
        reason: "Invalid image format. Only JPG and PNG are allowed.",
      });
    }

    const maxSizeInMB = 10;
    const maxSizeInBytes = maxSizeInMB * 1024 * 1024;

    if (parsedImage.buffer.length > maxSizeInBytes) {
      return res.status(400).json({
        safe: false,
        reason: `Image size must be less than ${maxSizeInMB}MB.`,
      });
    }

    const formData = new FormData();

    formData.append(
      "media",
      new Blob([parsedImage.buffer], { type: parsedImage.mimeType }),
      `product.${parsedImage.extension}`
    );

    formData.append("models", "weapon,recreational_drug,medical");
    formData.append("api_user", process.env.SIGHTENGINE_USER);
    formData.append("api_secret", process.env.SIGHTENGINE_SECRET);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    let sightengineResponse;
    let sightengineText;
    let sightengineResult;

    try {
      sightengineResponse = await fetch("https://api.sightengine.com/1.0/check.json", {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });

      sightengineText = await sightengineResponse.text();

      try {
        sightengineResult = JSON.parse(sightengineText);
      } catch {
        console.error("Sightengine non-JSON response:", sightengineText);

        return res.status(502).json({
          safe: false,
          reason: "Invalid response from moderation service. Donation blocked for safety.",
        });
      }
    } finally {
      clearTimeout(timeout);
    }

    console.log("Sightengine raw result:", JSON.stringify(sightengineResult, null, 2));

    if (!sightengineResponse.ok) {
      return res.status(502).json({
        safe: false,
        reason:
          sightengineResult?.error?.message ||
          "Sightengine moderation failed. Donation blocked for safety.",
      });
    }

    const decision = getSightengineDecision(sightengineResult);

    console.log("Final moderation decision:", decision);

    return res.status(200).json({
      safe: decision.safe,
      reason: decision.reason,
      scores: decision.scores,
    });
  } catch (error) {
    console.error("Verify product error:", error);

    const reason =
      error?.name === "AbortError"
        ? "Moderation service timed out. Donation blocked for safety."
        : error?.message
        ? `Moderation service error: ${error.message}`
        : "Moderation service unreachable. Donation blocked for safety.";

    return res.status(500).json({
      safe: false,
      reason,
    });
  }
});

app.get("/", (req, res) => {
  res.send("Share For Good Backend Server (Stripe Active)");
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});