import type { Locator, Page } from "@playwright/test";
import {
    adminServiceReads,
    expect,
    isApprovalsRead,
    isRead,
    leaveApp,
    login,
    openPage,
    registerService,
    registry,
    serviceReads,
    test,
    users,
    waitForReads,
} from "./fixtures";

/**
 * Open a service's page, once its reads have finished, those for the
 * user's roles included. Only without admin rights (in user mode, or if
 * they don't apply): with them, the page reads more, see
 * `adminServiceReads()`
 * @param page Page, logged in
 * @param id ID of the service
 */
async function openService(page: Page, id: string) {
    await openPage(page, `/dashboard/services/view/${id}`, serviceReads(id));
}

/**
 * Get an element's background colour as RGB, whatever the colour space in
 * which the browser reports it; the pointer moves away first, so that the
 * colour isn't the one on hover; the colours change with a transition, so
 * poll checks that use it
 * @param locator Element
 * @returns Red, green and blue (0-255), or undefined if transparent
 */
async function background(locator: Locator) {
    await locator.page().mouse.move(0, 0);
    return locator.evaluate((val) => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d") as CanvasRenderingContext2D;
        context.fillStyle = getComputedStyle(val).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
        return a > 0 ? { r, g, b } : undefined;
    });
}

/**
 * Check whether an element's background is reddish
 * @param locator Element
 * @returns Whether red outweighs green and blue clearly
 */
async function hasRedBackground(locator: Locator) {
    const rgb = await background(locator);
    return (
        !!rgb &&
        rgb.r - rgb.g > 15 &&
        rgb.r - rgb.b > 15 &&
        Math.abs(rgb.g - rgb.b) < 15
    );
}

/**
 * Check whether an element's background is amber: red over green over blue
 * @param locator Element
 * @returns Whether it is amber rather than red
 */
async function hasAmberBackground(locator: Locator) {
    const rgb = await background(locator);
    return !!rgb && rgb.r >= rgb.g && rgb.g - rgb.b > 15;
}

test.describe("admin mode", () => {
    test("admins start in user mode and switch to admin mode and back", async ({
        page,
        browser,
    }) => {
        const service = await registerService(browser, "owner", "Moded");
        await login(page, "admin");
        const userMode = page.getByRole("button", { name: "User mode" });
        const adminMode = page.getByRole("button", { name: "Admin mode" });
        const verify = page.getByRole("button", { name: "Verify" });

        // the rights of other users: no admin actions on others' services
        await openService(page, service.id);
        await expect(userMode).toBeVisible();
        await expect(userMode).toHaveAttribute("aria-pressed", "false");
        await expect(verify).toHaveCount(0);
        await expect(page.getByRole("link", { name: "Edit" })).toHaveCount(0);

        await expect.poll(() => hasRedBackground(userMode)).toBe(false);

        // the switch loads the page again, whose reads the reload below
        // would cut off
        await waitForReads(
            page,
            () => userMode.click(),
            adminServiceReads(service.id),
        );
        await expect(adminMode).toBeVisible();
        await expect(adminMode).toHaveAttribute("aria-pressed", "true");
        await expect(verify).toBeVisible();
        await expect(page.getByRole("link", { name: "Edit" })).toBeVisible();
        // the switch is the only sign of admin mode: light red
        await expect.poll(() => hasRedBackground(adminMode)).toBe(true);

        // kept on reloads; the switch below loads the page again, which
        // would cut off its reads
        await waitForReads(
            page,
            () => page.reload(),
            adminServiceReads(service.id),
        );
        await expect(adminMode).toBeVisible();
        await expect(verify).toBeVisible();

        await adminMode.click();
        await expect(userMode).toBeVisible();
        await expect(verify).toHaveCount(0);
    });

    test("only the switch shows admin mode, in both colour schemes", async ({
        page,
    }) => {
        for (const colorScheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme });
            await login(page, "admin", { adminMode: true });
            for (const [path, subtitle] of [
                ["/dashboard/services", "View and manage all services"],
                [
                    "/dashboard/service-types",
                    "View and manage all service types",
                ],
            ]) {
                await openPage(page, path, [isApprovalsRead]);
                // the whole subtitle, without a prefix
                await expect(
                    page.getByText(subtitle, { exact: true }),
                ).toBeVisible();
                // no text names admin mode, in any case, but the switch
                const marks = await page.evaluate(() => {
                    const walker = document.createTreeWalker(
                        document.body,
                        NodeFilter.SHOW_TEXT,
                    );
                    const found: string[] = [];
                    for (let node = walker.nextNode(); node; ) {
                        const text = node.textContent ?? "";
                        const parent = node.parentElement;
                        // visible text only, e.g. not the data in scripts
                        if (
                            /admin/i.test(text) &&
                            parent?.checkVisibility() &&
                            !parent.closest("button, script, style")
                        )
                            found.push(text);
                        node = walker.nextNode();
                    }
                    return found;
                });
                expect(marks).toEqual([]);
                const adminMode = page.getByRole("button", {
                    name: "Admin mode",
                });
                await expect.poll(() => hasRedBackground(adminMode)).toBe(true);
            }
            await leaveApp(page);
            await page.context().clearCookies();
        }
    });

    test("admins leave admin mode also without admin rights", async ({
        page,
        browser,
    }) => {
        const service = await registerService(browser, "owner", "Stripped");
        await login(page, "admin", { adminMode: true });
        // e.g. a proxy that drops the header
        await page.route(`${registry}/**`, (route) => {
            const headers = { ...route.request().headers() };
            delete headers["x-request-roles"];
            return route.continue({ headers });
        });
        await openService(page, service.id);
        const adminMode = page.getByRole("button", { name: "Admin mode" });
        await expect(adminMode).toBeVisible();
        await expect(page.getByRole("button", { name: "Verify" })).toHaveCount(
            0,
        );
        // amber with a warning sign, unlike the light red of admin mode
        await expect(
            adminMode.locator("svg.lucide-triangle-alert"),
        ).toBeVisible();
        await expect.poll(() => hasAmberBackground(adminMode)).toBe(true);
        await expect.poll(() => hasRedBackground(adminMode)).toBe(false);
        await adminMode.hover();
        await expect(
            page.getByRole("tooltip").filter({
                hasText: "Admin rights don't apply right now.",
            }),
        ).toBeVisible();
        await adminMode.click();
        await expect(
            page.getByRole("button", { name: "User mode" }),
        ).toBeVisible();
    });

    test("the mode stays if users keep unsaved changes", async ({
        page,
        browser,
    }) => {
        const service = await registerService(browser, "admin", "Unsaved");
        await login(page, "admin");
        await page.goto(`/dashboard/services/update/${service.id}`);
        const name = page.locator("input[name=name]");
        await expect(name).not.toHaveValue("");
        await name.fill(`${service.name} changed`);
        const userMode = page.getByRole("button", { name: "User mode" });
        const modes = async () =>
            (await page.context().cookies())
                .filter((val) => val.name === "admin_mode")
                .map((val) => val.value);

        // what users answer when the page asks before it's left
        let leave = false;
        page.on("dialog", (dialog) =>
            leave ? dialog.accept() : dialog.dismiss(),
        );

        // stay on the page
        await userMode.click();
        await expect(userMode).toBeVisible();
        await expect(name).toHaveValue(`${service.name} changed`);
        expect(await modes()).toEqual([]);
        // a later input drops the switch, also when leaving afterwards
        await name.press("End");
        leave = true;
        await page.reload();
        await expect(userMode).toBeVisible();
        expect(await modes()).toEqual([]);

        // leave the page
        await name.fill(`${service.name} changed`);
        await userMode.click();
        await expect(
            page.getByRole("button", { name: "Admin mode" }),
        ).toBeVisible();
        expect(await modes()).toEqual(["1"]);
    });

    test("a new login starts in user mode", async ({ page }) => {
        await login(page, "admin", { adminMode: true });
        await page.getByRole("button", { name: users.admin.sub }).click();
        await page.getByRole("menuitem", { name: "Log out" }).click();
        await page.waitForURL(/\/auth\/login/);
        const names = (await page.context().cookies()).map((val) => val.name);
        expect(names).not.toContain("admin_mode");

        // also if the mode is left over, e.g. after the session expired
        await page.context().addCookies([
            {
                name: "admin_mode",
                value: "1",
                domain: new URL(page.url()).hostname,
                path: "/",
            },
        ]);
        await login(page, "admin");
        await expect(
            page.getByRole("button", { name: "User mode" }),
        ).toBeVisible();
        const after = (await page.context().cookies()).map((val) => val.name);
        expect(after).not.toContain("admin_mode");
    });

    // laptop widths, at which a wide table once pushed the switch out of view
    for (const width of [1024, 1280]) {
        test(`the switch stays in view at ${width} px`, async ({
            page,
            browser,
        }) => {
            // a long name, which the table doesn't wrap
            const service = await registerService(
                browser,
                "owner",
                "A service with a name that makes the table wider than the page",
            );
            await page.setViewportSize({ width, height: 800 });
            await login(page, "admin", { adminMode: true });
            await openPage(page, "/dashboard/services", [isApprovalsRead]);
            await page.getByLabel("Search services").fill(service.name);
            await expect(page.getByText(service.name)).toBeVisible();

            // the table scrolls in its own container, not the page
            const container = page.getByRole("table").locator("..");
            const overflow = await container.evaluate(
                (val) => val.scrollWidth - val.clientWidth,
            );
            expect(overflow).toBeGreaterThan(0);
            const pageWidth = await page.evaluate(
                () => document.documentElement.scrollWidth,
            );
            expect(pageWidth).toBeLessThanOrEqual(width);
            const adminMode = page.getByRole("button", { name: "Admin mode" });
            await expect(adminMode).toBeInViewport({ ratio: 1 });
            await adminMode.click();
            await expect(
                page.getByRole("button", { name: "User mode" }),
            ).toBeInViewport({ ratio: 1 });
        });
    }

    test("other users and guests see no switch", async ({ page }) => {
        await openPage(page, "/dashboard/services", [isRead("/services")]);
        await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();
        await expect(
            page.getByRole("button", { name: /User mode|Admin mode/ }),
        ).toHaveCount(0);

        await login(page, "owner");
        await openPage(page, "/dashboard/services", [isApprovalsRead]);
        // `openPage()` waited for the reads of the user's roles, which the
        // subtitle shows, too
        await expect(
            page.getByText("View our registered services and manage your own"),
        ).toBeVisible();
        await expect(
            page.getByRole("button", { name: /User mode|Admin mode/ }),
        ).toHaveCount(0);
    });
});
