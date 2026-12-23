import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const META_ACCESS_TOKEN_ENV = Deno.env.get("META_ACCESS_TOKEN"); // fallback antigo
const META_AD_ACCOUNT_ID_ENV = Deno.env.get("META_AD_ACCOUNT_ID");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const STOPWORDS = new Set(["de","da","do","das","dos","com","para","em","a","o","as","os","no","na","kit","set","box","renda","extra","the","and","zum","und","die","der","una","un","el","los","las","del","recetas"]);

function withCors(resp: Response): Response {
  resp.headers.set("Access-Control-Allow-Origin", "*");
  resp.headers.set("Access-Control-Allow-Headers", "authorization, x-client-info, apikey, content-type");
  resp.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  return resp;
}
function json(data: unknown, status = 200): Response {
  return withCors(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));
}

async function logSync(supabase: any, status: string, summary: string) {
  try { await supabase.from("integration_sync_log").insert({ integration: "meta_ads", status, summary }); } catch (_e) {}
}

function normalize(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function allTokens(s: string): string[] {
  return normalize(s).split(/[^a-z0-9]+/).filter(Boolean);
}

function strongKeywords(title: string): string[] {
  return allTokens(title).filter((w) => (w.length >= 4 || (/^\d+$/.test(w) && w.length >= 2)) && !STOPWORDS.has(w));
}

function findMatchingOffer(campaignName: string, offers: { id: string; title: string; _kw?: string[] }[]) {
  const campTokens = new Set(allTokens(campaignName));
  for (const offer of offers) {
    const kws = offer._kw || (offer._kw = strongKeywords(offer.title));
    if (kws.some((kw) => campTokens.has(kw))) return offer;
  }
  return null;
}

async function getAccessToken(supabase: any): Promise<string> {
  const { data: row } = await supabase.from("meta_oauth_tokens").select("*").eq("id", 1).maybeSingle();
  if (row && row.access_token && (!row.expires_at || new Date(row.expires_at).getTime() > Date.now())) {
    return row.access_token;
  }
  if (META_ACCESS_TOKEN_ENV) return META_ACCESS_TOKEN_ENV;
  throw new Error("Meta Ads nao esta conectado -- token ausente/expirado. Reconecte em /functions/v1/meta-oauth-start.");
}

async function listAdAccounts(accessToken: string): Promise<{ id: string; name: string; amountSpent: number; currency: string }[]> {
  const resp = await fetch(
    `https://graph.facebook.com/v21.0/me/adaccounts?fields=account_id,name,amount_spent,account_status,currency&limit=200&access_token=${accessToken}`
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error("Falha ao listar contas de anuncio: " + JSON.stringify(data.error || data));
  const rows = data.data || [];
  return rows.map((r: any) => ({
    id: "act_" + r.account_id,
    name: r.name || r.account_id,
    amountSpent: Number(r.amount_spent) || 0,
    currency: (r.currency || "EUR").toUpperCase(),
  }));
}

// Busca o effective_status (ACTIVE/PAUSED/...) de cada campanha da conta,
// pra sabermos de verdade se ela ta rodando agora (nao so se teve gasto
// em algum dia dos ultimos 30).
async function fetchCampaignStatuses(accountId: string, accessToken: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let url = `https://graph.facebook.com/v21.0/${accountId}/campaigns?fields=id,effective_status&limit=500&access_token=${accessToken}`;
  while (url) {
    const resp = await fetch(url);
    const data = await resp.json();
    if (!resp.ok) break;
    for (const c of data.data || []) map.set(c.id, c.effective_status);
    url = data.paging?.next || "";
  }
  return map;
}

// Taxa de cambio pra EUR. Usa Frankfurter (BCE, gratis/sem chave); se falhar,
// cai pra uma tabela fixa aproximada pra nao quebrar o sync. Cacheada por
// execucao (um fetch por moeda estrangeira, nao por linha).
const FX_FALLBACK: Record<string, number> = {
  USD: 0.92, GBP: 1.17, BRL: 0.17, MXN: 0.05, ARS: 0.0009, CLP: 0.001, COP: 0.00023, PEN: 0.25,
};
const fxCache = new Map<string, number>();
async function getRateToEur(currency: string): Promise<number> {
  const cur = (currency || "EUR").toUpperCase();
  if (cur === "EUR") return 1;
  if (fxCache.has(cur)) return fxCache.get(cur)!;
  let rate: number | null = null;
  try {
    const resp = await fetch(`https://api.frankfurter.app/latest?from=${cur}&to=EUR`);
    if (resp.ok) {
      const data = await resp.json();
      const r = Number(data?.rates?.EUR);
      if (r && isFinite(r) && r > 0) rate = r;
    }
  } catch (_e) { /* segue pro fallback */ }
  if (rate == null) rate = FX_FALLBACK[cur] ?? 1;
  fxCache.set(cur, rate);
  return rate;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  let accessToken: string;
  try {
    accessToken = await getAccessToken(supabase);
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    await logSync(supabase, "error", msg);
    return json({ error: msg }, 500);
  }

  try {
    let adAccounts: { id: string; name: string; amountSpent: number; currency: string }[];
    try {
      adAccounts = await listAdAccounts(accessToken);
    } catch (e) {
      if (META_AD_ACCOUNT_ID_ENV) adAccounts = [{ id: META_AD_ACCOUNT_ID_ENV, name: "fallback", amountSpent: 0, currency: "EUR" }];
      else throw e;
    }
    if (!adAccounts.length) throw new Error("Nenhuma conta de anuncio encontrada pra esse login.");

    const offersResp = await fetch(`${SUPABASE_URL}/rest/v1/my_offers?select=id,title`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    const offers: { id: string; title: string }[] = offersResp.ok ? await offersResp.json() : [];

    const fields = "campaign_id,campaign_name,spend,impressions,clicks,ctr,cpc,cpm,actions,date_start,date_stop";
    let totalRows = 0, matched = 0, unmatched = 0;
    const now = new Date().toISOString();
    const perAccountSummary: string[] = [];

    // Agregados por oferta pra propagar pra my_offers depois (spent total em
    // EUR ja convertido, se tem alguma campanha ACTIVE agora, e a data de
    // inicio mais antiga).
    const offerAgg = new Map<string, { spent: number; live: boolean; minStart: string | null }>();
    function touchAgg(offerId: string, spendEur: number, isActive: boolean, periodStart: string | null) {
      const cur = offerAgg.get(offerId) || { spent: 0, live: false, minStart: null };
      cur.spent += spendEur;
      if (isActive) cur.live = true;
      if (periodStart && (!cur.minStart || periodStart < cur.minStart)) cur.minStart = periodStart;
      offerAgg.set(offerId, cur);
    }

    // Agregado de gasto VITALICIO por oferta (em EUR), recalculado toda vez
    // que esse sync roda -- assim nao depende mais de rodar uma auditoria
    // manual avulsa pra nao ficar desatualizado.
    const lifetimeAgg = new Map<string, number>();
    function touchLifetime(offerId: string, spendEur: number) {
      lifetimeAgg.set(offerId, (lifetimeAgg.get(offerId) || 0) + spendEur);
    }

    for (const acc of adAccounts) {
      const rate = await getRateToEur(acc.currency);

      // time_increment=1 pede uma linha POR DIA (não um total agregado dos
      // 30 dias) -- é isso que permite calcular gasto da SEMANA depois,
      // tanto no painel quanto na meta semanal/degraus de lucro.
      const url = `https://graph.facebook.com/v21.0/${acc.id}/insights` +
        `?level=campaign&date_preset=last_30d&time_increment=1&fields=${fields}&access_token=${accessToken}`;
      const metaResp = await fetch(url);
      const metaJson = await metaResp.json();
      if (!metaResp.ok) {
        perAccountSummary.push(`${acc.id} (${acc.name}): erro -- ${JSON.stringify(metaJson.error || metaJson)}`);
        continue;
      }

      let statusMap = new Map<string, string>();
      try { statusMap = await fetchCampaignStatuses(acc.id, accessToken); } catch (_e) { /* segue sem status */ }

      const rows = metaJson.data || [];
      totalRows += rows.length;
      perAccountSummary.push(`${acc.id} (${acc.name}, ${acc.currency}->EUR x${rate.toFixed(4)}): ${rows.length} campanhas`);

      for (const row of rows) {
        const name: string = row.campaign_name || "";
        const offer = findMatchingOffer(name, offers);
        if (offer) matched++; else unmatched++;

        let sales = 0;
        if (Array.isArray(row.actions)) {
          const purchase = row.actions.find((a: any) =>
            a.action_type === "purchase" || a.action_type === "offsite_conversion.fb_pixel_purchase" || a.action_type === "omni_purchase"
          );
          if (purchase) sales = Number(purchase.value) || 0;
        }

        const effStatus = statusMap.get(row.campaign_id) || null;
        const spendOriginal = Number(row.spend) || 0;
        const spendEur = spendOriginal * rate;

        const payload = {
          offer_id: offer ? offer.id : null,
          platform: "meta",
          campaign_name: name,
          investment: spendEur,
          impressions: Number(row.impressions) || 0,
          clicks: Number(row.clicks) || 0,
          ctr: row.ctr != null ? Number(row.ctr) : null,
          cpc: row.cpc != null ? Number(row.cpc) : null,
          cpm: row.cpm != null ? Number(row.cpm) : null,
          sales,
          period_start: row.date_start || null,
          period_end: row.date_stop || null,
          raw: {
            ...row,
            ad_account_id: acc.id,
            ad_account_name: acc.name,
            ad_account_currency: acc.currency,
            spend_original: spendOriginal,
            fx_rate_to_eur: rate,
            effective_status: effStatus,
          },
          external_campaign_id: row.campaign_id,
          synced_at: now,
        };

        await fetch(`${SUPABASE_URL}/rest/v1/my_offer_campaigns?on_conflict=platform,external_campaign_id,period_start`, {
          method: "POST",
          headers: {
            apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`,
            "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal",
          },
          body: JSON.stringify(payload),
        });

        if (offer) touchAgg(offer.id, spendEur, effStatus === "ACTIVE", row.date_start || null);
      }

      // Segunda passada na mesma conta: gasto vitalicio por campanha
      // (date_preset=maximum), so pra alimentar lifetime_spent. Mais leve
      // (sem time_increment), e convertido pra EUR com a mesma taxa da conta.
      try {
        const lifetimeUrl = `https://graph.facebook.com/v21.0/${acc.id}/insights` +
          `?level=campaign&date_preset=maximum&fields=campaign_id,campaign_name,spend&limit=500&access_token=${accessToken}`;
        const ltResp = await fetch(lifetimeUrl);
        const ltJson = await ltResp.json();
        if (ltResp.ok) {
          for (const row of ltJson.data || []) {
            const name: string = row.campaign_name || "";
            const offer = findMatchingOffer(name, offers);
            if (!offer) continue;
            const spendOriginal = Number(row.spend) || 0;
            touchLifetime(offer.id, spendOriginal * rate);
          }
        } else {
          perAccountSummary.push(`${acc.id} vitalicio: erro -- ${JSON.stringify(ltJson.error || ltJson)}`);
        }
      } catch (_e) { /* nao trava o sync por causa do vitalicio */ }
    }

    // Propaga os agregados pra my_offers: spent dos ultimos 30 dias (real, em
    // EUR), lifetime_spent (real, em EUR, recalculado agora -- nao mais so
    // por auditoria manual avulsa), campaign_live (se tem campanha ACTIVE
    // agora) e campaign_start (so preenche se a oferta ainda nao tinha).
    const allOfferIds = new Set<string>([...offerAgg.keys(), ...lifetimeAgg.keys()]);
    for (const offerId of allOfferIds) {
      const agg = offerAgg.get(offerId);
      const patch: Record<string, unknown> = {};
      if (agg) {
        patch.spent = agg.spent;
        patch.campaign_live = agg.live;
        if (agg.minStart) {
          const { data: curOffer } = await supabase.from("my_offers").select("campaign_start").eq("id", offerId).maybeSingle();
          if (curOffer && !curOffer.campaign_start) patch.campaign_start = agg.minStart;
        }
      }
      if (lifetimeAgg.has(offerId)) {
        patch.lifetime_spent = lifetimeAgg.get(offerId);
      }
      if (Object.keys(patch).length === 0) continue;
      await fetch(`${SUPABASE_URL}/rest/v1/my_offers?id=eq.${encodeURIComponent(offerId)}`, {
        method: "PATCH",
        headers: {
          apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json", Prefer: "return=minimal",
        },
        body: JSON.stringify(patch),
      });
    }

    const summary = `${adAccounts.length} contas checadas -- ${totalRows} campanhas lidas -- ${matched} vinculadas a ofertas, ${unmatched} sem oferta correspondente. Conversao de moeda + gasto vitalicio aplicados. (${perAccountSummary.join(" | ")})`;
    await logSync(supabase, "success", summary);
    return json({ ok: true, accounts: adAccounts.length, total: totalRows, matched, unmatched, perAccount: perAccountSummary });
  } catch (e) {
    const msg = "Falha ao sincronizar Meta Ads: " + String(e);
    await logSync(supabase, "error", msg);
    return json({ error: msg }, 500);
  }
});
