import * as dotenv from "dotenv";
import { existsSync } from "node:fs";

dotenv.config();

// `.env` holds local defaults; `.env.private` is the deployment file. When
// both exist we keep local values (no override); when only the private file
// exists (production hosts) it becomes the source of truth.
if (existsSync(".env.private")) {
  dotenv.config({ path: ".env.private", override: !existsSync(".env") });
}

const requiredEnv = ["DATABASE_URL", "BETTER_AUTH_URL", "BETTER_AUTH_SECRET"] as const;
const missingEnv = requiredEnv.filter((key) => !process.env[key]);

if (missingEnv.length > 0) {
  const message = `[env] Missing required environment variables: ${missingEnv.join(", ")}`;
  if (process.env.NODE_ENV === "production") throw new Error(message);
  console.warn(message);
}
