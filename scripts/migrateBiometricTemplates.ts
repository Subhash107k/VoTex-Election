import crypto from "crypto";
import dotenv from "dotenv";
import { Database } from "../src/db/dbService.js";
import {
  BiometricVaultService,
  DEFAULT_LEGACY_MODEL_ID,
  DEFAULT_LEGACY_MODEL_VERSION,
} from "../services/biometricVault.service.js";

dotenv.config();

const SCRUB_LEGACY = process.argv.includes("--scrub-legacy");

function digestVector(vec: number[]): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(vec))
    .digest("hex");
}

async function runMigration() {
  await Database.initialize();
  const users = await Database.getUsersAsync();

  let migrated = 0;
  let alreadyEncrypted = 0;
  let skippedNoTemplate = 0;
  let failed = 0;

  for (const user of users) {
    const existingEnvelope = await Database.getBiometricTemplateByUserId(user.id);
    if (existingEnvelope) {
      alreadyEncrypted++;
      if (SCRUB_LEGACY) {
        await Database.updateUser(user.id, {
          faceTemplate: [],
          faceEmbedding: [],
        } as any);
      }
      continue;
    }

    const legacy = (user as any).faceEmbedding || user.faceTemplate;
    if (!Array.isArray(legacy) || legacy.length !== 128) {
      skippedNoTemplate++;
      continue;
    }

    try {
      const sourceHash = digestVector(legacy.map(Number));
      const envelope = await BiometricVaultService.storeEnrolledTemplate({
        userId: user.id,
        vector: legacy.map(Number),
        modelId: DEFAULT_LEGACY_MODEL_ID,
        modelVersion: DEFAULT_LEGACY_MODEL_VERSION,
        metric: "euclidean_l2",
      });

      const roundTrip = await BiometricVaultService.decryptTemplate(
        envelope,
        user.id,
      );
      if (digestVector(roundTrip.vector) !== sourceHash) {
        throw new Error("Round-trip verification digest mismatch.");
      }

      if (SCRUB_LEGACY) {
        await Database.updateUser(user.id, {
          faceTemplate: [],
          faceEmbedding: [],
        } as any);
      }
      migrated++;
    } catch (err: any) {
      failed++;
      console.error(`Failed migrating biometric template for user ${user.id}: ${err.message}`);
    }
  }

  console.log(
    JSON.stringify(
      {
        action: "biometric_template_migration",
        scrubLegacy: SCRUB_LEGACY,
        totalUsers: users.length,
        migrated,
        alreadyEncrypted,
        skippedNoTemplate,
        failed,
      },
      null,
      2,
    ),
  );

  await Database.disconnect();
  if (failed > 0) process.exit(1);
}

runMigration().catch((err) => {
  console.error("Biometric migration aborted:", err);
  process.exit(1);
});
