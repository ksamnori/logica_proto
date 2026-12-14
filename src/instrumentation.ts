// src/instrumentation.ts
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { ensureCleanSupabaseServerEnv } = await import(
      "./lib/supabaseEnvSanitizer"
    );
    ensureCleanSupabaseServerEnv();
  }
}
