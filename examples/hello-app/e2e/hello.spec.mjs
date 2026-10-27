import { test, expect } from '@testbed/playwright';
test('submits a greeting', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Your name').fill('Testbed');
  await page.getByRole('button', { name: 'Say hello' }).click();
  await expect(page.getByRole('status')).toHaveText('Hello, Testbed!');
});
test('page and result are accessible', async ({ page, axe }) => {
  await page.goto('/');
  await axe.check(page);
  await page.getByLabel('Your name').fill('Accessible');
  await page.getByRole('button', { name: 'Say hello' }).click();
  await axe.check(page);
});
