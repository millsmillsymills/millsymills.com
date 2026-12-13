import { expect, test, type Locator, type Page } from '@playwright/test';

async function expectSelected(page: Page, input: Locator, list: Locator, index: number) {
	const selected = list.getByRole('option', { selected: true });
	await expect(selected).toHaveCount(1);
	await expect(list.getByRole('option').nth(index)).toHaveAttribute('aria-selected', 'true');
	const id = await selected.getAttribute('id');
	expect(id).toBeTruthy();
	await expect(input).toHaveAttribute('aria-activedescendant', id ?? '');
	await expect(page.locator(`[id="${id}"]`)).toHaveCount(1);
}

test.beforeEach(async ({ page, context, baseURL }) => {
	await context.route('**/*', (route) =>
		route.request().url().startsWith(`${baseURL}/`) ? route.continue() : route.abort(),
	);
	await page.addInitScript(() => {
		sessionStorage.setItem('mills.boot.played', '1');
		localStorage.setItem('mills.welcome.seen', '1');
	});
});

test('Quick Open exposes the selected file on desktop and after moving to mobile', async ({ page }) => {
	await page.goto('/vscode/');
	const desktop = page.locator('.window[data-window-id="vscode"]');
	const mobile = page.locator('[data-mobile-app="vscode"]');
	const palette = page.getByRole('dialog', { name: 'quick open file' });
	await expect(desktop.locator('[data-vscode-root]')).toBeVisible();

	await page.keyboard.press('Control+p');
	const input = palette.getByRole('combobox', { name: 'search files' });
	const list = palette.getByRole('listbox');
	await expect(input).toBeFocused();
	const listId = await list.getAttribute('id');
	expect(listId).toBeTruthy();
	await expect(input).toHaveAttribute('aria-controls', listId ?? '');
	await expect(input).toHaveAttribute('aria-expanded', 'true');
	await expectSelected(page, input, list, 0);
	const firstId = await input.getAttribute('aria-activedescendant');

	await input.press('ArrowDown');
	await expectSelected(page, input, list, 1);
	await input.press('ArrowUp');
	await expectSelected(page, input, list, 0);
	await expect(input).toHaveAttribute('aria-activedescendant', firstId ?? '');

	await input.fill('no-such-file-quick-open-test');
	await expect(palette.getByText('no matches')).toBeVisible();
	await expect(list.getByRole('option')).toHaveCount(0);
	await expect(input).not.toHaveAttribute('aria-activedescendant');
	await input.press('ArrowDown');
	await input.press('Enter');
	await expect(input).toBeFocused();
	await expect(input).not.toHaveAttribute('aria-activedescendant');

	await input.fill('');
	await expectSelected(page, input, list, 0);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(mobile.getByRole('dialog', { name: 'quick open file' })).toBeVisible();
	await expect(desktop.locator('[data-vscode-root]')).toHaveCount(0);
	await expect(input).toHaveAttribute('aria-controls', listId ?? '');
	await expect(input).toHaveAttribute('aria-activedescendant', firstId ?? '');
	await expectSelected(page, input, list, 0);

	await input.fill('.zshrc');
	await expectSelected(page, input, list, 0);
	await input.press('Enter');
	await expect(palette).toBeHidden();
	await expect(mobile.locator('.vscode-tab.active')).toHaveText(/\.zshrc/);

	await page.keyboard.press('Control+p');
	await expect(input).toBeFocused();
	await input.fill('shrc');
	const bashrc = list.getByRole('option', { name: /\.bashrc/ });
	await expect(bashrc).toHaveAttribute('aria-selected', 'false');
	await bashrc.click();
	await expect(palette).toBeHidden();
	await expect(mobile.locator('.vscode-tab.active')).toHaveText(/\.bashrc/);
});

test('Quick Open assigns distinct list and option IDs to separate instances', async ({ page }) => {
	// The responsive shell normally moves one instance. Add a sibling before boot.
	await page.addInitScript(() => {
		document.addEventListener('readystatechange', () => {
			if (document.readyState !== 'interactive') return;
			const root = document.querySelector<HTMLElement>('[data-vscode-root]');
			if (!root) throw new Error('VSCode markup missing');
			const duplicate = root.cloneNode(true) as HTMLElement;
			duplicate.style.display = 'none';
			root.after(duplicate);
		});
	});
	await page.goto('/vscode/');
	const roots = page.locator('[data-vscode-root]');
	await expect(roots).toHaveCount(2);
	const palette = page.getByRole('dialog', { name: 'quick open file' });
	const input = palette.getByRole('combobox');
	const list = palette.getByRole('listbox');

	await page.keyboard.press('Control+p');
	await expectSelected(page, input, list, 0);
	const firstListId = await list.getAttribute('id');
	const firstOptionId = await input.getAttribute('aria-activedescendant');
	await roots.evaluateAll(([first, second]) => {
		(first as HTMLElement).style.display = 'none';
		(second as HTMLElement).style.removeProperty('display');
	});

	await page.keyboard.press('Control+p');
	await expectSelected(page, input, list, 0);
	await expect(list).toHaveAttribute('id', /.+/);
	await expect(list).not.toHaveAttribute('id', firstListId ?? '');
	await expect(input).not.toHaveAttribute('aria-activedescendant', firstOptionId ?? '');
	await expect(input).toHaveAttribute('aria-controls', (await list.getAttribute('id')) ?? '');
});
