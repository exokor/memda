// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function parseRgb(value) {
  const match = String(value).match(/rgba?\(([^)]+)\)/);
  if (!match) throw new Error(`Unsupported color: ${value}`);
  const parts = match[1].split(',').map((part) => Number(part.trim()));
  return {
    r: parts[0],
    g: parts[1],
    b: parts[2],
    a: parts[3] === undefined ? 1 : parts[3],
  };
}

function composite(foreground, background) {
  const a = foreground.a;
  return {
    r: Math.round(foreground.r * a + background.r * (1 - a)),
    g: Math.round(foreground.g * a + background.g * (1 - a)),
    b: Math.round(foreground.b * a + background.b * (1 - a)),
    a: 1,
  };
}

function linear(value) {
  const normalized = value / 255;
  return normalized <= 0.03928
    ? normalized / 12.92
    : Math.pow((normalized + 0.055) / 1.055, 2.4);
}

function luminance(color) {
  return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
}

function contrastRatio(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test.describe('Topbar feedback control', () => {
  test('keeps the global feedback icon visible in its normal state', async ({ page }) => {
    await openCTM(page);

    const feedbackButton = page.locator('#global-feedback-btn');
    await expect(feedbackButton).toBeVisible();

    const rendered = await feedbackButton.evaluate((el) => {
      const style = getComputedStyle(el);
      const topbarStyle = getComputedStyle(document.querySelector('#topbar'));
      const rect = el.getBoundingClientRect();
      return {
        ariaLabel: el.getAttribute('aria-label'),
        color: style.color,
        backgroundColor: style.backgroundColor,
        topbarBackgroundColor: topbarStyle.backgroundColor,
        width: rect.width,
        height: rect.height,
      };
    });

    const compositedBackground = composite(
      parseRgb(rendered.backgroundColor),
      parseRgb(rendered.topbarBackgroundColor),
    );
    const ratio = contrastRatio(parseRgb(rendered.color), compositedBackground);

    expect(rendered.ariaLabel).toBe('Send feedback');
    expect(rendered.width).toBeGreaterThanOrEqual(24);
    expect(rendered.height).toBeGreaterThanOrEqual(24);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});
