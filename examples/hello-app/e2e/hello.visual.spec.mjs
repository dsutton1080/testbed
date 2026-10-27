import { test, expect } from '@testbed/playwright';
test('greeting page', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveScreenshot('hello.png');
});
