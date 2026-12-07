function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export const config = {
  host: process.env.HOST || "0.0.0.0",
  port: Number(process.env.PORT || 8080),
  databaseUrl: required("DATABASE_URL"),
  tokenSecret: required("TOKEN_SECRET"),
  operatorToken: required("OPERATOR_TOKEN"),
  trustProxy: process.env.TRUST_PROXY === "1",
  trustedProxyIps: new Set(String(process.env.TRUSTED_PROXY_IPS || "127.0.0.1,::1").split(",").map((value) => value.trim()).filter(Boolean)),
  accessTtl: Number(process.env.ACCESS_TTL_SECONDS || 28800),
  pairingTtl: Number(process.env.PAIRING_TTL_SECONDS || 120),
};

if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw new Error("Invalid PORT");
if (config.tokenSecret.length < 32 || config.operatorToken.length < 32) throw new Error("Secrets must contain at least 32 characters");
