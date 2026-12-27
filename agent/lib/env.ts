import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

// Also used when validation is skipped, because the schema default is skipped with it.
export const FREELLM_DEFAULT_BASE_URL = "https://llm.lucasarango.space/v1";

export const env = createEnv({
  server: {
    CONTEXT7_API_KEY: z.string().min(1).optional(),
    FREELLM_API_BASE_URL: z.url().default(FREELLM_DEFAULT_BASE_URL),
    FREELLM_API_KEY: z.string().min(1),
    FREELLM_MODEL: z.string().min(1).default("auto"),
    GITHUB_APP_ID: z.string().min(1),
    GITHUB_WEBHOOK_SECRET: z.string().min(1),
    GITHUB_APP_PRIVATE_KEY: z
      .string()
      .min(1)
      .transform((key) => key.replaceAll(String.raw`\n`, "\n")),
    SANDBOX_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    SENTRY_DSN: z.url().optional(),
  },
  runtimeEnv: process.env,
  // `eve build` evaluates agent modules; set this to build without App credentials.
  skipValidation: Boolean(process.env.SKIP_ENV_VALIDATION),
  emptyStringAsUndefined: true,
});
