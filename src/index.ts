import type { Core, Modules } from "@strapi/strapi";

/**
 * Every content type on this site is public (it is a public website), so the Public role gets
 * read access to all of them at boot rather than through the admin UI: a fresh Strapi Cloud
 * database then serves the front end with no manual clicking and no API token to rotate.
 *
 * Read-only by design: only `find` / `findOne`, and the Public role never sees drafts.
 */
const PUBLIC_READ = [
  "api::person.person",
  "api::project.project",
  "api::site-setting.site-setting",
  "api::home-page.home-page",
  "api::about-page.about-page",
  "api::legal-page.legal-page",
  "api::contact-page.contact-page",
  "api::archive-page.archive-page",
  "api::longform-page.longform-page",
  "api::party-mode.party-mode",
  "api::ui-label.ui-label",
] as const;

/**
 * The front end bakes the published content into its build (eleven-front/scripts/pull-content.mjs),
 * so Vercel must rebuild whenever an editor changes anything. The webhook that does this is created
 * here at boot from VERCEL_DEPLOY_HOOK_URL rather than clicked together in Settings → Webhooks, so a
 * fresh Strapi Cloud environment rebuilds the site from day one. Nothing happens when the variable is
 * unset. An existing webhook of this name is reconciled on every boot, so changing REBUILD_EVENTS
 * below updates the one already in the database.
 */
const REBUILD_WEBHOOK_NAME = "Rebuild the site on Vercel";
// Every change an editor can make, not just Publish: picking a sound and pressing Save fires
// `entry.update`, and with only the publish events listed the site kept serving the old content
// until someone happened to publish something. The cost is a rebuild per save, which is the trade
// the site wants — the content is baked into the build, so a change nobody rebuilds is invisible.
const REBUILD_EVENTS = [
  "entry.create",
  "entry.update",
  "entry.delete",
  "entry.publish",
  "entry.unpublish",
  "media.create",
  "media.update",
  "media.delete",
];

async function ensureRebuildWebhook(strapi: Core.Strapi) {
  const url = process.env.VERCEL_DEPLOY_HOOK_URL?.trim();
  if (!url) return;

  const store = strapi.get("webhookStore") as Modules.WebhookStore.WebhookStore;
  const existing = (await store.findWebhooks()).find((w) => w.name === REBUILD_WEBHOOK_NAME);
  const wanted: Omit<Modules.WebhookStore.Webhook, "id"> = {
    name: REBUILD_WEBHOOK_NAME,
    url,
    headers: {},
    events: REBUILD_EVENTS,
    isEnabled: true,
  };

  // Strapi copies the stored webhooks into its runner just before this bootstrap runs, so a webhook
  // written here would otherwise sit in the database and fire nothing until the next restart.
  // Register it with the runner by hand as well.
  const runner = strapi.get("webhookRunner") as {
    add(w: Modules.WebhookStore.Webhook): void;
    update(w: Modules.WebhookStore.Webhook): void;
  };

  if (!existing) {
    const created = await store.createWebhook(wanted as Modules.WebhookStore.Webhook);
    runner.add(created);
    strapi.log.info("[eleven] created the Vercel rebuild webhook");
    return;
  }
  const same =
    existing.url === url &&
    existing.isEnabled &&
    JSON.stringify([...existing.events].sort()) === JSON.stringify([...REBUILD_EVENTS].sort());
  if (!same) {
    const updated = await store.updateWebhook(existing.id, { ...existing, ...wanted });
    if (updated) runner.update(updated);
    strapi.log.info("[eleven] updated the Vercel rebuild webhook");
  }
}

export default {
  register() {},

  async bootstrap({ strapi }: { strapi: Core.Strapi }) {
    await ensureRebuildWebhook(strapi);

    const role = await strapi.db
      .query("plugin::users-permissions.role")
      .findOne({ where: { type: "public" } });
    if (!role) return;

    // Single types expose `find` only; collection types also expose `findOne`.
    const wanted: string[] = [];
    for (const uid of PUBLIC_READ) {
      wanted.push(`${uid}.find`);
      if (strapi.contentType(uid)?.kind === "collectionType") wanted.push(`${uid}.findOne`);
    }

    const existing = await strapi.db
      .query("plugin::users-permissions.permission")
      .findMany({ where: { role: role.id, action: { $in: wanted } }, select: ["action"] });
    const have = new Set(existing.map((p: { action: string }) => p.action));

    const missing = wanted.filter((action) => !have.has(action));
    for (const action of missing) {
      await strapi.db
        .query("plugin::users-permissions.permission")
        .create({ data: { action, role: role.id } });
    }
    if (missing.length) strapi.log.info(`[eleven] granted the Public role ${missing.length} read permission(s)`);
  },
};
