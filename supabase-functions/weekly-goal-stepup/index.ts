import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Mesma régua de degraus que a Gabi pediu: 20 -> 40 -> 60 -> 80 -> 100,
// e fica em 100 depois disso (não sobe mais sozinho).
const LADDER = [20, 40, 60, 80, 100];
function nextTarget(current: number): number {
  for (const t of LADDER) if (t > current) return t;
  return Math.max(current, 100);
}

// Mesmo critério do painel: campanha com "UGC"/"teste"/"test" no nome é
// orçamento de descoberta de criativo (custo, não entra na meta de ROAS).
function isTestCampaignName(name: string): boolean {
  return /ugc|teste|\btest\b/i.test(name || "");
}

function withCors(resp: Response): Response {
  resp.headers.set("Access-Control-Allow-Origin", "*");
  resp.headers.set("Access-Control-Allow-Headers", "authorization, x-client-info, apikey, content-type");
  resp.headers.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  return resp;
}
function json(data: unknown, status = 200): Response {
  return withCors(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));
}

function headers() {
  return { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };
}

async function logRun(status: string, summary: string) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/integration_sync_log`, {
      method: "POST",
      headers: { ...headers(), Prefer: "return=minimal" },
      body: JSON.stringify({ integration: "weekly_goal_stepup", status, summary }),
    });
  } catch (_e) { /* não trava o job por causa do log */ }
}

// Segunda-feira (UTC) da semana que contém `d`.
function mondayOf(d: Date): Date {
  const dt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = dt.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));

  try {
    const now = new Date();
    const thisWeekStart = mondayOf(now);
    const prevWeekStart = new Date(thisWeekStart); prevWeekStart.setUTCDate(prevWeekStart.getUTCDate() - 7);
    const prevWeekStartISO = prevWeekStart.toISOString().slice(0, 10);
    const thisWeekStartISO = thisWeekStart.toISOString().slice(0, 10);
    const prevWeekStartTS = prevWeekStart.toISOString();
    const thisWeekStartTS = thisWeekStart.toISOString();

    const offersResp = await fetch(
      `${SUPABASE_URL}/rest/v1/my_offers?select=id,title,weekly_profit_target&weekly_profit_target=not.is.null`,
      { headers: headers() }
    );
    const offers: { id: string; title: string; weekly_profit_target: number }[] = offersResp.ok ? await offersResp.json() : [];

    const summaryLines: string[] = [];

    for (const o of offers) {
      const targetAtTime = Number(o.weekly_profit_target) || 0;

      // Gasto núcleo/teste da semana passada, por campanha.
      let coreSpent = 0, testSpent = 0;
      const campResp = await fetch(
        `${SUPABASE_URL}/rest/v1/my_offer_campaigns?select=investment,campaign_name,period_start&offer_id=eq.${encodeURIComponent(o.id)}&period_start=gte.${prevWeekStartISO}&period_start=lt.${thisWeekStartISO}`,
        { headers: headers() }
      );
      const campRows: { investment: number; campaign_name: string }[] = campResp.ok ? await campResp.json() : [];
      for (const r of campRows) {
        const inv = Number(r.investment) || 0;
        if (isTestCampaignName(r.campaign_name)) testSpent += inv; else coreSpent += inv;
      }

      // Receita/vendas reais (Hotmart) da semana passada.
      let revenue = 0, sales = 0;
      const salesResp = await fetch(
        `${SUPABASE_URL}/rest/v1/hotmart_sales?select=net_value_eur,approved_date&offer_id=eq.${encodeURIComponent(o.id)}&status=eq.APPROVED&approved_date=gte.${prevWeekStartTS}&approved_date=lt.${thisWeekStartTS}`,
        { headers: headers() }
      );
      const saleRows: { net_value_eur: number }[] = salesResp.ok ? await salesResp.json() : [];
      for (const r of saleRows) { revenue += Number(r.net_value_eur) || 0; sales++; }

      const profit = revenue - coreSpent - testSpent;
      const hit = profit >= targetAtTime;

      await fetch(`${SUPABASE_URL}/rest/v1/offer_weekly_results?on_conflict=offer_id,week_start`, {
        method: "POST",
        headers: { ...headers(), Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          offer_id: o.id, week_start: prevWeekStartISO, revenue, core_spent: coreSpent, test_spent: testSpent,
          profit, sales, target_at_time: targetAtTime, hit,
        }),
      });

      // Checa as 2 semanas completas mais recentes pra essa oferta. Só sobe
      // de degrau se as DUAS baterem a meta E as duas foram avaliadas com o
      // mesmo alvo atual (evita subir de novo se a função rodar 2x na mesma
      // semana, ou subir com base numa meta que já mudou).
      const recentResp = await fetch(
        `${SUPABASE_URL}/rest/v1/offer_weekly_results?select=week_start,hit,target_at_time&offer_id=eq.${encodeURIComponent(o.id)}&order=week_start.desc&limit=2`,
        { headers: headers() }
      );
      const recent: { week_start: string; hit: boolean; target_at_time: number }[] = recentResp.ok ? await recentResp.json() : [];

      let leveledUp = false, newTarget = targetAtTime;
      if (
        recent.length === 2 &&
        recent.every((r) => r.hit === true && Number(r.target_at_time) === targetAtTime)
      ) {
        newTarget = nextTarget(targetAtTime);
        if (newTarget !== targetAtTime) {
          await fetch(`${SUPABASE_URL}/rest/v1/my_offers?id=eq.${encodeURIComponent(o.id)}`, {
            method: "PATCH",
            headers: { ...headers(), Prefer: "return=minimal" },
            body: JSON.stringify({ weekly_profit_target: newTarget }),
          });
          leveledUp = true;
        }
      }

      summaryLines.push(
        `${o.title}: semana ${prevWeekStartISO} lucro ${profit.toFixed(2)} (meta ${targetAtTime}) ${hit ? "✓ bateu" : "✗ não bateu"}` +
        (leveledUp ? ` -> SUBIU DE NÍVEL pra ${newTarget}/semana!` : "")
      );
    }

    const summary = offers.length ? summaryLines.join(" | ") : "Nenhuma oferta com meta de lucro semanal definida.";
    await logRun("success", summary);
    return json({ ok: true, processed: offers.length, summary });
  } catch (e) {
    const msg = "Falha no weekly-goal-stepup: " + String(e instanceof Error ? e.message : e);
    await logRun("error", msg);
    return json({ error: msg }, 500);
  }
});
