import { expect, test, type Page } from '@playwright/test';

async function openLocalApp(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/api/session', async (route) => {
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'staging session intentionally unavailable' })
    });
  });
  await page.goto('/?devProfile=review');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.waitForFunction(() => typeof (window as Window & { showView?: unknown }).showView === 'function');
}

for (const width of [360, 390, 768, 1280]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`${width}px ${colorScheme} stays RTL and inside the viewport`, async ({ page }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await openLocalApp(page, width);

      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(hasHorizontalOverflow).toBe(false);

      const mobileNav = page.locator('#mobileBottomNav');
      if (width <= 768) {
        await expect(mobileNav).toBeVisible();
        await expect(mobileNav.locator('.mobile-nav-label')).toHaveText([
          'ספירה',
          'משימות',
          'מתכנן',
          'פומודורו',
          'עוד'
        ]);
      } else {
        await expect(mobileNav).toBeHidden();
      }
    });
  }
}

test('mobile destinations and More menu expose every primary feature', async ({ page }) => {
  await openLocalApp(page, 390);

  await page.locator('[data-view="tasks"]').click();
  await expect(page.locator('#taskManagerOverlay')).toHaveClass(/open/);

  await page.locator('[data-view="pomodoro"]').click();
  await expect(page.locator('#pomodoroOverlay')).toHaveClass(/open/);

  await page.locator('[data-view="planner"]').click();
  await expect(page.locator('#plannerOverlay')).toHaveClass(/open/);

  await page.locator('[data-view="more"]').click();
  const dialog = page.locator('#mobileMoreDialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-more-action]')).toHaveCount(6);
});

test('desktop Tasks and Pomodoro buttons switch views', async ({ page }) => {
  await openLocalApp(page, 1280);

  await page.locator('#toggleTasks').click();
  await expect(page.locator('#taskManagerOverlay')).toHaveClass(/open/);

  await page.locator('#togglePomodoro').click();
  await expect(page.locator('#taskManagerOverlay')).not.toHaveClass(/open/);
  await expect(page.locator('#pomodoroOverlay')).toHaveClass(/open/);
});

test('every form control has an accessible name and mobile targets are large enough', async ({ page }) => {
  await openLocalApp(page, 360);

  const inaccessibleControls = await page.locator('input, select, textarea').evaluateAll((controls) =>
    controls.filter((control) => {
      const id = control.id;
      return !control.getAttribute('aria-label')
        && !(id && document.querySelector(`label[for="${CSS.escape(id)}"]`));
    }).map((control) => control.id || control.outerHTML.slice(0, 80))
  );
  expect(inaccessibleControls).toEqual([]);

  const shortNavigationTargets = await page.locator('#mobileBottomNav button').evaluateAll((buttons) =>
    buttons.filter((button) => button.getBoundingClientRect().height < 44).length
  );
  expect(shortNavigationTargets).toBe(0);
});
