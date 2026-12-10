import { expect, test, type Locator, type Page } from '@playwright/test';

const desktopStateKey = 'mills.desktop.v1';
const initialSize = { width: 480, height: 360 };

async function openAbout(page: Page, x: number, y: number): Promise<Locator> {
	await page.addInitScript(({ key, rect }) => {
		sessionStorage.setItem('mills.boot.played', '1');
		localStorage.setItem('mills.welcome.seen', '1');
		if (localStorage.getItem(key) === null) {
			localStorage.setItem(key, JSON.stringify({
				open: ['about'],
				windows: { about: { kind: 'restored', rect } },
			}));
		}
	}, { key: desktopStateKey, rect: { x, y, w: initialSize.width, h: initialSize.height } });
	await page.goto('/');
	await expect(page.locator('.boot-overlay')).toHaveCount(0);
	await expect(page.locator('.taskbar-item', { hasText: 'about' })).toBeVisible();
	return page.locator('.window[data-window-id="about"]');
}

async function grabResizeGrip(page: Page, window: Locator): Promise<void> {
	const grip = window.locator('.window__resize-grip');
	await expect(grip).toBeVisible();
	const box = await grip.boundingBox();
	if (!box) throw new Error('The resize grip has no bounding box');
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
}

async function resize(window: Locator, x: number, y: number): Promise<void> {
	const page = window.page();
	await grabResizeGrip(page, window);
	await page.mouse.move(x, y);
	await page.mouse.up();
}

async function expectSize(window: Locator, width: number, height: number): Promise<void> {
	const size = await window.evaluate((element: HTMLElement) => {
		const rect = element.getBoundingClientRect();
		return {
			width: rect.width,
			height: rect.height,
			inlineWidth: Number.parseFloat(element.style.width),
			inlineHeight: Number.parseFloat(element.style.height),
		};
	});
	expect(size.width).toBeCloseTo(width, 1);
	expect(size.height).toBeCloseTo(height, 1);
	expect(size.inlineWidth).toBeCloseTo(size.width, 1);
	expect(size.inlineHeight).toBeCloseTo(size.height, 1);
}

test.beforeEach(async ({ page }) => {
	page.on('pageerror', (error) => {
		throw error;
	});
});

test('pointer resize stops at the minimum and at the positioned edges', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const about = await openAbout(page, 80, 60);

	await resize(about, 1, 1);
	await expectSize(about, 280, 180);

	await resize(about, 1279, 899);
	await expectSize(about, 1184, 760);
});

test('pointer resize stops at the viewport size cap near the origin', async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 768 });
	const about = await openAbout(page, 8, 8);

	await resize(about, 1023, 767);
	await expectSize(about, 992, 672);
});

test('resized geometry survives reload and maximize/restore', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const about = await openAbout(page, 80, 60);
	await resize(about, 730, 550);
	const resized = await about.boundingBox();
	expect(resized?.width).toBeGreaterThan(initialSize.width);
	expect(resized?.height).toBeGreaterThan(initialSize.height);

	await page.reload();
	await expect(about).toBeVisible();
	expect(await about.boundingBox()).toEqual(resized);

	const maximize = about.getByRole('button', { name: 'maximize' });
	await maximize.click();
	await expect(about).toHaveClass(/window--maximized/);
	expect(await about.boundingBox()).toEqual({ x: 16, y: 16, width: 1248, height: 804 });
	const grip = about.locator('.window__resize-grip');
	await expect(grip).toBeHidden();
	await grip.dispatchEvent('pointerdown', { pointerId: 999, pointerType: 'mouse' });

	await maximize.click();
	expect(await about.boundingBox()).toEqual(resized);
});

test('pointer cancellation ends the active resize', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const about = await openAbout(page, 80, 60);
	const grip = about.locator('.window__resize-grip');
	await grip.evaluate((element: HTMLElement) => {
		element.addEventListener('pointerdown', (event) => {
			element.dataset['resizePointerId'] = String(event.pointerId);
		}, { once: true });
	});

	await grabResizeGrip(page, about);
	await page.mouse.move(730, 550);
	const resized = await about.boundingBox();
	expect(resized?.width).toBeGreaterThan(initialSize.width);
	const pointerId = Number(await grip.getAttribute('data-resize-pointer-id'));
	expect(pointerId).toBeGreaterThan(0);
	await grip.dispatchEvent('pointercancel', { pointerId, pointerType: 'mouse', bubbles: true });
	await page.mouse.move(900, 700);
	await page.mouse.up();

	expect(await about.boundingBox()).toEqual(resized);
});

test('pointer resize reads per-window geometry tokens for each gesture', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const about = await openAbout(page, 80, 60);

	await resize(about, 1, 1);
	await expectSize(about, 280, 180);

	await about.evaluate((element: HTMLElement) => {
		element.style.setProperty('--window-min-width', '340px');
		element.style.setProperty('--window-min-height', '240px');
		element.style.setProperty('--window-viewport-margin-x', '40px');
		element.style.setProperty('--window-viewport-margin-bottom', '120px');
	});
	await resize(about, 1, 1);
	await expectSize(about, 340, 240);

	await resize(about, 1279, 899);
	await expectSize(about, 1160, 720);
});

test('pointer resize skips invalid geometry tokens', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const about = await openAbout(page, 80, 60);
	await about.evaluate((element: HTMLElement) => {
		element.style.setProperty('--window-viewport-margin-x', '1em');
	});
	const warning = page.waitForEvent('console', {
		predicate: (message) => message.type() === 'warning' &&
			message.text().includes('--window-viewport-margin-x'),
	});

	await resize(about, 730, 550);
	await expectSize(about, initialSize.width, initialSize.height);
	await warning;
});
