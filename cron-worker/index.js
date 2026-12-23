const TARGET_URL = "https://kitsune-va-dashboard.pages.dev/api/cliq";

async function triggerSodPost() {
  const resp = await fetch(TARGET_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "cloudflare-cron" })
  });

  const body = await resp.text();
  console.log(`SOD cron trigger -> HTTP ${resp.status}: ${body}`);

  if (!resp.ok) {
    throw new Error(`SOD cron trigger failed (HTTP ${resp.status}): ${body}`);
  }

  return { status: resp.status, body };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(triggerSodPost());
  },

  async fetch() {
    return new Response("kitsune-cliq-sod-cron is active (Mon–Fri 5:00 AM Asia/Manila).", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
};
