import type { Page, PlaywrightTestConfig, TestType, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions } from '@playwright/test';
import type { AxeResults } from 'axe-core';
export interface MailpitAddress { Name: string; Address: string }
export interface MailpitMessage {
  ID: string; Subject: string; From: MailpitAddress; To: MailpitAddress[];
  Text: string; HTML: string; Date: string; [key: string]: unknown;
}
export interface MailpitClient {
  latestMessageTo(address: string): Promise<MailpitMessage | null>;
  waitForMessageTo(address: string, options?: { timeout?: number }): Promise<MailpitMessage>;
}
export interface TestbedFixtures {
  axe: { check(page: Page, options?: { disableRules?: string[] }): Promise<AxeResults> };
  mailpit: MailpitClient;
}
export function defineTestbedConfig(overrides?: PlaywrightTestConfig): PlaywrightTestConfig;
export function createMailpitClient(url: string, options?: { fetch?: typeof fetch }): MailpitClient;
export const test: TestType<PlaywrightTestArgs & PlaywrightTestOptions & TestbedFixtures, PlaywrightWorkerArgs & PlaywrightWorkerOptions>;
export { expect } from '@playwright/test';
