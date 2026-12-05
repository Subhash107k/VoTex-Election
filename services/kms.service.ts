import crypto from "crypto";

export interface KmsWrapResult {
  keyVersion: string;
  wrappedDek: string;
}

export interface KeyManagementProvider {
  readonly providerName: string;
  isProductionSafe(): boolean;
  getActiveKeyVersion(): string;
  wrapDek(dek: Buffer, context: Record<string, string>): Promise<KmsWrapResult>;
  unwrapDek(
    wrappedDek: string,
    keyVersion: string,
    context: Record<string, string>,
  ): Promise<Buffer>;
}

function canonicalizeContext(context: Record<string, string>): Buffer {
  const entries = Object.keys(context)
    .sort()
    .map((k) => `${k}=${context[k]}`);
  return Buffer.from(entries.join("|"), "utf8");
}

function deriveKekFromSecret(secret: string, keyVersion: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.from(`votex-kms-kek-salt:${keyVersion}`, "utf8"),
      Buffer.from("votex-biometric-dek-wrapping-v1", "utf8"),
      32,
    ),
  );
}

/**
 * Local development / CI KMS provider.
 * Refuses to run in NODE_ENV=production unless ALLOW_LOCAL_KMS_IN_PROD=true is explicitly set.
 * Supports multi-version key rings via BIOMETRIC_KMS_KEYRING_JSON for testing & staging key rotation.
 */
export class LocalEnvKmsProvider implements KeyManagementProvider {
  readonly providerName = "local-env-kms";
  private activeKeyVersion: string;
  private keyring: Map<string, string>;

  constructor(options?: {
    activeKeyVersion?: string;
    keyring?: Record<string, string>;
  }) {
    const isProd = process.env.NODE_ENV === "production";
    if (isProd && process.env.ALLOW_LOCAL_KMS_IN_PROD !== "true") {
      throw new Error(
        "LocalEnvKmsProvider is disabled in production. Configure an external KMS/HSM provider (BIOMETRIC_KMS_ENDPOINT).",
      );
    }

    this.keyring = new Map<string, string>();
    if (options?.keyring) {
      for (const [ver, secret] of Object.entries(options.keyring)) {
        if (secret && secret.length >= 32) this.keyring.set(ver, secret);
      }
    } else {
      const jsonRing = process.env.BIOMETRIC_KMS_KEYRING_JSON?.trim();
      if (jsonRing) {
        const parsed = JSON.parse(jsonRing) as Record<string, string>;
        for (const [ver, secret] of Object.entries(parsed)) {
          if (typeof secret === "string" && secret.length >= 32) {
            this.keyring.set(ver, secret);
          }
        }
      }
      const primarySecret =
        process.env.BIOMETRIC_KMS_LOCAL_MASTER_KEY?.trim() ||
        process.env.BIOMETRIC_ENCRYPTION_SECRET?.trim() ||
        (isProd
          ? ""
          : "dev-only-biometric-kms-master-key-change-before-production-0001");
      const activeVer =
        options?.activeKeyVersion ||
        process.env.BIOMETRIC_KMS_ACTIVE_KEY_VERSION?.trim() ||
        "kek-v1";
      if (primarySecret.length < 32) {
        throw new Error(
          "BIOMETRIC_KMS_LOCAL_MASTER_KEY must be at least 32 characters.",
        );
      }
      if (!this.keyring.has(activeVer)) {
        this.keyring.set(activeVer, primarySecret);
      }
    }

    this.activeKeyVersion =
      options?.activeKeyVersion ||
      process.env.BIOMETRIC_KMS_ACTIVE_KEY_VERSION?.trim() ||
      Array.from(this.keyring.keys())[0] ||
      "kek-v1";

    if (!this.keyring.has(this.activeKeyVersion)) {
      throw new Error(
        `Active KMS key version "${this.activeKeyVersion}" is not present in keyring.`,
      );
    }
  }

  isProductionSafe(): boolean {
    return false;
  }

  getActiveKeyVersion(): string {
    return this.activeKeyVersion;
  }

  async wrapDek(
    dek: Buffer,
    context: Record<string, string>,
  ): Promise<KmsWrapResult> {
    if (dek.length !== 32) {
      throw new Error("DEK must be exactly 32 bytes (256 bits).");
    }
    const secret = this.keyring.get(this.activeKeyVersion);
    if (!secret) {
      throw new Error(`KMS key version "${this.activeKeyVersion}" unavailable.`);
    }
    const kek = deriveKekFromSecret(secret, this.activeKeyVersion);
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
      cipher.setAAD(canonicalizeContext({ ...context, keyVersion: this.activeKeyVersion }));
      const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
      const authTag = cipher.getAuthTag();
      const wrappedDek = `v1:${iv.toString("base64")}:${authTag.toString("base64")}:${ciphertext.toString("base64")}`;
      return { keyVersion: this.activeKeyVersion, wrappedDek };
    } finally {
      kek.fill(0);
    }
  }

  async unwrapDek(
    wrappedDek: string,
    keyVersion: string,
    context: Record<string, string>,
  ): Promise<Buffer> {
    const secret = this.keyring.get(keyVersion);
    if (!secret) {
      throw new Error(`KMS key version "${keyVersion}" is retired or unavailable.`);
    }
    const parts = wrappedDek.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") {
      throw new Error("Malformed wrapped DEK format.");
    }
    const iv = Buffer.from(parts[1], "base64");
    const authTag = Buffer.from(parts[2], "base64");
    const ciphertext = Buffer.from(parts[3], "base64");
    const kek = deriveKekFromSecret(secret, keyVersion);
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", kek, iv);
      decipher.setAAD(canonicalizeContext({ ...context, keyVersion }));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } finally {
      kek.fill(0);
    }
  }
}

/**
 * External KMS / HSM / Vault Transit HTTP Provider for production deployments.
 * Keeps KEKs strictly outside application memory; wraps/unwraps 32-byte DEKs over TLS.
 */
export class ExternalHttpKmsProvider implements KeyManagementProvider {
  readonly providerName = "external-http-kms";
  private endpoint: string;
  private authToken: string;
  private activeKeyVersion: string;

  constructor(options: {
    endpoint: string;
    authToken: string;
    activeKeyVersion: string;
  }) {
    if (!options.endpoint.startsWith("https://")) {
      throw new Error("BIOMETRIC_KMS_ENDPOINT must use HTTPS.");
    }
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.activeKeyVersion = options.activeKeyVersion;
  }

  isProductionSafe(): boolean {
    return true;
  }

  getActiveKeyVersion(): string {
    return this.activeKeyVersion;
  }

  async wrapDek(
    dek: Buffer,
    context: Record<string, string>,
  ): Promise<KmsWrapResult> {
    const res = await fetch(`${this.endpoint}/wrap`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        keyVersion: this.activeKeyVersion,
        plaintextB64: dek.toString("base64"),
        context,
      }),
    });
    if (!res.ok) {
      throw new Error(`External KMS wrap failed with status ${res.status}.`);
    }
    const data = (await res.json()) as { keyVersion?: string; wrappedDek?: string };
    if (!data.wrappedDek) {
      throw new Error("External KMS wrap response missing wrappedDek.");
    }
    return {
      keyVersion: data.keyVersion || this.activeKeyVersion,
      wrappedDek: data.wrappedDek,
    };
  }

  async unwrapDek(
    wrappedDek: string,
    keyVersion: string,
    context: Record<string, string>,
  ): Promise<Buffer> {
    const res = await fetch(`${this.endpoint}/unwrap`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ keyVersion, wrappedDek, context }),
    });
    if (!res.ok) {
      throw new Error(`External KMS unwrap failed with status ${res.status}.`);
    }
    const data = (await res.json()) as { plaintextB64?: string };
    if (!data.plaintextB64) {
      throw new Error("External KMS unwrap response missing plaintextB64.");
    }
    return Buffer.from(data.plaintextB64, "base64");
  }
}

let activeProvider: KeyManagementProvider | null = null;

export function getKmsProvider(): KeyManagementProvider {
  if (activeProvider) return activeProvider;
  const endpoint = process.env.BIOMETRIC_KMS_ENDPOINT?.trim();
  const token = process.env.BIOMETRIC_KMS_AUTH_TOKEN?.trim();
  const keyVersion =
    process.env.BIOMETRIC_KMS_ACTIVE_KEY_VERSION?.trim() || "kek-v1";
  if (endpoint && token) {
    activeProvider = new ExternalHttpKmsProvider({
      endpoint,
      authToken: token,
      activeKeyVersion: keyVersion,
    });
    return activeProvider;
  }
  activeProvider = new LocalEnvKmsProvider();
  return activeProvider;
}

export function setKmsProvider(provider: KeyManagementProvider | null): void {
  activeProvider = provider;
}
