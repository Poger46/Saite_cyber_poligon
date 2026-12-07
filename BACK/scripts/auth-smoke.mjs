const base = process.env.BASE_URL || "http://127.0.0.1:8080"; const operatorToken = process.env.OPERATOR_TOKEN;
if (!operatorToken) throw new Error("OPERATOR_TOKEN is required");
async function request(path, { method = "GET", body, operator = false, token, expected } = {}) { const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(operator ? { "x-operator-token": operatorToken } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); const data = await response.json().catch(() => ({})); if (expected && response.status === expected) return data; if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`); return data; }
const suffix = Date.now().toString().slice(-8); const oldUsername = `auth_smoke_${suffix}`; const operatorUsername = `auth_reset_${suffix}`; const oldPassword = `OldPass-${suffix}!`; const recoveredPassword = `Recovered-${suffix}!`; const finalPassword = `FinalPass-${suffix}!`;
const registration = await request("/api/v1/auth/register", { method: "POST", body: { username: oldUsername, displayName: `AuthSmoke-${suffix}`, password: oldPassword, clientPlatform: "auth-smoke" } });
if (!registration.recoveryCode) throw new Error("Recovery code was not issued");
const recovered = await request("/api/v1/auth/password/reset", { method: "POST", body: { username: oldUsername, recoveryCode: registration.recoveryCode, newPassword: recoveredPassword } });
if (!recovered.recoveryCode || recovered.recoveryCode === registration.recoveryCode) throw new Error("Recovery code was not rotated");
await request("/api/v1/auth/login", { method: "POST", expected: 401, body: { username: oldUsername, password: oldPassword } });
const login = await request("/api/v1/auth/login", { method: "POST", body: { username: oldUsername, password: recoveredPassword, clientPlatform: "auth-recovered" } });
await request("/api/v1/auth/password/reset", { method: "POST", expected: 401, body: { username: oldUsername, recoveryCode: registration.recoveryCode, newPassword: finalPassword } });
const rotated = await request("/api/v1/auth/password/recovery-code", { method: "POST", token: login.accessToken, body: {} });
await request("/api/v1/auth/password/reset", { method: "POST", body: { username: oldUsername, recoveryCode: rotated.recoveryCode, newPassword: finalPassword } });
await request(`/api/v1/operator/players/${registration.player.id}/credentials`, { method: "PATCH", operator: true, body: { username: operatorUsername, password: oldPassword } });
const finalLogin = await request("/api/v1/auth/login", { method: "POST", body: { username: operatorUsername, password: oldPassword, clientPlatform: "auth-operator-reset" } });
if (!finalLogin.recoveryCode) throw new Error("Existing account did not receive a new recovery code after operator reset");
await request("/api/v1/auth/pair", { method: "POST", expected: 410, body: { code: "12345678" } });
console.log("AUTH SMOKE OK", { playerId: registration.player.id, selfRecovery: true, recoveryRotation: true, sessionRevocation: true, operatorReset: true, rutokenPairingDisabled: true });
