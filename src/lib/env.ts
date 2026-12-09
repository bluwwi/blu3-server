import * as dotenv from "dotenv";
import { existsSync } from "node:fs";

dotenv.config();

if (existsSync(".env.private")) {
  dotenv.config({ path: ".env.private", override: true });
}

const requiredEnv = ["DATABASE_URL", "BETTER_AUTH_URL", "BETTER_AUTH_SECRET"] as const;
const missingEnv = requiredEnv.filter((key) => !process.env[key]);

if (missingEnv.length > 0) {
  const message = `[env] Missing required environment variables: ${missingEnv.join(", ")}`;
  if (process.env.NODE_ENV === "production") throw new Error(message);
  console.warn(message);
}
