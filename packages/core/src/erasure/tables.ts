// data-retention.md DR-18: every table of the public schema, and what the deletion of one customer does to it. A test compares the list
// with the database's catalog, so a new table fails the build until somebody decides.

/**
 * `erased`: the row stays without the customer's words. `deleted`: the row goes. `kept`: it holds the customer on purpose (DR-10).
 * `ids`: it points at the customer's rows and holds no word of theirs. `none`: it is not about customers.
 */
export type CustomerFate = "erased" | "deleted" | "kept" | "ids" | "none";
const all = <F extends CustomerFate>(fate: F, ...tables: string[]) => Object.fromEntries(tables.map((t) => [t, fate]));
export const CUSTOMER_FATE: Readonly<Record<string, CustomerFate>> = Object.freeze({
  ...all("erased", "crm_contacts", "crm_deals", "bookings", "intake_items", "inbox_replies", "voice_calls", "voicemails", "outreach_prospects", "outreach_sends",
    "actions", "outbox", "approvals", "message_deliveries", "webhook_deliveries"),
  ...all("deleted", "crm_contact_consent", "crm_contact_profile", "enrichment_requests", "enrichment_results", "source_records", "inbound_emails", "transcripts"),
  ...all("kept", "suppressions", "voice_textback_consents"),
  ...all("ids", "booking_contacts", "intake_item_consent", "transcription_jobs", "outreach_inbound_events", "message_delivery_attempts", "webhook_delivery_attempts",
    "webhook_ingest_marks", "sms_status_events", "approval_alerts", "agent_model_calls", "agent_runs", "agent_decisions", "agent_followups", "agent_tasks", "agent_send_holds",
    "calendar_pushes", "wallet_reservations", "erasure_requests"),
  ...all("none", "agent_settings", "agent_stops", "agent_global_switch", "browser_runs", "browser_run_events", "browser_run_artifacts", "browser_targets", "browser_task_settings",
    "browser_credentials", "tenants", "tenant_members", "tenant_setups", "business_profiles", "booking_pages", "booking_page_disclosures", "booking_page_resources", "booking_resources",
    "booking_external_blocks", "crm_pipelines", "crm_stages", "message_templates", "message_template_revisions", "sites", "site_hosts", "site_pointers", "site_releases", "site_release_files",
    "site_activations", "media_assets", "image_variants", "catalog_items", "knowledge_entries", "document_intake_jobs", "document_intake_rows", "home_briefings", "alert_devices",
    "automation_tokens", "automation_token_sites", "automation_token_usage", "webhook_endpoints", "sms_numbers", "voice_numbers", "voice_textback_disclosures", "inbound_email_addresses",
    "connections", "connection_attempts", "calendar_connections", "outreach_mailboxes", "outreach_campaigns", "outreach_campaign_steps", "outreach_campaign_mailboxes",
    "shopify_claims", "shopify_installs", "shopify_locks", "shopify_webhook_events", "plan_checkouts", "plan_invoices", "plan_subscriptions", "tenant_plans", "wallets", "wallet_ledger",
    "wallet_topups", "wallet_billing_events", "stripe_events", "calendar_push_notifications", "connector_request_nonces", "cron_alerts", "rate_limit_buckets", "rate_limit_receipts",
    "runner_heartbeats"),
});
