import type { Page } from "@playwright/test";
import {
    addTesType,
    api,
    changeServiceInfo,
    expect,
    isApprovalsRead,
    isRead,
    login,
    openPage,
    publishRules,
    registerService,
    registry,
    serviceReads,
    serviceWithInfo,
    test,
    tokenOf,
    waitForReads,
} from "./fixtures";

// a minute, with a margin for the clocks
const syncHoldMs = 62_000;

/**
 * Register a service of the stack with service info, with sync on
 * @param token Access token of its owner
 * @returns The service, with its ID, and when sync was turned on
 * (`syncedAt`, for `waitForSyncHold()`)
 */
async function syncedService(token: string) {
    const service = serviceWithInfo();
    const values = await api(token, "POST", "/services/import", {
        serviceInfoUrl: service.address,
    });
    expect(values.status).toBe(200);
    const created = await api(token, "POST", "/services", values.body);
    expect(created.status).toBe(201);
    const id = String(created.body);
    const syncedAt = Date.now();
    const sync = await api(token, "PUT", `/services/${id}/sync`);
    expect(sync.status).toBe(200);
    return { ...service, id, syncedAt };
}

/**
 * Wait until services may be synced on request again: cloud-registry
 * refuses (429) a sync on request of a service within a minute of the last
 * one, also of turning sync on (fixed, not configurable, cloud-registry#417)
 * @param page Page, for its clock
 * @param services The services, from `syncedService()`
 */
async function waitForSyncHold(
    page: Page,
    ...services: { syncedAt: number }[]
) {
    const last = Math.max(...services.map((val) => val.syncedAt));
    await page.waitForTimeout(Math.max(0, last + syncHoldMs - Date.now()));
}

/**
 * Match the sync of a service, also with a query (`?onlyIfEnabled=true`)
 * @param id ID of the service
 * @returns The matcher, for `page.route()`
 */
function syncOf(id: string) {
    const path = new URL(`${registry}/services/${id}/sync`).pathname;
    return (url: URL) => url.pathname === path;
}

/**
 * Get the row of a service in the list
 * @param page Page with the list
 * @param name Name of the service
 * @returns The row, after searching for it
 */
async function listed(page: Page, name: string) {
    await page.getByLabel("Search services").fill(name);
    return page.getByRole("row").filter({ hasText: name });
}

test.describe("syncing services", () => {
    test.afterEach(async ({ page }) => {
        await page.unrouteAll({ behavior: "ignoreErrors" });
    });

    test("the list and details show the label, also to guests", async ({
        page,
        browser,
    }) => {
        await addTesType(browser);
        const owner = await tokenOf(browser, "owner");
        const service = await syncedService(owner);

        await openPage(page, "/dashboard/services", [isRead("/services")]);
        const row = await listed(page, service.name);
        await expect(row.getByText("Synced")).toBeVisible();

        await page.goto(`/dashboard/services/view/${service.id}`);
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        await expect(page.getByText("Last Success")).toBeVisible();
        // where the labels are explained
        await expect(
            page.getByText("Verified and synced doesn't mean trusted"),
        ).toBeVisible();
        // only those with a role have the controls
        await expect(
            page.getByRole("button", { name: "Sync now" }),
        ).toHaveCount(0);
    });

    test("a manual entry has no label, and owners can turn sync on", async ({
        page,
        browser,
    }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = serviceWithInfo();
        const values = await api(token, "POST", "/services/import", {
            serviceInfoUrl: service.address,
        });
        const created = await api(token, "POST", "/services", values.body);
        const id = String(created.body);
        await page.goto(`/dashboard/services/view/${id}`);
        await expect(page.getByText("This service isn't synced")).toBeVisible();
        await expect(page.getByText("Synced", { exact: true })).toHaveCount(0);

        await page.getByRole("button", { name: "Turn sync on" }).click();
        const confirm = page.getByRole("alertdialog");
        await expect(confirm).toContainText("overrides manual changes");
        await confirm.getByRole("button", { name: "Turn sync on" }).click();
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        await expect(
            page.getByText("Sync is on: the service follows"),
        ).toBeVisible();

        await page.getByRole("button", { name: "Turn sync off" }).click();
        await expect(page.getByText("Sync is off")).toBeVisible();
        await expect(page.getByText("Synced", { exact: true })).toHaveCount(0);
        expect((await api(token, "GET", `/services/${id}/sync`)).status).toBe(
            404,
        );
    });

    test("sync now applies changes, and shows a reason if it can't", async ({
        page,
        browser,
        problems,
    }) => {
        // one service per sync now, as the registry syncs a service on
        // request at most once a minute, also after turning sync on
        test.setTimeout(150_000);
        await addTesType(browser);
        const token = await login(page, "owner");
        const renamed = await syncedService(token);
        const otherApi = await syncedService(token);
        const service = await syncedService(token);
        await waitForSyncHold(page, renamed, otherApi, service);

        await page.goto(`/dashboard/services/view/${renamed.id}`);
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        await changeServiceInfo(renamed.key, { name: `${renamed.name} new` });
        await page.getByRole("button", { name: "Sync now" }).click();
        await expect(
            page.getByText("Synced: the service has the values"),
        ).toBeVisible();
        await expect(
            page.getByText(`${renamed.name} new`).first(),
        ).toBeVisible();

        // another API: refused at once, and nothing changes
        await openPage(
            page,
            `/dashboard/services/view/${otherApi.id}`,
            serviceReads(otherApi.id),
        );
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        await changeServiceInfo(otherApi.key, {
            type: { group: "org.ga4gh", artifact: "wes", version: "1.1.0" },
        });
        // the page reads the service again, which the next one would cut off
        await waitForReads(
            page,
            () => page.getByRole("button", { name: "Sync now" }).click(),
            [isApprovalsRead],
        );
        await expect(
            page.getByText(/describes another type of service/),
        ).toBeVisible();
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        problems.splice(0);

        // an unknown version: the registry keeps the values, and tells why
        await page.goto(`/dashboard/services/view/${service.id}`);
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        await changeServiceInfo(service.key, {
            type: { group: "org.ga4gh", artifact: "tes", version: "9.9.9" },
        });
        await page.getByRole("button", { name: "Sync now" }).click();
        await expect(
            page.getByText("Out of sync", { exact: true }),
        ).toBeVisible();
        await expect(page.getByRole("status")).toContainText("service type");

        const mine = await api(token, "GET", "/notifications");
        expect(
            mine.body.some(
                (val: { serviceId?: string; type: string }) =>
                    val.serviceId === service.id && val.type === "out-of-sync",
            ),
        ).toBe(true);
    });

    test("a failed fetch changes nothing, and says so", async ({
        page,
        browser,
        problems,
    }) => {
        // the registry syncs a service on request at most once a minute
        test.setTimeout(120_000);
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        await waitForSyncHold(page, service);
        await page.goto(`/dashboard/services/view/${service.id}`);
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();

        await changeServiceInfo(service.key, { status: 503 });
        await page.getByRole("button", { name: "Sync now" }).click();
        await expect(
            page.getByText("The registry could not fetch the service info."),
        ).toBeVisible();
        await expect(
            page.getByText("Nothing changed: the service keeps its values"),
        ).toBeVisible();
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        const expected = problems.splice(0);
        expect(expected.every((val) => val.includes("/sync"))).toBe(true);
    });

    test("sync now says when to try again", async ({
        page,
        browser,
        problems,
    }) => {
        // it waits for the hold to end
        test.slow();
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        const detail =
            "The registry fetched the service info of this service less than 60 seconds ago; try again later.";
        // as cloud-registry answers within the minute after a sync on request
        await page.route(syncOf(service.id), (route) =>
            route.request().method() === "PUT"
                ? route.fulfill({
                      status: 429,
                      contentType: "application/problem+json",
                      headers: {
                          "Retry-After": "10",
                          "Access-Control-Allow-Origin": "*",
                          "Access-Control-Expose-Headers": "Retry-After",
                      },
                      body: JSON.stringify({
                          status: 429,
                          title: "Too Many Requests",
                          detail,
                      }),
                  })
                : route.fallback(),
        );
        await page.goto(`/dashboard/services/view/${service.id}`);
        const syncNow = page.getByRole("button", { name: "Sync now" });
        await syncNow.click();
        await expect(
            page.getByText(`${detail} Please try again in 10 seconds.`),
        ).toBeVisible();
        await expect(page.getByText("Nothing was fetched")).toBeVisible();
        await expect(page.getByText("you can sync again at")).toBeVisible();
        await expect(syncNow).toBeDisabled();
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();
        // and on again after the wait
        await expect(syncNow).toBeEnabled({ timeout: 20_000 });
        await expect(page.getByText("you can sync again at")).toHaveCount(0);
        // the 429, which the app handles
        const expected = problems.splice(0);
        expect(expected.every((val) => val.includes("/sync"))).toBe(true);
    });

    test("sync now says who may sync", async ({ page, browser, problems }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        // e.g. a role removed after the page loaded
        await page.route(syncOf(service.id), (route) =>
            route.request().method() === "PUT"
                ? route.fulfill({
                      status: 403,
                      contentType: "application/problem+json",
                      headers: { "Access-Control-Allow-Origin": "*" },
                      body: JSON.stringify({ status: 403 }),
                  })
                : route.fallback(),
        );
        await page.goto(`/dashboard/services/view/${service.id}`);
        await page.getByRole("button", { name: "Sync now" }).click();
        await expect(
            page.getByText("Only owners, maintainers and admins"),
        ).toBeVisible();
        await expect(
            page.getByRole("button", { name: "Sync now" }),
        ).toBeEnabled();
        const expected = problems.splice(0);
        expect(expected.every((val) => val.includes("/sync"))).toBe(true);
    });

    test("the edit form says that the URL is locked", async ({
        page,
        browser,
    }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        await page.goto(`/dashboard/services/update/${service.id}`);
        await expect(
            page.getByText("the next sync overrides manual changes"),
        ).toBeVisible();

        await page.getByLabel("Service URL").fill(`${service.url}/moved`);
        await expect(
            page.getByText("so its URL can't change. To move it").first(),
        ).toBeVisible();
        expect(
            (await api(token, "GET", `/services/${service.id}`)).body.url,
        ).toBe(service.url);
    });

    test("the form shows if the registry refuses a new URL", async ({
        page,
        browser,
        problems,
    }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        // sync turned on after this page read it: no warning in advance
        await page.route(`${registry}/services/${service.id}/sync`, (route) =>
            route.fulfill({ status: 404, json: { status: 404 } }),
        );
        await page.goto(`/dashboard/services/update/${service.id}`);
        const locked = page.getByText("so its URL can't change. To move it");
        await page.getByLabel("Service URL").fill(`${service.url}/moved`);
        await expect(locked).toHaveCount(0);

        const refused = page.waitForResponse(
            (val) =>
                val.request().method() === "PUT" &&
                val.url() === `${registry}/services/${service.id}`,
        );
        await page.getByRole("button", { name: "Submit" }).click();
        expect((await refused).status()).toBe(409);
        await expect(locked.first()).toBeVisible();
        const stored = await api(token, "GET", `/services/${service.id}`);
        expect(stored.body.url).toBe(service.url);
        problems.splice(0);
    });

    test("an unknown state isn't shown as no sync", async ({
        page,
        browser,
        problems,
    }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        await page.route(`${registry}/services/${service.id}/sync`, (route) =>
            route.fulfill({ status: 500, json: { status: 500 } }),
        );
        await page.goto(`/dashboard/services/view/${service.id}`);
        await expect(
            page.getByText("Could not load the sync of this service, so"),
        ).toBeVisible();
        await expect(page.getByText("This service isn't synced")).toHaveCount(
            0,
        );
        await expect(page.getByRole("button", { name: /sync/i })).toHaveCount(
            0,
        );
        problems.splice(0);
    });

    test("a lost answer shows the state in the registry", async ({
        page,
        browser,
        problems,
    }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        await page.route(
            `${registry}/services/${service.id}/sync`,
            async (route) => {
                if (route.request().method() !== "DELETE")
                    return route.fallback();
                await route.fetch();
                await route.abort();
            },
        );
        await page.goto(`/dashboard/services/view/${service.id}`);
        await page.getByRole("button", { name: "Turn sync off" }).click();
        await expect(
            page.getByRole("button", { name: "Turn sync on" }),
        ).toBeVisible();
        problems.splice(0);
    });

    test("sync now doesn't turn on a sync turned off meanwhile", async ({
        page,
        browser,
    }) => {
        await addTesType(browser);
        const token = await login(page, "owner");
        const service = await syncedService(token);
        await page.goto(`/dashboard/services/view/${service.id}`);
        await expect(page.getByText("Synced", { exact: true })).toBeVisible();

        await api(token, "DELETE", `/services/${service.id}/sync`);
        await page.getByRole("button", { name: "Sync now" }).click();
        await expect(page.getByText("Sync was turned off")).toBeVisible();
        await expect(
            page.getByRole("button", { name: "Turn sync on" }),
        ).toBeVisible();
        expect(
            (await api(token, "GET", `/services/${service.id}/sync`)).status,
        ).toBe(404);
    });

    test("a failed list of syncs says so", async ({
        page,
        browser,
        problems,
    }) => {
        await addTesType(browser);
        await syncedService(await tokenOf(browser, "owner"));
        await page.route(`${registry}/syncs`, (route) =>
            route.fulfill({ status: 500, json: { status: 500 } }),
        );
        await page.goto("/dashboard/services");
        await expect(page.getByText("Could not load the syncs")).toBeVisible();
        problems.splice(0);
    });

    test("Synced only filters the list", async ({ page, browser }) => {
        await addTesType(browser);
        const owner = await tokenOf(browser, "owner");
        const synced = await syncedService(owner);
        const manual = await registerService(browser, "owner", "Manual");

        await page.goto("/dashboard/services");
        await page
            .getByRole("button", { name: "Show synced services only" })
            .click();
        await expect(
            page.getByText("Verified and synced doesn't mean trusted"),
        ).toBeVisible();
        await page.getByLabel("Search services").fill(synced.name);
        await expect(
            page.getByRole("row", { name: synced.name }),
        ).toBeVisible();
        await page.getByLabel("Search services").fill(manual.name);
        await expect(page.getByText("Showing 1-1")).toHaveCount(0);
        await expect(page.getByRole("row", { name: manual.name })).toHaveCount(
            0,
        );
    });

    test("deployments that don't sync show no sync", async ({
        page,
        browser,
    }) => {
        await addTesType(browser);
        const owner = await tokenOf(browser, "owner");
        const service = await registerService(browser, "owner", "No sync");
        expect(owner).toBeTruthy();
        await publishRules(page, {
            serviceInfoSync: { enabled: false, intervalHours: 24 },
        });
        // leaving during the page's reads would log them as failed
        await openPage(
            page,
            `/dashboard/services/view/${service.id}`,
            serviceReads(service.id),
        );
        await expect(page.getByText("Service Details")).toBeVisible();
        await expect(page.getByText("Sync with service info")).toHaveCount(0);
        await page.goto("/dashboard/services");
        await expect(
            page.getByRole("button", { name: "Show synced services only" }),
        ).toHaveCount(0);
    });
});
