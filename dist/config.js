"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadConfig = loadConfig;
const zod_1 = require("zod");
const envSchema = zod_1.z.object({
    NODE_ENV: zod_1.z.string().optional(),
    PORT: zod_1.z.coerce.number().int().positive().default(3000),
    DATABASE_URL: zod_1.z.string().min(1),
    RPC_URL: zod_1.z.string().min(1),
    LOG_LEVEL: zod_1.z.string().default("info"),
    LOG_PRETTY: zod_1.z
        .string()
        .transform((v) => v.toLowerCase())
        .pipe(zod_1.z.enum(["true", "false"]))
        .transform((v) => v === "true")
        .default("false"),
});
function loadConfig(env = process.env) {
    const parsed = envSchema.safeParse(env);
    if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
        throw new Error(`Invalid environment variables:\n- ${issues.join("\n- ")}`);
    }
    return parsed.data;
}
//# sourceMappingURL=config.js.map