export function evaluateHealth(env: Record<string, string | undefined>) {
  const emailReady = Boolean(env.NOTIFICATION_WORKER_SECRET && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
  return { ready: emailReady, emailReady };
}
