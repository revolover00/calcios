import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('calcios-e2e-reset') !== 'done') {
      localStorage.clear();
      sessionStorage.setItem('calcios-e2e-reset', 'done');
    }
  });
});

test('calculator renders and fits common mobile and desktop viewports without page errors', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  for (const viewport of [
    { width: 320, height: 640 },
    { width: 375, height: 812 },
    { width: 768, height: 1024 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await expect(page.getByTestId('calculator-hardware')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(viewport.width);
  }

  expect(pageErrors).toEqual([]);
});

test('keypad calculates 2 + 3 and the selected hardware theme persists after reload', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-key-id="2"]').click();
  await page.locator('[data-key-id="add"]').click();
  await page.locator('[data-key-id="3"]').click();
  await page.locator('[data-key-id="equals"]').click();
  await expect(page.getByTestId('lcd-result')).toHaveText('5');

  await page.getByTestId('theme-pink').click();
  await expect(page.getByTestId('calculator-hardware')).toHaveAttribute('data-theme', 'pink');
  await page.reload();
  await expect(page.getByTestId('calculator-hardware')).toHaveAttribute('data-theme', 'pink');
});

test('physical keyboard uses fraction, Shift+digit, Alpha and Mode shortcuts', async ({ page }) => {
  await page.goto('/');

  await page.keyboard.press('f');
  await expect(page.getByTestId('lcd-expression')).toContainText('■□');
  await page.keyboard.press('Escape');

  await page.keyboard.press('Shift+7');
  await expect(page.getByTestId('lcd-menu')).toContainText('CONST');
  await page.keyboard.press('Escape');

  await page.keyboard.press('a');
  await page.keyboard.press(')');
  await expect(page.getByTestId('lcd-expression')).toContainText('X');
  await page.keyboard.press('m');
  await expect(page.getByTestId('lcd-menu')).toContainText('COMP');
});

test('local scanner API rejects cross-origin simple POST requests', async ({ request }) => {
  const response = await request.post('http://127.0.0.1:4173/api/scan-math', {
    headers: { origin: 'https://attacker.example', 'content-type': 'text/plain' },
    data: '{}',
  });
  expect(response.status()).toBe(403);
});

test('scanner dialog receives focus and Escape closes it with focus restored', async ({ page }) => {
  await page.goto('/');
  const openButton = page.getByTestId('scan-math-btn');
  await openButton.click();

  const dialog = page.getByRole('dialog', { name: 'Math Vision Scanner' });
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('scan-trigger-camera')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(openButton).toBeFocused();
});

test('scanner shows a friendly retry message when the vision service is rate limited', async ({ page }) => {
  await page.route('**/api/scan-math', async (route) => {
    await route.fulfill({
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '986' },
      body: JSON.stringify({
        error: {
          code: 'rate_limited',
          message: 'Image scanning is temporarily busy. Please try again in about 17 minutes.',
        },
      }),
    });
  });

  await page.goto('/');
  await page.getByTestId('scan-math-btn').click();
  await page.getByTestId('scan-upload-input').setInputFiles({
    name: 'math.png',
    mimeType: 'image/png',
    buffer: Buffer.from([137, 80, 78, 71]),
  });

  const error = page.getByTestId('scan-lcd-error');
  await expect(error).toContainText('temporarily busy');
  await expect(error).toContainText('17 minutes');
  await expect(error).not.toContainText('qwen/qwen3.8-27b');
});
