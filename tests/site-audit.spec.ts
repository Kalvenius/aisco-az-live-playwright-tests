import { Browser, expect, Page, test } from '@playwright/test';

const startPath = process.env.START_PATH ?? '/az/esas';
const maxPages = Number(process.env.MAX_PAGES ?? 100);
const unsafeButtonName =
  /\b(send|submit|apply|order|pay|buy|purchase|delete|remove|logout|sign out|register|subscribe|save|göndər|müraciət|sifariş|ödə|sil|qeydiyyat)\b/i;
const unsafePath =
  /(?:^|\/)(?:logout|log-out|signout|sign-out|delete|remove|unsubscribe|checkout|payment|pay|order|submit)(?:\/|$)/i;
const ignoredFile = /\.(?:pdf|zip|rar|7z|png|jpe?g|gif|webp|svg|ico|css|js|mp4|mp3|docx?|xlsx?)$/i;

type ButtonInfo = {
  index: number;
  name: string;
  visible: boolean;
  disabled: boolean;
  type: string;
  inForm: boolean;
};

function pageUrl(href: string, origin: string): string | undefined {
  try {
    const url = new URL(href, origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
      return undefined;
    }

    url.hash = '';
    if (ignoredFile.test(url.pathname) || unsafePath.test(url.pathname)) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

async function blockMutations(page: Page, origin: string) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const requestUrl = new URL(request.url());

    if (request.method() !== 'GET' && request.method() !== 'HEAD') {
      await route.abort('blockedbyclient');
      return;
    }

    if (request.isNavigationRequest() && requestUrl.origin !== origin) {
      await route.abort('blockedbyclient');
      return;
    }

    await route.continue();
  });
}

async function readButtons(page: Page): Promise<ButtonInfo[]> {
  return page.locator('button, [role="button"]').evaluateAll((elements) =>
    elements.map((element, index) => {
      const control = element as HTMLButtonElement;
      const style = window.getComputedStyle(control);
      const visible =
        control.getClientRects().length > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none';
      const name =
        control.innerText.trim() ||
        control.getAttribute('aria-label')?.trim() ||
        control.getAttribute('title')?.trim() ||
        '';

      return {
        index,
        name,
        visible,
        disabled:
          control.hasAttribute('disabled') ||
          control.getAttribute('aria-disabled') === 'true',
        type: control.getAttribute('type')?.toLowerCase() ?? '',
        inForm: control.closest('form') !== null,
      };
    }),
  );
}

async function exerciseSafeButtons(
  browser: Browser,
  browserPage: Page,
  url: string,
  origin: string,
  buttons: ButtonInfo[],
  tested: Array<{ page: string; button: string; outcome: string }>,
  isMobile: boolean,
  hasTouch: boolean,
): Promise<string[]> {
  const discovered: string[] = [];

  for (const info of buttons) {
    if (!info.visible || info.disabled) {
      tested.push({
        page: url,
        button: info.name || `[button ${info.index}]`,
        outcome: info.disabled ? 'disabled; not clicked' : 'hidden; not clicked',
      });
      continue;
    }

    expect(
      info.name,
      `Visible button without an accessible name on ${url} (index ${info.index})`,
    ).not.toBe('');

    if (info.inForm || info.type === 'submit' || unsafeButtonName.test(info.name)) {
      tested.push({
        page: url,
        button: info.name,
        outcome: 'form or potentially state-changing action; not clicked',
      });
      continue;
    }

    const context = await browser.newContext({
      locale: 'az-AZ',
      viewport: browserPage.viewportSize() ?? undefined,
      isMobile,
      hasTouch,
    });
    const actionPage = await context.newPage();
    await blockMutations(actionPage, origin);

    const pageErrors: string[] = [];
    actionPage.on('pageerror', (error) => pageErrors.push(error.message));

    try {
      await actionPage.goto(url, { waitUntil: 'domcontentloaded' });
      const currentButtons = await readButtons(actionPage);
      const target = currentButtons[info.index];

      expect(target?.name, `Button changed before click on ${url}`).toBe(info.name);

      const button = actionPage.locator('button, [role="button"]').nth(info.index);
      await button.click();
      await expect(actionPage.locator('body')).toBeVisible();
      expect(new URL(actionPage.url()).origin).toBe(origin);
      expect(pageErrors, `Browser errors after "${info.name}" on ${url}`).toEqual([]);

      const navigatedUrl = pageUrl(actionPage.url(), origin);
      if (navigatedUrl && navigatedUrl !== url) {
        discovered.push(navigatedUrl);
      }

      tested.push({ page: url, button: info.name, outcome: 'clicked; page remained usable' });
    } finally {
      await context.close();
    }
  }

  return discovered;
}

test('Crawl all discoverable site pages and audit links and buttons (read-only)', async ({
  page,
  browser,
}, testInfo) => {
  const baseURL = testInfo.project.use.baseURL ?? 'https://aisco.az';
  const origin = new URL(String(baseURL)).origin;
  const firstUrl = new URL(startPath, String(baseURL)).toString();
  const pending = [firstUrl];
  const visited = new Set<string>();
  const pageResults: Array<{ url: string; status: number | null }> = [];
  const buttonResults: Array<{ page: string; button: string; outcome: string }> = [];
  const failures: string[] = [];
  const warnings: string[] = [];

  await blockMutations(page, origin);

  try {
    const sitemapResponse = await page.request.get(new URL('/sitemap.xml', String(baseURL)).toString(), {
      timeout: 10_000,
    });
    if (sitemapResponse.ok()) {
      const sitemap = await sitemapResponse.text();
      const sitemapUrls = [...sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
        .map((match) => pageUrl(match[1].trim(), origin))
        .filter((url): url is string => Boolean(url));
      pending.push(...sitemapUrls.filter((url) => !pending.includes(url)));
    } else {
      warnings.push(`sitemap.xml returned HTTP ${sitemapResponse.status()}; continuing with internal links.`);
    }
  } catch (error) {
    warnings.push(`Could not fetch sitemap.xml: ${String(error)}; continuing with internal links.`);
  }

  while (pending.length > 0 && visited.size < maxPages) {
    const url = pending.shift()!;
    if (visited.has(url)) continue;
    visited.add(url);

    let response;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      failures.push(`${url}: navigation failed: ${String(error)}`);
      continue;
    }

    const status = response?.status() ?? null;
    pageResults.push({ url, status });
    if (status === null || status >= 400) {
      failures.push(`${url}: HTTP ${status ?? 'no document response'}`);
      continue;
    }

    if (new URL(page.url()).origin !== origin) {
      failures.push(`${url}: redirected outside the target site to ${page.url()}`);
      continue;
    }

    await expect(page.locator('body'), `Page body missing: ${url}`).toBeVisible();

    const anchors = await page.locator('a[href]').evaluateAll((elements) =>
      elements.map((element) => (element as HTMLAnchorElement).href),
    );
    for (const href of anchors) {
      const internal = pageUrl(href, origin);
      if (internal && !visited.has(internal) && !pending.includes(internal)) {
        pending.push(internal);
      }
    }

    const buttons = await readButtons(page);
    try {
      const buttonPages = await exerciseSafeButtons(
        browser,
        page,
        url,
        origin,
        buttons,
        buttonResults,
        Boolean(testInfo.project.use.isMobile),
        Boolean(testInfo.project.use.hasTouch),
      );
      pending.push(...buttonPages.filter((buttonUrl) => !visited.has(buttonUrl) && !pending.includes(buttonUrl)));
    } catch (error) {
      failures.push(`${url}: button audit failed: ${String(error)}`);
    }

    await page.waitForTimeout(150);
  }

  if (pending.length > 0) {
    failures.push(
      `Page cap MAX_PAGES=${maxPages} reached with ${pending.length} internal page(s) still queued. Increase MAX_PAGES to complete the crawl.`,
    );
  }

  await testInfo.attach('site-coverage.json', {
    body: Buffer.from(
      JSON.stringify(
        {
          target: origin,
          startPath,
          pagesVisited: pageResults,
          buttons: buttonResults,
          failures,
          warnings,
          unvisitedPageCount: pending.length,
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  });

  expect(failures, failures.join('\n')).toEqual([]);
  expect(pageResults.length, 'At least the starting page should be visited').toBeGreaterThan(0);
});

test('Home page has no horizontal overflow on common viewport widths', async ({ browser }, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL ?? 'https://aisco.az');
  const origin = new URL(baseURL).origin;
  const widths = [360, 390, 768, 1024, 1440, 1920];
  const overflows: string[] = [];
  const context = await browser.newContext({
    locale: 'az-AZ',
    isMobile: Boolean(testInfo.project.use.isMobile),
    hasTouch: Boolean(testInfo.project.use.hasTouch),
  });
  const page = await context.newPage();
  await blockMutations(page, origin);

  try {
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      const response = await page.goto(new URL(startPath, baseURL).toString(), {
        waitUntil: 'domcontentloaded',
      });
      expect(response?.status(), `Home page at ${width}px`).toBeLessThan(400);

      const hasOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      );
      if (hasOverflow) overflows.push(`${width}px`);
    }
  } finally {
    await context.close();
  }

  expect(overflows, `Horizontal overflow at: ${overflows.join(', ')}`).toEqual([]);
});
