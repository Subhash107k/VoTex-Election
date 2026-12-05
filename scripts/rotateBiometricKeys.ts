import dotenv from "dotenv";
import { Database } from "../src/db/dbService.js";
import { BiometricVaultService } from "../services/biometricVault.service.js";
import { getKmsProvider } from "../services/kms.service.js";

dotenv.config();

async function runRotation() {
  await Database.initialize();
  const kms = getKmsProvider();
  const activeKeyVersion = kms.getActiveKeyVersion();
  const summary = await BiometricVaultService.rotateAllTemplates(kms);

  console.log(
    JSON.stringify(
      {
        action: "biometric_key_rotation",
        provider: kms.providerName,
        activeKeyVersion,
        ...summary,
      },
      null,
      2,
    ),
  );

  await Database.disconnect();
  if (summary.failed > 0) process.exit(1);
}

runRotation().catch((err) => {
  console.error("Biometric key rotation aborted:", err);
  process.exit(1);
});
