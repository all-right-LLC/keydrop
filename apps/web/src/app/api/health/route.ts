import { getCloudflareContext } from "@opennextjs/cloudflare";
import { KEYDROP_VERSION } from "@/config/version";

// 給外部網站監控用：確認 Worker 和 D1 都能回應。不需登入，也不回傳任何設定或錯誤細節。
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { env } = await getCloudflareContext({ async: true });
    await env.DB.prepare("SELECT 1").first();
    return Response.json({ ok: true, version: KEYDROP_VERSION }, { headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  }
}
