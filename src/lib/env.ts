/**
 * 환경변수를 한 곳에서 읽는다. 값이 없어도 빌드가 되도록 lazy getter.
 */
const read = (key: string): string => (process.env[key] ?? "").trim();

export const env = {
  get supabaseUrl() {
    return read("NEXT_PUBLIC_SUPABASE_URL") || "https://yakvluktnfudwmzmpiss.supabase.co";
  },
  get supabaseAnonKey() {
    return read("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  },
  get supabaseServiceKey() {
    return read("SUPABASE_SERVICE_ROLE_KEY");
  },
  get r2AccountId() {
    return read("R2_ACCOUNT_ID");
  },
  get r2AccessKeyId() {
    return read("R2_ACCESS_KEY_ID");
  },
  get r2SecretAccessKey() {
    return read("R2_SECRET_ACCESS_KEY");
  },
  get r2Bucket() {
    return read("R2_BUCKET") || "kaim-audio";
  },
  get audioEngineUrl() {
    return (
      read("AUDIO_ENGINE_URL") ||
      "https://saver308-aileehungi--kaim-audio-engine-engine.us-east.modal.run"
    ).replace(/\/$/, "");
  },
  get audioEngineApiKey() {
    return read("AUDIO_ENGINE_API_KEY");
  },
  get siteUrl() {
    return (read("NEXT_PUBLIC_SITE_URL") || "http://localhost:3000").replace(/\/$/, "");
  },
  get adminEmails() {
    return read("ADMIN_EMAILS")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  },
  get openaiApiKey() {
    return read("OPENAI_API_KEY");
  },
  get anthropicApiKey() {
    return read("ANTHROPIC_API_KEY");
  },
};

export function isSupabaseConfigured(): boolean {
  return Boolean(env.supabaseUrl && env.supabaseAnonKey);
}

export function isR2Configured(): boolean {
  return Boolean(env.r2AccountId && env.r2AccessKeyId && env.r2SecretAccessKey && env.r2Bucket);
}
