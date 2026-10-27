import { test, expect } from '@testbed/playwright';
test('browser reaches the bound app service via the preset', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading')).toHaveText('Testbed Dagger browser fixture');
  expect(process.env.TB_BASE_URL).toMatch(/^http:\/\/web:21000$/);
});
