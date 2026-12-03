import { createClient } from "@supabase/supabase-js";
import {
  enqueueStripeTestEvent, processStripeTestEvent, resolveStripeEventRecord, stripeTestWebhookConfig, testStripeClient,
} from "../../src/domains/subscriptions/stripe-test-webhook.ts";

async function main() {
  const [expectedRef, account, mode, ...ids] = process.argv.slice(2);
  const config = stripeTestWebhookConfig();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!config || !url || !supabaseKey || !/^[a-z0-9]{20}$/.test(expectedRef || "") || url !== `https://${expectedRef}.supabase.co`
    || account !== config.account || !["--drain", "--replay"].includes(mode)
    || (mode === "--drain" ? ids.length !== 0 : ids.length < 1 || ids.length > 10 || new Set(ids).size !== ids.length
      || ids.some(id => !/^evt_[a-zA-Z0-9]{1,120}$/.test(id)))) {
    throw new Error("CONFIG_INVALID");
  }
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== account) throw new Error("ACCOUNT_MISMATCH");
  const admin = createClient(url, supabaseKey, { auth: { autoRefreshToken: false, persistSession: false } });
  if (mode === "--replay") {
    for (const id of ids) {
      const event = await stripe.events.retrieve(id);
      if (event.id !== id) throw new Error("EVENT_MISMATCH");
      const record = await resolveStripeEventRecord(event, account, stripe);
      if (!record || !await enqueueStripeTestEvent(admin, account, record)) throw new Error("EVENT_OUT_OF_SCOPE");
      const claimed = await processStripeTestEvent(admin, stripe, account, id);
      console.log(claimed ? "Événement traité par le worker. Vérifiez son état dans le registre."
        : "Aucune tentative disponible pour cet événement. Vérifiez le registre et le délai de reprise.");
    }
    return;
  }
  let processed = 0;
  while (processed < 10 && await processStripeTestEvent(admin, stripe, account)) processed++;
  console.log(`Tentatives prises en charge : ${processed}.`);
}

main().catch(() => {
  console.error("La réconciliation Stripe Test a été interrompue. Vérifiez la cible, la configuration et le registre.");
  process.exitCode = 1;
});
