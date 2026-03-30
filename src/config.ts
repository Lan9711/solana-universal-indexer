import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3000),

  DATABASE_URL: z.string().min(1),
  RPC_URL: z.string().min(1),

  LOG_LEVEL: z.string().default("info"),
  LOG_PRETTY: z
    .string()
    .transform((v) => v.toLowerCase())
    .pipe(z.enum(["true", "false"]))
    .transform((v) => v === "true")
    .default("false" as unknown as boolean),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
    throw new Error(`Invalid environment variables:\n- ${issues.join("\n- ")}`);
  }
  return parsed.data;
}

