import { test, expect } from '@playwright/test';
test('browser reaches the bound app service', async ({ page }) => {
  await page.goto(process.env.TB_BASE_URL);
  await expect(page.getByRole('heading')).toHaveText('Testbed Dagger browser fixture');
});
